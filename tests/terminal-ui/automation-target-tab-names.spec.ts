import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("이름이 같은 탭의 선택 단추를 구분하고 키보드로 고른 두 곳에만 AI 지시를 보낸다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const split = async () => {
    await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(page.locator('.pane-body[data-phase="live"]:visible')).toHaveCount(2);
  };
  await split();
  const firstTab = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    return Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId).sort();
  });
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await split();
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    for (const tab of state.tabs) state.renameTab(tab.id, "작업");
    await window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
  });
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  const tabs = page.getByRole("button", { name: /^이 탭 모두 · 작업/ });
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveAccessibleName("이 탭 모두 · 작업 #1");
  await expect(tabs.last()).toHaveAccessibleName("이 탭 모두 · 작업 #2");

  await page.getByRole("button", { name: "모두 해제", exact: true }).press("Enter");
  const first = page.getByRole("checkbox", { name: "작업 · zsh #1", exact: true });
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "작업 · zsh #2", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /^작업 · zsh #[34]$/, checked: false })).toHaveCount(2);

  await page.locator("#automation-goal").fill("작업 결과 검토");
  await page.locator(".automation-advanced summary").press("Enter");
  await page.locator("#automation-name").fill("첫 탭 검토");
  await page.locator('.automation-form button[type="submit"]').press("Enter");
  const send = page.getByRole("button", { name: "지금 보내기 · 첫 탭 검토", exact: true });
  await expect(send).toBeEnabled();
  await send.press("Space");
  await expect.poll(() => page.evaluate(async () => {
    const { rules } = await window.__mockDaemon!.client.automationList();
    return rules[0].targets.map(target => [target.session_id, target.fires]).sort();
  })).toEqual(firstTab.map(id => [id, 1]));
});
