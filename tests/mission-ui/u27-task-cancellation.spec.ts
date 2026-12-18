import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

test("할 일 중단 확인에서 키보드로 돌아오면 상세 화면과 실행 중인 할 일을 유지한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("toggle-detail").click();
  await page.getByTestId("team-row").first().click();

  const trigger = page.getByRole("button", { name: "이 할 일 실행 중단", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  const dismiss = dialog.getByRole("button", { name: "취소", exact: true });
  await expect(dismiss).toBeFocused();
  await expect(dialog).toHaveAccessibleName(/이 할 일 실행 중단.*작업 1/);
  await expect(dialog).toHaveAccessibleDescription(/계속할까요\? 필수 할 일을 취소해도 완료 조건은 그대로입니다/);

  await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(dialog.getByRole("button", { name: "확인", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Space");
  await expect(dismiss).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  const tasks = await page.evaluate(async (missionId) => {
    const { entities } = await window.__mockDaemon!.client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    return entities.flatMap(entity => entity.kind === "task" ? [entity.value.state] : []);
  }, id);
  expect(tasks).toEqual(["running"]);

  await page.keyboard.press("Enter");
  await expect(dismiss).toBeFocused();
  await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Shift+Tab" : "Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("required-cancelled-notice")).toBeVisible();
  await expect(page.getByRole("heading", { name: "작업 1", exact: true })).toBeFocused();
});

test("320px에서 할 일 중단을 재시도한 뒤 Escape로 검색 중인 팀 목록에 돌아간다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.setViewportSize({ width: 320, height: 667 });
  await page.evaluate(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client;
    const control = client.missionTaskControl.bind(client);
    client.missionTaskControl = async () => {
      client.missionTaskControl = control;
      throw new RpcClientError("STORAGE_UNAVAILABLE", "retry");
    };
  });
  const search = page.getByTestId("team-search");
  await search.fill("작업 1");
  const row = page.getByTestId("team-row");
  await expect(row).toHaveCount(1);
  await row.press("Enter");
  await page.getByTestId("task-cancel").press("Enter");
  const dialog = page.getByTestId("task-cancel-confirm");
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "확인" })).toBeFocused();
  await page.keyboard.press("Enter");
  const alert = page.getByTestId("run-detail").getByRole("alert");
  await expect(alert).toContainText("잠시 후 다시 시도하세요");
  await alert.getByRole("button", { name: "다시 시도" }).press("Enter");
  await expect(page.getByTestId("required-cancelled-notice")).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "작업 1", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("작업 1");
  await expect(row).toBeFocused();
});

for (const layout of ["700", "zoom200"] as const) {
  test(`필수 작업 취소 후 조건을 확인하고 ${layout} 화면에서 명시적으로 재시도한다`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: layout === "700" ? 700 : 1440, height: 900 });
    await prepare(page);
    const id = await seedAndOpen(page, { agents: 1 });
    const prior = await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const mission = snapshot.entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
      const task = snapshot.entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
      const source = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      const run = { ...source, state: "cancelled" as const, ended_at: "2026-09-16T00:00:00Z" };
      client.seedMissionEntities(missionId, [
        { kind: "mission", value: { ...mission, phase: "implementing" } },
        { kind: "task", value: { ...task, kind: "implement", role: "builder", required: true, active_run_id: null, state: "cancelled" } },
        { kind: "run", value: run },
      ]);
      return { taskId: task.id, run, requirements: mission.requirements };
    }, id);
    if (layout === "zoom200") await page.evaluate(() => { document.body.style.zoom = "2"; });
    await page.getByTestId("toggle-detail").click();
    await page.getByTestId("team-row").first().click();
    const notice = page.getByTestId("required-cancelled-notice");
    await expect(notice).toContainText("필수 할 일을 취소해도 완료 조건은 그대로입니다");
    const retry = page.getByTestId("task-retry");
    await retry.scrollIntoViewIfNeeded();
    await expect(retry).toBeInViewport({ ratio: 0.99 });
    await expect(notice).toBeInViewport({ ratio: 0.99 });
    await expect(retry).toBeEnabled();
    const width = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(width.scroll).toBeLessThanOrEqual(width.width + 1);
    await page.screenshot({ path: testInfo.outputPath(`task-cancellation-${layout}.png`) });
    await retry.click();
    await expect(retry).toHaveCount(0);
    const after = await page.evaluate(async missionId => (await window.__mockDaemon!.client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null })).entities, id);
    expect(after.flatMap(e => e.kind === "task" && e.value.id === prior.taskId ? [e.value] : [])[0]).toMatchObject({ state: "ready", required: true });
    expect(after.flatMap(e => e.kind === "run" ? [e.value] : [])).toEqual([prior.run]);
    expect(after.flatMap(e => e.kind === "mission" ? [e.value.requirements] : [])[0]).toEqual(prior.requirements);
  });
}
