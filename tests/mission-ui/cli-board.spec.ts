import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { Run } from "../../src/generated/Run";
import type { Task } from "../../src/generated/Task";
import { expectDecisionAnswered, prepare, seedAndOpen } from "./helpers";

test("보드에서 모의 CLI 종료를 직접 확인하면 해당 카드만 새 시도 선택 대기로 바뀐다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").click();

  // 프로세스는 종료됐지만 데몬이 종료 코드를 받지 못한 상황을 재현한다.
  const cli = spawnSync(process.execPath, ["-e", "process.exit(17)"], { env: {}, timeout: 5000 });
  expect(cli.status).toBe(17);
  const runId = await page.evaluate(async ({ id, pid }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const task = entities.flatMap(e => e.kind === "task" && e.value.title === "작업 2" ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.id === task.active_run_id ? [e.value] : [])[0];
    const path = "/src/features/missions/configuration.ts";
    const { newBinding }: typeof import("../../src/features/missions/configuration") = await import(path);
    const execId = crypto.randomUUID();
    client.seedMissionEntities(id, [
      { kind: "task", value: { ...task, state: "blocked", blocked_code: "outcome_unknown" } },
      { kind: "run", value: { ...run, state: "unknown", exec_id: execId } },
      { kind: "exec", value: {
        id: execId, mission_id: id, run_id: run.id, state: "unknown",
        identity: { pid, start_token: "1", boot_id: "boot" },
        group_kind: "observed_tree", group_reference: "pgid " + pid, group_identity: null,
        resource_policy: newBinding().resource_policy, launch_manifest_ref: run.context_ref,
        owner_daemon_id: "previous-owner", started_at: run.started_at, ended_at: null, exit_code: null,
      } },
    ]);
    return run.id;
  }, { id, pid: cli.pid });

  const target = page.getByRole("article", { name: "작업 2", exact: true });
  await expect(target).toContainText("이전 실행 종료 확인 중");
  await target.getByRole("button", { name: /실행 관리/ }).click();
  await page.getByTestId("run-attest-open").click();
  await expect(page.getByTestId("run-attest-pid")).toContainText(String(cli.pid));
  const submit = page.getByTestId("run-attest-submit");
  await expect(submit).toBeDisabled();
  await page.getByTestId("run-attest-check").check();
  await submit.click();
  await expect(page.getByTestId("run-attested-notice-line")).toContainText("직접 확인으로 정리됨");
  await expect(target).toContainText("새 시도 선택 대기");
  await expect(page.getByRole("article", { name: "작업 1", exact: true }).locator(".orchestration-title"))
    .toHaveAccessibleDescription("실행 중");

  const { entities } = await page.evaluate(id => window.__mockDaemon!.client.missionSnapshot({
    mission_id: id, snapshot_id: null, cursor: null,
  }), id);
  const run = entities.flatMap(e => e.kind === "run" && e.value.id === runId ? [e.value] : [])[0];
  expect(run).toMatchObject({ state: "unknown", reconciliation_kind: "user_attested" });
  expect(entities.find(e => e.kind === "exec" && e.value.id === run.exec_id))
    .toMatchObject({ value: { state: "exited", exit_code: null } });
  expect(entities.find(e => e.kind === "task" && e.value.id === run.task_id))
    .toMatchObject({ value: { state: "blocked", active_run_id: null, blocked_code: "outcome_unknown_ended" } });
});

test("보드에서 결정을 답변하면 해당 카드가 실행으로 복귀하고 모의 CLI 결과에 선택이 반영된다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").click();
  const decisionId = await page.evaluate(async missionId => {
    const daemon = window.__mockDaemon!;
    const client = daemon.client as MockDaemonClient;
    const decisionId = await daemon.openDecision(missionId);
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const decision = entities.flatMap(e => e.kind === "decision" && e.value.id === decisionId ? [e.value] : [])[0];
    const task = entities.flatMap(e => e.kind === "task" && e.value.title === "작업 2" ? [e.value] : [])[0];
    client.seedMissionEntities(missionId, [{ kind: "decision", value: {
      ...decision, affected_task_ids: [task.id], requesting_run_id: task.active_run_id,
    } }]);
    return decisionId;
  }, id);
  const target = page.getByRole("article", { name: "작업 2", exact: true });
  const other = page.getByRole("article", { name: "작업 1", exact: true });
  const lane = (name: string) => page.locator(`[data-lane="${name}"]`).getByRole("article", { name: "작업 2" });
  await expect(lane("attention")).toBeVisible();
  await expect(other.getByRole("button", { name: /결정 열기/ })).toHaveCount(0);
  await target.getByRole("button", { name: /결정 열기/ }).click();
  await page.getByTestId("decision-panel").getByRole("button", { name: "기존 API 유지" }).click();
  await expectDecisionAnswered(page, id, "keep");
  await expect(lane("running")).toBeVisible();
  await expect(target.getByRole("button", { name: /결정 열기/ })).toHaveCount(0);

  const { task, run, choice } = await page.evaluate(async ({ id, decisionId }) => {
    const { entities } = await window.__mockDaemon!.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const decision = entities.flatMap(e => e.kind === "decision" && e.value.id === decisionId ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.id === decision.requesting_run_id ? [e.value] : [])[0];
    const task = entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
    const choice = decision.options.find(option => option.id === decision.selected_option_id)!.label;
    return { task, run, choice };
  }, { id, decisionId });
  await finishWithFixture(page, id, task, run, choice);
  await expect(lane("finished")).toBeVisible();
  await target.getByRole("button", { name: /실행 결과 원문/ }).click();
  await expect(target.locator(".orchestration-result")).toHaveText("처리 완료: 기존 API 유지");
  await expect(other.locator(".orchestration-title")).toHaveAccessibleDescription("실행 중");
});

test("보드의 추가 지시를 받은 작업만 모의 CLI 결과를 표시하고 완료한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").click();
  const target = page.getByRole("article", { name: "작업 2", exact: true });
  const other = page.getByRole("article", { name: "작업 1", exact: true });
  const instruction = "결과를 날짜순으로 정렬";
  await target.getByRole("button", { name: /이 할 일에 추가 지시/ }).click();
  await expect(page.getByTestId("task-recipient")).toContainText("작업 2");
  const input = page.getByTestId("task-composer-input");
  await input.fill(instruction);
  await page.getByTestId("task-composer-send").click();
  await expect(input).toHaveValue("");
  await page.getByTestId("toggle-board").click();
  await expect(target.locator(".orchestration-title")).toHaveAccessibleDescription("실행 중");

  // UI가 실제로 전송한 메시지의 수신자와 본문으로만 모의 CLI를 구동한다.
  const { task, run, body } = await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client;
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const messages = entities.flatMap(e => e.kind === "message" && e.value.target_task_id ? [e.value] : []);
    if (messages.length !== 1 || messages[0].delivery !== "delivered") throw new Error("Expected one delivered task instruction");
    const message = messages[0];
    const task = entities.flatMap(e => e.kind === "task" && e.value.id === message.target_task_id ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.id === task.active_run_id ? [e.value] : [])[0];
    const body = await client.artifactRead({ artifact_id: message.body_ref.id, offset: "0", max_bytes: 4096 });
    return { task, run, body };
  }, id);
  expect(task.id).toBe(await target.getAttribute("data-board-task"));
  expect(body.complete).toBe(true);
  await finishWithFixture(page, id, task, run, Buffer.from(body.data_b64, "base64"));
  await expect(target.locator(".orchestration-title")).toHaveAccessibleDescription("할 일 완료");
  await target.getByRole("button", { name: /실행 결과 원문/ }).click();
  await expect(target.getByRole("region", { name: /실행 결과 원문/ })).toHaveText(`처리 완료: ${instruction}`);
  await expect(other.locator(".orchestration-title")).toHaveAccessibleDescription("실행 중");
  await expect(other.getByRole("button", { name: /실행 결과 원문/ })).toHaveCount(0);
});

async function finishWithFixture(page: Page, id: string, task: Task, run: Run, input: string | Buffer) {
  const output = execFileSync(process.execPath, ["-e",
    'process.stdout.write("처리 완료: " + require("node:fs").readFileSync(0, "utf8"))',
  ], { input, encoding: "utf8", env: {}, timeout: 5000 });
  await page.evaluate(async ({ id, task, run, output }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/missions/artifactUpload.ts";
    const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(path);
    const result = await uploadTextArtifact(client, output, { missionId: id });
    client.seedMissionEntities(id, [
      { kind: "task", value: { ...task, state: "succeeded", active_run_id: null } },
      { kind: "run", value: { ...run, state: "succeeded", result_ref: result, ended_at: new Date().toISOString() } },
    ]);
  }, { id, task, run, output });
}

async function openSequentialBatch(page: Page, secondTitle = "제외할 초안") {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-board").click();
  return page.evaluate(async ({ id, secondTitle }) => {
    const client = window.__mockDaemon!.client;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const first = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const task = entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.id === task.active_run_id ? [e.value] : [])[0];
    const create = (title: string) => client.missionCreate({
      request_id: crypto.randomUUID(), title, repository_path: first.repository_path, expected_base_oid: first.base_oid,
      goal_ref: first.goal_ref, requirements: first.requirements, policy: first.policy, role_bindings: first.role_bindings,
    });
    const removed = await create(secondTitle);
    const next = await create("다음 초안");
    // 이미 실행 중인 첫 미션 뒤에 두 초안이 대기하는 순차 기록을 복원한다.
    const journal = "/src/features/missions/missionBatchJournal.ts";
    const store = "/src/features/missions/missionBatchStore.ts";
    const { BATCH_KEY }: typeof import("../../src/features/missions/missionBatchJournal") = await import(journal);
    const { restoreMissionBatch }: typeof import("../../src/features/missions/missionBatchStore") = await import(store);
    const requests = [{ mission_id: id, revision: "1" }, removed, next].map(item => ({
      id: item.mission_id, revision: item.revision, requestId: crypto.randomUUID(),
    }));
    localStorage.setItem(BATCH_KEY, JSON.stringify({ through: 0, requests }));
    await restoreMissionBatch();
    return { id, task, run, removed: removed.mission_id, next: next.mission_id };
  }, { id, secondTitle });
}

async function completeMission(page: Page, id: string) {
  await page.evaluate(async id => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    client.seedMissionEntities(id, [{ kind: "mission", value: { ...mission, state: "completed" } }]);
  }, id);
}

test("묶음 실행에서 모의 CLI 실패 후 계속하면 다음 미션만 시작하고 보드 대기열이 갱신된다", async ({ page }) => {
  const { id, task, run, removed: second, next: third } = await openSequentialBatch(page, "두 번째 미션");
  // 모의 데몬은 running 상태만 기록하므로, 수락한 모든 시작 요청을 로컬 CLI에 연결한다.
  const cliStarts: string[] = [];
  await page.exposeFunction("startBatchCli", (missionId: string) => {
    const output = execFileSync(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "--", missionId],
      { env: {}, encoding: "utf8", timeout: 5000 });
    cliStarts.push(output);
  });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const control = client.missionControl.bind(client);
    client.missionControl = async params => {
      const result = await control(params);
      if (params.action === "start") {
        const bridge = window as typeof window & { startBatchCli(id: string): Promise<void> };
        await bridge.startBatchCli(params.mission_id);
      }
      return result;
    };
  });
  const cli = spawnSync(process.execPath, ["-e", "process.exit(1)"], { env: {}, timeout: 5000 });
  expect(cli.status).toBe(1);
  await page.evaluate(async ({ id, task, run, code }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const state = code === 0 ? "succeeded" : "failed";
    client.seedMissionEntities(id, [
      { kind: "run", value: { ...run, state, ended_at: new Date().toISOString() } },
      { kind: "task", value: { ...task, state, active_run_id: null } },
      { kind: "mission", value: { ...mission, state: state === "failed" ? "failed" : "completed" } },
    ]);
  }, { id, task, run, code: cli.status });

  const queue = page.getByRole("region", { name: /순차 실행 대기열/ });
  await expect(queue).toContainText("미션이 실패해 순차 실행을 멈췄습니다");
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  await queue.getByRole("button", { name: "통합 관제" }).click();
  const batch = page.getByRole("region", { name: "초안 묶음 실행" });
  const rows = batch.getByRole("listitem");
  await expect(rows.filter({ hasText: "순서 대기" })).toHaveCount(2);
  const resume = batch.getByRole("button", { name: "실패한 미션 건너뛰고 계속" });
  await expect(resume).toBeEnabled();
  expect(cliStarts).toEqual([]);
  await resume.click();
  await expect(resume).toHaveCount(0);
  await expect(batch.getByRole("alert")).toHaveCount(0);
  await expect(rows.first()).toContainText("실패");
  await expect(rows.filter({ hasText: "두 번째 미션" })).toContainText("실행 중");
  await expect(rows.filter({ hasText: "다음 초안" })).toContainText("순서 대기");
  const states = await page.evaluate(async ids => {
    const { items } = await window.__mockDaemon!.client.missionList({ archived: false, cursor: null, limit: 10 });
    return ids.map(id => items.find(item => item.id === id)?.state);
  }, [id, second, third]);
  expect(states).toEqual(["failed", "running", "draft"]);

  await rows.first().getByRole("button").click();
  await expect(queue.getByRole("status")).toContainText("1개 대기");
  await expect(queue.getByRole("listitem")).toHaveText([/다음 초안/]);
  await expect(queue).not.toContainText("순차 실행을 멈췄습니다");
  await expect(page.locator(".orchestration-title")).toHaveAccessibleDescription("실행 실패");
  expect(cliStarts).toEqual([second]);
});

test("묶음 실행에서 남은 대기만 취소하면 진행 중인 모의 CLI만 완료되고 두 초안은 시작되지 않는다", async ({ page }) => {
  const { id, task, run, removed, next } = await openSequentialBatch(page);
  await page.locator(".orchestration-board").getByRole("button", { name: "통합 관제" }).click();
  const batch = page.getByRole("region", { name: "초안 묶음 실행" });
  const rows = batch.getByRole("listitem");
  const pending = rows.filter({ hasText: "순서 대기" });
  await expect(pending).toHaveCount(2);
  const stop = batch.getByRole("button", { name: "남은 대기만 취소" });
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(batch.getByRole("button", { name: "묶음 표시 닫기" })).toBeEnabled();
  await expect(rows.first()).toContainText("실행 중");
  await expect(rows.filter({ hasText: "시작 건너뜀" })).toHaveCount(2);

  const states = () => page.evaluate(async ids => {
    const { items } = await window.__mockDaemon!.client.missionList({ archived: false, cursor: null, limit: 10 });
    return ids.map(id => items.find(item => item.id === id)?.state);
  }, [id, removed, next]);
  expect(await states()).toEqual(["running", "draft", "draft"]);
  await finishWithFixture(page, id, task, run, task.title);
  await completeMission(page, id);
  await expect(batch.getByRole("status")).toContainText("3개 중 1개 완료");
  await expect(rows.first()).toContainText("완료");
  await expect(rows.filter({ hasText: "시작 건너뜀" })).toHaveCount(2);
  expect(await states()).toEqual(["completed", "draft", "draft"]);
});

test("보드에서 순차 대기열의 한 항목을 제외하면 모의 CLI 완료 후 남은 미션만 시작한다", async ({ page }) => {
  const { id, task, run, removed, next } = await openSequentialBatch(page);
  const queue = page.getByRole("region", { name: /순차 실행 대기열/ });
  await expect(queue.getByRole("status")).toContainText("2개 대기");
  await expect(queue.getByRole("button", { name: /3번째 미션 ‘다음 초안’/ })).toBeVisible();
  await queue.getByRole("button", { name: /2번째 미션 ‘제외할 초안’ 대기열에서 제외/ }).click();
  await expect(queue.getByRole("status")).toContainText("1개 대기");
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect(queue.getByRole("button", { name: /2번째 미션 ‘다음 초안’/ })).toBeVisible();

  const card = page.getByRole("article", { name: task.title, exact: true });
  await expect(card.locator(".orchestration-title")).toHaveAccessibleDescription("실행 중");
  await finishWithFixture(page, id, task, run, task.title);
  await card.getByRole("button", { name: /실행 결과 원문/ }).click();
  await expect(card.locator(".orchestration-result")).toHaveText(`처리 완료: ${task.title}`);
  await completeMission(page, id);
  await expect(queue).toHaveCount(0);
  await expect.poll(() => page.evaluate(async ids => {
    const { items } = await window.__mockDaemon!.client.missionList({ archived: false, cursor: null, limit: 10 });
    return ids.map(id => items.find(item => item.id === id)?.state);
  }, [id, removed, next])).toEqual(["completed", "draft", "running"]);
});

test("보드에서 중단을 확인한 작업만 모의 CLI를 종료하고 취소 상태를 표시한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").click();
  const title = page.locator(".orchestration-title").filter({ hasText: "작업 1" });
  const other = page.locator(".orchestration-title").filter({ hasText: "작업 2" });
  const cli = spawn(process.execPath, ["-e", `
    process.stdin.once("data", () => process.exit(130));
    console.log("ready");
  `], { env: {} });
  const exited = once(cli, "exit");
  let stops = 0;
  try {
    await once(cli.stdout, "data");
    await page.exposeFunction("stopFixtureCli", async () => {
      stops++;
      cli.stdin.end("stop");
      const [code] = await exited;
      return code;
    });
    await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const snapshot = () => client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const { entities } = await snapshot();
      // seedAndOpen은 계획 단계로 시작한다. 구현 작업은 구현 단계에서만 중단 후 재시도할 수 있다.
      const mission = client.missions.find(item => item.id === missionId)!;
      client.seedMissionEntities(missionId, [{ kind: "mission", value: { ...mission, phase: "implementing" } }]);
      const task = entities.flatMap(e => e.kind === "task" && e.value.title === "작업 1" ? [e.value] : [])[0];
      const run = entities.flatMap(e => e.kind === "run" && e.value.id === task.active_run_id ? [e.value] : [])[0];
      const control = client.missionTaskControl.bind(client);
      client.missionTaskControl = async params => {
        const result = await control(params);
        if (params.action === "cancel" && params.mission_id === missionId && params.task_id === task.id) {
          // 모의 데몬은 할 일만 취소한다. CLI 종료가 확인된 뒤 실행 종료 이벤트를 공급한다.
          const code = await (window as typeof window & { stopFixtureCli(): Promise<number> }).stopFixtureCli();
          const current = (await snapshot()).entities.find(e => e.kind === "task" && e.value.id === task.id);
          if (code !== 130 || current?.kind !== "task" || current.value.state !== "cancelled") {
            throw new Error("Task cancellation was not confirmed");
          }
          client.seedMissionEntities(missionId, [
            { kind: "task", value: { ...current.value, active_run_id: null } },
            { kind: "run", value: { ...run, state: "cancelled", ended_at: new Date().toISOString() } },
          ]);
        }
        return result;
      };
    }, id);
    const count = page.locator(".orchestration-summary strong");
    await expect(count).toHaveText("실행 2");
    await page.getByRole("button", { name: "실행 관리 · 작업 1", exact: true }).click();
    const stop = page.getByTestId("task-cancel");
    const dialog = page.getByTestId("task-cancel-confirm");
    await stop.click();
    await dialog.getByRole("button", { name: "취소", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(title).toHaveAccessibleDescription("실행 중");
    expect(stops).toBe(0);
    expect(cli.exitCode).toBeNull();
    await stop.click();
    await dialog.getByRole("button", { name: "확인", exact: true }).click();
    await expect(title).toHaveAccessibleDescription("취소됨");
    await expect(count).toHaveText("실행 1");
    await expect(page.getByTestId("task-retry")).toBeEnabled();
    await expect(other).toHaveAccessibleDescription("실행 중");
    expect(stops).toBe(1);
    expect(cli.exitCode).toBe(130);
  } finally {
    if (cli.exitCode === null) cli.kill();
    await exited;
  }
});

test("모의 CLI의 진행 로그와 실패를 확인하고 보드에서 재시도해 완료한다", async ({ page }) => {
  await failedCliFixture(page, "retry");
});

test("보드에서 모델 변경 후 재시도하면 모의 CLI 로그와 완료 카드에 새 모델이 반영된다", async ({ page }) => {
  await failedCliFixture(page, "changeModel");
});

test("실행 대기 중 모델만 변경하면 추가 재시도 없이 모의 CLI 로그와 완료 카드에 새 모델이 반영된다", async ({ page }) => {
  await failedCliFixture(page, "reassign");
});

test("모의 CLI 실패 후 할 일을 취소하면 카드와 실패 건수가 갱신되고 실패한 실행 기록은 유지된다", async ({ page }) => {
  const id = await failedCliFixture(page, "cancel");
  const snapshot = () => page.evaluate(async missionId => {
    const { entities } = await window.__mockDaemon!.client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    return {
      tasks: entities.flatMap(e => e.kind === "task" ? [e.value] : []),
      runs: entities.flatMap(e => e.kind === "run" ? [e.value] : []),
    };
  }, id);
  const before = await snapshot();
  expect(before.runs).toMatchObject([{ state: "failed" }]);
  const title = page.locator("[data-board-task] .orchestration-title");
  const summary = page.locator(".orchestration-board > .orchestration-summary");
  await expect(summary).toContainText("실패 1");
  await page.getByRole("button", { name: "할 일 취소", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "할 일 취소 · 작업 1" });
  await expect(title).toHaveAccessibleDescription("실행 실패");
  await dialog.getByRole("button", { name: "확인", exact: true }).click();
  await expect(title).toHaveAccessibleDescription("취소됨");
  await expect(summary).toContainText("실패 0");
  await expect(page.getByTestId("required-cancelled-notice")).toBeVisible();
  const after = await snapshot();
  expect(after.tasks).toMatchObject([{ id: before.tasks[0].id, state: "cancelled", active_run_id: null }]);
  expect(after.runs).toEqual(before.runs);
});

async function failedCliFixture(page: Page, action: "retry" | "changeModel" | "reassign" | "cancel") {
  const changeModel = action === "changeModel" || action === "reassign";
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  if (changeModel) {
    await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const path = "/src/features/missions/configuration.ts";
      const { newBinding }: typeof import("../../src/features/missions/configuration") = await import(path);
      const binding = { ...newBinding(), label: "대체 모델", model_id: "fixture-alt", program: "/fixture/codex" };
      for (const capability of Object.values(binding.capabilities)) capability.supported = true;
      await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0", binding });
      const mission = client.missions.find(item => item.id === missionId)!;
      client.seedMissionEntities(missionId, [{ kind: "mission", value: {
        ...mission, phase: "implementing", policy: { ...mission.policy, allowed_binding_ids: [binding.id] },
      } }]);
    }, id);
  }
  await page.getByTestId("toggle-board").click();
  const card = page.locator("[data-board-task]");
  const title = card.locator(".orchestration-title");

  // 브라우저 모의 데몬에는 실행 어댑터가 없다. 출력과 종료만 로컬 프로세스로 공급한다.
  for (const attempt of [1, 2]) {
    // 재시도 또는 대기 중 모델 변경 후 데몬에 저장된 배정으로 실행한다.
    const binding = changeModel && attempt === 2 ? await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client;
      const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const task = entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
      const selected = (await client.bindingList()).bindings.find(item => item.id === task.binding_id);
      if (!selected) throw new Error("Retry has no assigned model");
      return selected;
    }, id) : null;
    const cli = spawn(process.execPath, ["-e", `
      console.log("fixture progress " + process.argv.slice(1).join(" "));
      process.stdin.once("data", () => process.exit(process.argv[1] === "1" ? 1 : 0));
    `, String(attempt), ...(binding ? [binding.model_id] : [])], { env: {} });
    try {
      const lines = createInterface({ input: cli.stdout });
      const [output] = await once(lines, "line");
      const runId = await page.evaluate(async ({ id, attempt, output, binding }) => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
        const task = entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
        const previous = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
        if (attempt === 2 && task.state !== "ready") throw new Error("Retry was not applied");
        const run = { ...previous, id: attempt === 1 ? previous.id : crypto.randomUUID(), attempt,
          binding_snapshot: binding, requested_model: binding?.model_id ?? previous.requested_model,
          state: "running" as const, ended_at: null, failure_code: null, last_activity_at: new Date().toISOString() };
        const path = "/src/features/missions/artifactUpload.ts";
        const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(path);
        const body = await uploadTextArtifact(client, output, { missionId: id });
        const activity = client.missionActivity.bind(client);
        client.missionActivity = async params => params.run_id === run.id && params.after_offset === "0"
          ? { body_ref: body, next_offset: body.bytes, complete: true } : activity(params);
        client.seedMissionEntities(id, [
          { kind: "task", value: { ...task, state: "running", active_run_id: run.id, attempt_count: attempt } },
          { kind: "run", value: run },
        ]);
        return run.id;
      }, { id, attempt, output, binding });
      await expect(title).toHaveAccessibleDescription("실행 중");
      if (binding) await expect(card).toContainText("Codex · openai · fixture-alt");
      await card.getByRole("button", { name: /로그 및 진행 상황 보기/ }).click();
      await expect(page.getByTestId("activity-log")).toHaveText(`fixture progress ${attempt}${binding ? " fixture-alt" : ""}`);
      await page.getByTestId("toggle-board").click();
      const exited = once(cli, "exit");
      cli.stdin.end("finish");
      const [code] = await exited;
      expect(code).toBe(attempt === 1 ? 1 : 0);
      await page.evaluate(async ({ id, runId, code }) => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
        const run = entities.flatMap(e => e.kind === "run" && e.value.id === runId ? [e.value] : [])[0];
        const task = entities.flatMap(e => e.kind === "task" && e.value.id === run.task_id ? [e.value] : [])[0];
        const state = code === 0 ? "succeeded" : "failed";
        client.seedMissionEntities(id, [
          { kind: "task", value: { ...task, state, active_run_id: null } },
          { kind: "run", value: { ...run, state, ended_at: new Date().toISOString() } },
        ]);
      }, { id, runId, code });
    } finally {
      if (cli.exitCode === null) cli.kill();
    }
    if (attempt === 1) {
      await expect(title).toHaveAccessibleDescription("실행 실패");
      await card.getByRole("button", { name: /재시도 및 복구 옵션/ }).click();
      if (action === "cancel") return id;
      const alternative = page.getByTestId("reassign-picker").getByRole("button", { name: /^Codex · 대체 모델 · fixture-alt/ });
      if (action === "changeModel") {
        await page.getByRole("button", { name: "모델 변경 후 재시도", exact: true }).click();
        await alternative.click();
        await page.getByTestId("confirm-model-retry").click();
        await expect(page.getByTestId("reassign-picker")).toHaveCount(0);
      } else {
        await page.getByTestId("task-retry").click();
      }
      await expect(title).toHaveAccessibleDescription(/^실행 대기(?: 계획 순서 · 1번째)?$/);
      if (action === "reassign") {
        const calls = await page.evaluateHandle(() => {
          const client = window.__mockDaemon!.client;
          const control = client.missionTaskControl.bind(client);
          const actions: string[] = [];
          client.missionTaskControl = async params => {
            const result = await control(params);
            actions.push(params.action);
            return result;
          };
          return actions;
        });
        await page.getByRole("button", { name: "모델 변경", exact: true }).click();
        await alternative.click();
        await expect.poll(() => calls.jsonValue()).toEqual(["reassign"]);
        await expect(title).toHaveAccessibleDescription(/^실행 대기(?: 계획 순서 · 1번째)?$/);
        await expect(card).toContainText("배정 모델 · Codex · openai · fixture-alt");
        await calls.dispose();
      }
    }
  }
  await expect(title).toHaveAccessibleDescription("할 일 완료");
  if (changeModel) await expect(card).toContainText("Codex · openai · fixture-alt");
  await expect(page.getByTestId("task-retry")).toHaveCount(0);
  return id;
}
