import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

/**
 * 실제 데몬에서 "이어서 열기"가 시작 줄에서 자리를 잃었을 때를 확인한다.
 *
 * - 이어서 열기 실행(workload.launch)만 실제 데몬으로 보낸다. attach는 끝내지 않아
 *   첫 대화가 시작 슬롯을 쥔 채 둘째 대화가 줄에서 차례를 기다린다.
 * - 기다리는 사이 둘째 pane의 view가 바뀌면 항목은 시작하지 않고 버려진다 —
 *   실제 데몬에는 첫 대화만 떠 있고 화면에는 다시 누르라는 알림이 뜬다.
 * - 버려진 뒤 다시 누르면 실제 데몬에 둘째 대화가 뜬다(열쇠가 남아 무음으로 끝나지 않는다).
 *
 * view는 프런트엔드 자리다(데몬이 갖지 않는다). 여기서는 자동 복구가 자리를 새 view로
 * 바꾸는 순간을 스토어로 재현하고, 데몬에 실제로 무엇이 떴는지를 함께 확인한다.
 */

const FIRST_SESSION = "0123456789abcde0";
const SECOND_SESSION = "0123456789abcde1";

const panePhases = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((p) => p.phase).join(","))`);

/** 알림과 재개 버튼이 겹친 넓이·높이 — 0이면 알림이 그 버튼을 덮지 않는다. */
const toastOverlap = (page: Page, leafId: string) =>
  page.evaluate((id) => {
    const pane = document.querySelector(`[data-leaf-id="${id}"]`);
    const button = [...(pane?.querySelectorAll(".pane-overlay-resume button") ?? [])]
      .find((candidate) => candidate.textContent?.trim() === "이어서 열기");
    const toast = document.querySelector(".toast");
    if (!button || !toast) return null;
    const a = toast.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    return {
      w: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
      h: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
    };
  }, leafId);

/** 재개 버튼 중심에서 실제로 클릭을 받는 버튼의 글자 — 알림이 덮으면 알림 문구가 된다. */
const clickTarget = (page: Page, leafId: string) =>
  page.evaluate((id) => {
    const pane = document.querySelector(`[data-leaf-id="${id}"]`);
    const button = [...(pane?.querySelectorAll(".pane-overlay-resume button") ?? [])]
      .find((candidate) => candidate.textContent?.trim() === "이어서 열기");
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit?.closest("button")?.textContent?.trim() ?? null;
  }, leafId);

test("실제 데몬에서 대기 중 자리가 바뀌면 버려진 대화를 띄우지 않고 다시 누르라고 알린다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the real daemon");
  test.setTimeout(120_000);

  const dir = await mkdtemp(join(tmpdir(), "iyagi-agent-resume-daemon-"));
  // 이어서 열기가 실제로 뜨는 실행 파일 — 인자는 무시하고 살아 있는 PTY로 남는다.
  const program = join(dir, "agent-fixture");
  await writeFile(program, [
    "#!/bin/sh",
    "printf 'RESUMED %s\\n' \"$*\"",
    "while IFS= read -r line; do printf 'seen:%s\\n' \"$line\"; done",
    "",
  ].join("\n"));
  await chmod(program, 0o755);

  const daemon = startTestDaemon(dir);
  const exited = once(daemon, "exit");
  const launches: Array<Record<string, unknown>> = [];
  try {
    await expect.poll(async () => {
      try {
        return Boolean((await rpc(dir, "system.snapshot", {})).result);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (code === "ENOENT" || code === "ECONNREFUSED") return false;
        throw error;
      }
    }, { timeout: 20_000 }).toBe(true);

    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const darwin: boolean = await page.evaluate(async () =>
      (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(page.locator(".terminal-pane")).toHaveCount(2);
    await expect.poll(() => panePhases(page)).toBe("live,live");

    // 두 pane 모두 끝난 대화(각기 다른 대화)가 된다.
    const ids: string[] = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
      const panes = { ...m.useWorkbenchStore.getState().panes };
      const ids = Object.keys(panes);
      const sessions = ${JSON.stringify([FIRST_SESSION, SECOND_SESSION])};
      ids.forEach((id, i) => {
        panes[id] = { ...panes[id], phase: "exited", agent: null, resume: {
          recordId: "rec-" + i, agent: "codex", agentSessionId: sessions[i],
          cwd: ${JSON.stringify(dir)}, title: "대화 " + i, program: ${JSON.stringify(program)},
        } };
      });
      m.useWorkbenchStore.setState({ panes });
      return ids;
    })`);
    const [first, second] = ids;
    const pane = (leafId: string) => page.locator(`[data-leaf-id="${leafId}"]`);

    // 이어서 열기 실행만 실제 데몬으로 보낸다. attach는 끝내지 않아 첫 시작이 슬롯을 쥔다.
    await page.exposeFunction("daemonResumeLaunch", async (params: Record<string, unknown>) => {
      launches.push(params);
      const frame = await rpc(dir, "workload.launch", params);
      if (frame.error) throw Object.assign(new Error(frame.error.message ?? "launch failed"), frame.error);
      return frame.result;
    });
    await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
      const state = m.useWorkbenchStore.getState();
      if (state.host) m.useWorkbenchStore.setState({ host: { ...state.host, pressure: "WARNING", cpu_pressure: "WARNING" } });
      const client = window.__mockDaemon.client;
      const snapshot = client.systemSnapshot.bind(client);
      client.systemSnapshot = async (...args) => {
        const result = await snapshot(...args);
        return { ...result, host: { ...result.host, pressure: "WARNING", cpu_pressure: "WARNING" } };
      };
      client.workloadLaunch = (params) => window.daemonResumeLaunch(params);
      client.sessionAttach = () => new Promise(() => {});
    })`);

    await pane(first).getByRole("button", { name: "이어서 열기", exact: true }).click();
    await expect.poll(() => launches.length, { timeout: 20_000 }).toBe(1);
    expect(JSON.stringify(launches[0])).toContain(FIRST_SESSION);

    await pane(second).getByRole("button", { name: "이어서 열기", exact: true }).click();
    await expect(pane(second).locator(".pane-overlay-waiting")).toBeVisible();

    // 기다리는 사이 자동 복구가 이 자리를 새 view로 바꿨다 — 항목은 시작하지 않고 버려진다.
    await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
      const state = m.useWorkbenchStore.getState();
      const leafId = ${JSON.stringify(second)};
      m.useWorkbenchStore.setState({ panes: { ...state.panes, [leafId]: { ...state.panes[leafId], viewId: "view-changed" } } });
      // 앱이 자리를 바꿀 때처럼 분할 트리의 leaf도 같은 view로 맞춘다.
      m.useWorkbenchStore.getState().patchLeaf(leafId, { view_id: "view-changed" });
    })`);

    await expect(page.locator(".toast").filter({ hasText: "창 상태가 바뀌어" })).toBeVisible();
    // 알림이 떠 있는 상태를 고정한다 — 자동으로 닫히면 경계·클릭 검증이 빗나간다.
    await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.setToastPaused(true))`);
    // 버려진 자리에는 버튼이 그대로 남아 다시 누를 수 있다.
    await expect(pane(second).locator(".pane-overlay-resume")).toBeVisible();
    const resumeButton = pane(second).getByRole("button", { name: "이어서 열기", exact: true });
    await expect(resumeButton).toBeVisible();
    // 알림이 그 버튼을 덮지 않는다 — 다시 누르라는 안내가 누를 자리를 가로채면 안 된다.
    // 가로 범위만 겹치고 세로로 떨어져 있으면 덮은 것이 아니므로 실제 교차 면적으로 본다.
    const overlap = await toastOverlap(page, second);
    expect(overlap && overlap.w * overlap.h).toBe(0);
    expect(await clickTarget(page, second)).toBe("이어서 열기");
    // 버려진 대화는 실제 데몬에 뜨지 않았다.
    expect(launches).toHaveLength(1);
    expect(JSON.stringify(launches)).not.toContain(SECOND_SESSION);
    expect((await rpc(dir, "system.snapshot", {})).result.workloads).toHaveLength(1);

    // 알림이 떠 있는 그대로 다시 누르면 실제 데몬에 뜬다 — 열쇠가 남아 무음으로 끝나지 않는다.
    await expect(page.locator(".toast")).toBeVisible();
    await resumeButton.click();
    await expect.poll(() => launches.length, { timeout: 60_000 }).toBe(2);
    expect(JSON.stringify(launches[1])).toContain(SECOND_SESSION);
    expect((await rpc(dir, "system.snapshot", {})).result.workloads).toHaveLength(2);
  } finally {
    daemon.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});
