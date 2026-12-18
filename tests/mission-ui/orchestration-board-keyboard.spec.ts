import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

async function expectVisibleFocus(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  await expect(target).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
}

test("선행 작업으로 이동하면 카드 제목에 초점이 가고 실행 상태도 함께 읽힌다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []);
    const parent = tasks.find(task => task.title === "작업 1")!;
    const child = tasks.find(task => task.title === "작업 2")!;
    client.seedMissionEntities(missionId, [
      { kind: "task", value: { ...child, depends_on: [parent.id] } },
    ]);
  }, id);
  await page.getByTestId("toggle-board").press("Enter");
  const dependency = page.locator(".orchestration-deps button");
  await dependency.press("Enter");
  const title = page.locator(".orchestration-title").filter({ hasText: "작업 1" });
  await expectVisibleFocus(title);
  await expect(title).toHaveAccessibleName("작업 1");
  await expect(title).toHaveAccessibleDescription("실행 중");
});

test("같은 제목의 대기 카드를 Tab으로 구분하고 계획 순서 변경 후에도 현재 위치를 안내한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  const setOrder = (reverse: boolean) => page.evaluate(async ({ id, reverse }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []).sort((a, b) => a.id.localeCompare(b.id));
    client.seedMissionEntities(id, tasks.map((task, i) => ({
      kind: "task", value: { ...task, title: "검증", state: "planned", active_run_id: null, ordinal: reverse ? 1 - i : i },
    })));
    return tasks[1].id;
  }, { id, reverse });
  const second = await setOrder(false);
  await page.getByTestId("toggle-board").press("Enter");
  const titles = page.locator("[data-lane=waiting] .orchestration-title");
  await expect(titles).toHaveCount(2);
  const current = page.locator(`[data-board-task="${second}"] .orchestration-title`);
  await titles.first().focus();
  for (let i = 0; i < 5 && !await current.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expectVisibleFocus(current);
  await expect(current).toHaveAccessibleDescription("선행 할 일 대기 계획 순서 · 2번째");
  await setOrder(true);
  await expect(titles.first()).toBeFocused();
  await expect(current).toBeFocused();
  await expect(current).toHaveAccessibleDescription("선행 할 일 대기 계획 순서 · 1번째");
  await expect(page.locator('[data-lane=waiting] small[aria-live=polite]')).toHaveText("계획 순서 · 1번째");
});

for (const finish of [false, true]) {
  test(`초점이 있는 카드의 ${finish ? "완료 후 열 이동" : "실행 중단 진행"} 상태를 안내한다`, async ({ page }) => {
    await prepare(page);
    const id = await seedAndOpen(page, { agents: 1 });
    await page.getByTestId("toggle-board").press("Enter");
    const title = page.locator(".orchestration-title");
    await title.focus();
    await expect(title).toHaveAccessibleDescription("실행 중");
    const status = page.locator('[data-board-task] [aria-live="polite"]');
    await expect(status).toHaveText("실행 중");
    await page.evaluate(async ({ id, finish }) => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const { entities } = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
      const task = entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
      const run = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      client.seedMissionEntities(id, finish ? [
        { kind: "task", value: { ...task, state: "succeeded", active_run_id: null } },
        { kind: "run", value: { ...run, state: "succeeded", ended_at: new Date().toISOString() } },
      ] : [{ kind: "run", value: { ...run, state: "stopping" } }]);
    }, { id, finish });
    const label = finish ? "할 일 완료" : "중단 중";
    await expect(title).toHaveAccessibleDescription(label);
    await expect(title).toBeFocused({ timeout: 1500 });
    await expect(status).toHaveText(label);
    await page.keyboard.press("Tab");
    await expect(status).toHaveCount(0);
  });
}

test("키보드로 카드 실행 관리를 열고 닫을 때 대상 이름과 포커스 표시가 유지된다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").press("Enter");
  const card = page.locator("[data-board-task]").filter({ hasText: "실행 관리" }).first();
  const title = card.locator(".orchestration-title");
  const name = `실행 관리 · ${await title.innerText()}`;
  const manage = card.getByRole("button", { name, exact: true });
  await expect(manage).toHaveAttribute("aria-expanded", "false");
  await title.press("Tab");
  for (let i = 0; i < 5 && !await manage.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expectVisibleFocus(manage);
  await page.keyboard.press("Enter");
  await expect(manage).toHaveAttribute("aria-expanded", "true");
  const panel = page.getByRole("region", { name, exact: true });
  await expectVisibleFocus(panel.getByRole("heading", { name, exact: true }));
  await page.keyboard.press("Tab");
  await expectVisibleFocus(panel.getByRole("button", { name: "닫기", exact: true }));
  await page.keyboard.press("Space");
  await expect(panel).toBeHidden();
  await expect(manage).toHaveAttribute("aria-expanded", "false");
  await expectVisibleFocus(manage);
});

test("실행 관리에서 중단 확인을 키보드로 닫거나 승인하면 해당 작업에 초점이 남는다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 2 });
  await page.getByTestId("toggle-board").press("Enter");
  const name = "실행 관리 · 작업 1";
  await page.getByRole("button", { name, exact: true }).press("Enter");
  const panel = page.getByRole("region", { name, exact: true });
  const stop = panel.getByRole("button", { name: "이 할 일 실행 중단", exact: true });
  await expect(panel.getByTestId("task-reassign")).toBeDisabled();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expectVisibleFocus(stop);
  await page.keyboard.press("Enter");
  const dialog = panel.getByRole("alertdialog", { name: "이 할 일 실행 중단 · 작업 1" });
  await expectVisibleFocus(dialog.getByRole("button", { name: "취소" }));
  await page.keyboard.press("Escape");
  await expectVisibleFocus(stop);
  await page.keyboard.press("Space");
  await page.keyboard.press("Shift+Tab");
  await expectVisibleFocus(dialog.getByRole("button", { name: "확인" }));
  await page.keyboard.press("Enter");
  await expect(panel.getByTestId("required-cancelled-notice")).toBeVisible();
  await expectVisibleFocus(panel.getByRole("heading", { name }));
});

for (const changeModel of [false, true]) {
  const action = changeModel ? "모델 변경 후 재시도" : "다시 시도";
  test(`실패한 작업의 ${action} 버튼을 키보드로 실행한다`, async ({ page }) => {
    await prepare(page);
    const id = await seedAndOpen(page, { agents: 1 });
    const bindingId = await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const path = "/src/features/missions/configuration.ts";
      const { newBinding }: typeof import("../../src/features/missions/configuration") = await import(path);
      const binding = { ...newBinding(), label: "대체 모델", model_id: "fixture", program: "/fixture/codex" };
      for (const capability of Object.values(binding.capabilities)) capability.supported = true;
      await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0", binding });
      const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
      const task = entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
      const run = entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
      client.seedMissionEntities(missionId, [
        { kind: "mission", value: { ...mission, phase: "implementing", policy: { ...mission.policy, allowed_binding_ids: [binding.id] } } },
        { kind: "task", value: { ...task, state: "failed", active_run_id: null } },
        { kind: "run", value: { ...run, state: "failed", ended_at: new Date().toISOString() } },
      ]);
      return binding.id;
    }, id);
    await page.getByTestId("toggle-board").press("Enter");
    await page.getByRole("button", { name: "재시도 및 복구 옵션 보기 · 작업 1" }).press("Enter");
    const name = "실행 관리 · 작업 1";
    const panel = page.getByRole("region", { name });
    await expectVisibleFocus(panel.getByRole("heading", { name }));
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectVisibleFocus(panel.getByRole("button", { name: "할 일 취소" }));
    await page.keyboard.press("Tab");
    if (changeModel) await page.keyboard.press("Tab");
    const trigger = panel.getByRole("button", { name: action, exact: true });
    await expectVisibleFocus(trigger);
    await page.keyboard.press("Space");
    if (changeModel) {
      const picker = panel.getByRole("group", { name: "새 모델 선택" });
      const model = picker.getByRole("button", { name: "대체 모델 · fixture" });
      await expect(model).toBeEnabled();
      await page.keyboard.press("Tab");
      await expectVisibleFocus(model);
      await page.keyboard.press("Escape");
      await expectVisibleFocus(trigger);
      await page.keyboard.press("Enter");
      await expect(model).toBeEnabled();
      await page.keyboard.press("Tab");
      await expectVisibleFocus(model);
      await page.keyboard.press("Enter");
    }
    await expect(trigger).toBeHidden();
    await expectVisibleFocus(panel.getByRole("heading", { name }));
    const tasks = () => page.evaluate(async missionId => {
      const { entities } = await window.__mockDaemon!.client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
      return entities.flatMap(e => e.kind === "task" ? [e.value] : []);
    }, id);
    expect(await tasks()).toMatchObject([{ state: "ready", binding_id: changeModel ? bindingId : null }]);
    if (changeModel) return;

    // 준비 상태에서는 재시도 없이 모델만 변경하거나 할 일을 취소할 수 있다.
    const cancel = panel.getByRole("button", { name: "할 일 취소", exact: true });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectVisibleFocus(cancel);
    await page.keyboard.press("Tab");
    await expectVisibleFocus(panel.getByRole("button", { name: "모델 변경", exact: true }));
    await page.keyboard.press("Enter");
    const choice = panel.getByRole("button", { name: "대체 모델 · fixture" });
    await expect(choice).toBeEnabled();
    await page.keyboard.press("Tab");
    await expectVisibleFocus(choice);
    await page.keyboard.press("Space");
    await expectVisibleFocus(panel.getByRole("heading", { name }));
    const reassigned = await tasks();
    expect(reassigned).toMatchObject([{ state: "ready", binding_id: bindingId }]);
    // 취소 확인창은 열릴 때 화면의 배정을 기억하므로 서버 변경이 보드에도 반영될 때까지 기다린다.
    await expect.poll(() => page.evaluate(async taskId => {
      const path = "/src/features/missions/store.ts";
      const { useMissionStore } = await import(path);
      return useMissionStore.getState().tasks[taskId]?.binding_id;
    }, reassigned[0].id)).toBe(bindingId);

    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectVisibleFocus(cancel);
    await page.keyboard.press("Space");
    const dialog = panel.getByRole("alertdialog", { name: "할 일 취소 · 작업 1" });
    await expectVisibleFocus(dialog.getByRole("button", { name: "취소" }));
    await page.keyboard.press("Shift+Tab");
    await expectVisibleFocus(dialog.getByRole("button", { name: "확인" }));
    await page.keyboard.press("Enter");
    await expect(panel.getByTestId("required-cancelled-notice")).toBeVisible();
    await expectVisibleFocus(panel.getByRole("heading", { name }));
    expect(await tasks()).toMatchObject([{ state: "cancelled", binding_id: bindingId }]);
  });
}

test.describe("작은 화면 보드", () => {
  test.use({ hasTouch: true });
  for (const [width, height] of [[375, 667], [667, 320]]) {
    test(`${width}×${height}에서 터치와 Tab으로 검색하고 필터를 해제한다`, async ({ page }) => {
      await prepare(page);
      await seedAndOpen(page, { agents: 2 });
      await page.setViewportSize({ width, height });
      await page.getByTestId("toggle-board").press("Enter");
      const board = page.locator(".orchestration-board");
      const summary = board.locator(":scope > .orchestration-summary");
      const search = summary.getByRole("searchbox");
      await expect(search).toBeVisible();
      expect(await board.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      for (const control of await summary.locator("button, input, select").all()) {
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await search.tap({ position: { x: 12, y: 40 } });
      await expect(search).toBeFocused();
      await page.keyboard.type("no-such-task");
      await page.keyboard.press("Tab");
      await expect(summary.getByRole("combobox")).toBeFocused();
      const reset = board.locator(":scope > p button");
      await page.keyboard.press("Tab");
      await expect(reset).toBeFocused();
      await expect(reset).toBeInViewport({ ratio: 1 });
      expect((await reset.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await reset.tap({ position: { x: 12, y: 40 } });
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("");
      await expect(board.locator("[data-board-task]")).toHaveCount(2);
    });
  }
});
