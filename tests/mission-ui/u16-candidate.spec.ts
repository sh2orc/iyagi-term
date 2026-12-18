/**
 * U16 — 결과 확정: 직접 확인을 모두 체크해야 확정 버튼이 열리고, 후보가 바뀌면
 * disable + 갱신 요구, 갱신 후에는 새 후보 기준으로 다시 확인한다.
 */

import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import {
  harnessReplaceCandidate,
  harnessStageForAcceptance,
  prepare,
  seedAndOpen,
} from "./helpers";

test.beforeEach(async ({ page }) => {
  await prepare(page);
});

async function checkAll(section: Locator): Promise<void> {
  for (const box of await section.getByRole("checkbox").all()) {
    if (!(await box.isDisabled()) && !(await box.isChecked())) await box.check();
  }
}

test("결과 상세 폭 320~375px에서 긴 파일명과 검증 명령이 있는 요구사항을 가로 스크롤 없이 읽는다", async ({ page }) => {
  const missionId = await seedAndOpen(page, { agents: 1 });
  await harnessStageForAcceptance(page, missionId);
  const filename = "LoginSessionTokenRefreshIntegrationTest.kt";
  const command = "verifySessionTokenRefreshAfterReauthentication";
  await page.evaluate(async ({ missionId, filename, command }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const mission = client.missions.find(item => item.id === missionId);
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const verify = entities.find(entity => entity.kind === "task" && entity.value.kind === "verify");
    if (!mission || verify?.kind !== "task") throw new Error("Missing verification fixture");
    const requirements = mission.requirements.map(req => ({ ...req, text: `${filename} 테스트를 통과한다` }));
    client.seedMissionEntities(missionId, [
      { kind: "mission", value: { ...mission, requirements } },
      { kind: "task", value: { ...verify.value, title: `verify: ${command}` } },
    ]);
  }, { missionId, filename, command });

  const details = page.getByTestId("result-details");
  const row = details.getByTestId("req-row");
  await expect(row).toContainText(filename);
  await expect(row).toContainText(command);
  // 600px 이하 창은 모바일 홈으로 전환되므로 200% 확대해 결과 패널의 실효 폭을 맞춘다.
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  for (const width of [320, 360, 375]) {
    await page.setViewportSize({ width: width * 2, height: 1440 });
    await expect.poll(() => details.evaluate(el => el.clientWidth)).toBe(width);
    const overflow = await details.evaluate(el => el.scrollWidth - el.clientWidth);
    expect(overflow, `${width}px 결과 상세 가로 넘침`).toBeLessThanOrEqual(1);
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ ratio: 0.99 });
  }
});

test("결과 검토에서 키보드로 첫 20개 밖의 삭제 파일을 찾고 새 후보의 전체 목록으로 돌아간다", async ({ page, browserName }) => {
  const missionId = await seedAndOpen(page, { agents: 1 });
  const { candidateId } = await harnessStageForAcceptance(page, missionId);
  await page.evaluate(async ({ missionId, candidateId }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const candidate = snapshot.entities.find(entity => entity.kind === "candidate" && entity.value.id === candidateId);
    if (candidate?.kind !== "candidate") throw new Error("Missing candidate fixture");
    const entries = Array.from({ length: 20 }, (_, i) => ({ path: `src/file-${i}.ts`, change: "modified" }));
    entries[0].path = "src/release notes.ts";
    entries[1].path = "src/release  notes.ts";
    entries.push({ path: "docs/retired.md", change: "deleted" });
    const modulePath = "/src/features/missions/artifactUpload.ts";
    const { uploadTextArtifact }: typeof import("../../src/features/missions/artifactUpload") = await import(modulePath);
    const manifest = await uploadTextArtifact(client, JSON.stringify({ entries }), { missionId });
    client.seedMissionEntities(missionId, [{ kind: "candidate", value: { ...candidate.value, manifest_ref: manifest } }]);
  }, { missionId, candidateId });

  const filter = page.getByRole("group", { name: "변경 유형" });
  const deleted = filter.getByRole("button", { name: "삭제 (1)" });
  const files = page.getByTestId("result-file");
  await expect(filter).toBeVisible();
  await expect(files).toHaveCount(20);
  // DOM 원문에만 공백이 남으면 서로 다른 두 경로가 화면에서는 같아 보인다.
  expect((await files.locator(".result-review-path").allInnerTexts()).slice(0, 2))
    .toEqual(["src/release notes.ts", "src/release  notes.ts"]);
  await filter.getByRole("button", { name: "수정 (20)" }).press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
  await expect(deleted).toBeFocused();
  await page.keyboard.press("Space");
  await expect(deleted).toHaveAttribute("aria-pressed", "true");
  await expect(deleted).toBeFocused();
  await expect(files).toHaveCount(1);
  await expect(files).toContainText("docs/retired.md");

  await harnessReplaceCandidate(page, missionId);
  await expect(filter).toHaveCount(0);
  await expect(files).toHaveText(/src\/login\.ts/);
});

test("U16: 직접 확인 후 확정 가능, 검토 중 후보가 교체되면 disable되고 갱신 후 다시 확인한다", async ({ page }) => {
  const missionId = await seedAndOpen(page, { agents: 2 });
  await harnessStageForAcceptance(page, missionId);

  // 확정 대기 → 오른쪽 아래가 결과 화면으로 바뀐다.
  const review = page.getByTestId("result-review");
  await expect(review).toBeVisible({ timeout: 10_000 });
  const accept = page.getByTestId("accept-button");
  await expect(page.getByTestId("result-status")).toContainText("확정 대기");
  await expect(accept).toBeDisabled();
  await expect(page.getByTestId("accept-blocked-reason")).toBeVisible();
  await expect(page.getByTestId("result-file")).toHaveCount(2);

  const confirmations = page.getByTestId("human-confirmations");
  await checkAll(confirmations);
  await expect(accept).toBeEnabled();

  // daemon 쪽에서 후보가 교체되었다(05 §9).
  await harnessReplaceCandidate(page, missionId);
  await expect(accept).toBeDisabled({ timeout: 10_000 });
  await expect(page.getByTestId("candidate-changed")).toContainText("결과가 바뀌었습니다");

  // 갱신하면 새 후보로 다시 binding되고, 확인 체크는 새 후보 기준으로 다시 받는다.
  await page.getByTestId("candidate-changed").locator("button").click();
  await expect(page.getByTestId("candidate-changed")).toHaveCount(0);
  await expect(accept).toBeDisabled();
  await checkAll(confirmations);
  await expect(accept).toBeEnabled({ timeout: 10_000 });
});

test("320px 결과 버리기에서 보관 실패 후 확인 체크를 유지하고 키보드로 보관만 재시도한다", async ({ page }) => {
  const id = await seedAndOpen(page, { agents: 2 });
  await page.setViewportSize({ width: 320, height: 667 });
  await harnessStageForAcceptance(page, id);
  const probe = await page.evaluateHandle(async id => {
    const client = window.__mockDaemon!.client;
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const control = client.missionControl.bind(client);
    const calls: string[] = [];
    client.missionControl = async params => {
      calls.push(params.action);
      if (params.action === "archive" && calls.length === 2) throw new RpcClientError("STORAGE_UNAVAILABLE", "retry");
      return control(params);
    };
    return { calls, async snapshot() {
      const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
      return entities.find(e => e.kind === "mission")!.value;
    } };
  }, id);
  const review = page.getByTestId("result-review");
  if (!await review.isVisible()) await page.getByTestId("toggle-result").press("Enter");
  const box = review.getByTestId("human-confirmations").getByRole("checkbox").first();
  await box.press("Space");
  await expect(box).toBeChecked();
  await review.getByTestId("discard-button").press("Enter");
  await expect(review.getByTestId("discard-confirm-cancel")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(review.getByTestId("discard-confirm-ok")).toBeFocused();
  await page.keyboard.press("Enter");
  const alert = review.getByRole("alert").filter({ hasText: "잠시 후 다시 시도하세요" });
  await expect(alert).toBeVisible();
  const retry = alert.getByRole("button", { name: "다시 시도" });
  await expect(box).toBeChecked();
  expect(await probe.evaluate(p => p.snapshot())).toMatchObject({ state: "cancelled", archived_at: null });
  await expect(alert.locator("..")).toBeFocused();
  await expect(alert).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(review).toHaveCount(0);
  expect((await probe.evaluate(p => p.snapshot())).archived_at).not.toBeNull();
  expect(await probe.evaluate(p => p.calls)).toEqual(["cancel", "archive", "archive"]);
});

test("320×667에서 결과 확정 실패 안내와 확인 버튼이 함께 보이고 키보드로 다시 확정한다", async ({ page }) => {
  const id = await seedAndOpen(page, { agents: 2 });
  await page.setViewportSize({ width: 320, height: 667 });
  const { candidateId } = await harnessStageForAcceptance(page, id);
  const rejectFirst = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const accept = client.missionAccept.bind(client);
    let reject!: (error: Error) => void;
    const pending = new Promise<never>((_, fail) => { reject = fail; });
    client.missionAccept = async () => {
      client.missionAccept = accept;
      return pending;
    };
    return () => reject(new Error("gateway"));
  });
  const snapshot = () => page.evaluate(async mission_id => {
    const { entities } = await window.__mockDaemon!.client.missionSnapshot({ mission_id, snapshot_id: null, cursor: null });
    return entities.find(e => e.kind === "mission")!.value;
  }, id);
  const review = page.getByTestId("result-review");
  if (!await review.isVisible()) await page.getByTestId("toggle-result").press("Enter");
  const boxes = review.getByTestId("human-confirmations").getByRole("checkbox");
  await expect(boxes).toHaveCount(2);
  for (const box of await boxes.all()) await box.press("Space");
  await review.getByTestId("accept-button").press("Enter");
  await expect(review.getByTestId("accept-confirm-cancel")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const ok = review.getByTestId("accept-confirm-ok");
  await expect(ok).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(ok).toBeDisabled();
  await rejectFirst.evaluate(fail => fail());

  await expect(review.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(ok).toBeFocused();
  await expect(ok).toBeInViewport({ ratio: 1 });
  for (const box of await boxes.all()) await expect(box).toBeChecked();
  expect(await snapshot()).toMatchObject({ phase: "awaiting_acceptance", accepted_at: null });
  await page.keyboard.press("Enter");
  await expect(review.getByTestId("result-status")).toHaveText("확정됨");
  await expect(review.getByRole("alert")).toHaveCount(0);
  expect(await snapshot()).toMatchObject({
    state: "completed", phase: "done", candidate_id: candidateId, accepted_at: expect.any(String),
  });
});

test("결과 확정을 연속 클릭하고 응답이 유실돼도 확정 이벤트와 완료 안내만 남는다", async ({ page }) => {
  const id = await seedAndOpen(page, { agents: 2 });
  await harnessStageForAcceptance(page, id);
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const accept = client.missionAccept.bind(client);
    let calls = 0;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.missionAccept = async params => {
      calls++;
      await pending;
      await accept(params);
      throw new Error("response lost");
    };
    return { release, calls: () => calls };
  });
  const review = page.getByTestId("result-review");
  await expect(review).toBeVisible();
  await checkAll(review.getByTestId("human-confirmations"));
  await review.getByTestId("accept-button").click();
  const ok = review.getByTestId("accept-confirm-ok");
  await ok.dblclick();
  await expect(ok).toBeDisabled();
  await probe.evaluate(p => p.release());
  await expect(review.getByTestId("result-status")).toHaveText("확정됨");
  await expect(ok).toHaveCount(0);
  expect(await probe.evaluate(p => p.calls())).toBe(1);
  const events = await page.evaluate(mission_id =>
    window.__mockDaemon!.client.missionEvents({ mission_id, after_seq: "0", limit: 200 }), id);
  expect(events.events.filter(event => event.type === "accepted")).toHaveLength(1);
  await expect(review.getByRole("alert")).toHaveCount(0);
});
