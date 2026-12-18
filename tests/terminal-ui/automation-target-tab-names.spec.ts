import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openTwoTabs(page: Page) {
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
  await page.evaluate(async firstIds => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    for (const tab of state.tabs) state.renameTab(tab.id, "작업");
    for (const pane of Object.values(state.panes)) {
      if (!firstIds.includes(pane.sessionId)) state.paneCwd(pane.leafId, "/work/backend");
    }
    await window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
  }, firstTab);
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
  return firstTab;
}

test("검색 결과가 한 탭만 남으면 Tab으로 검색 지우기에서 탭 선택 단추와 터미널까지 이동한다", async ({ page }) => {
  await openTwoTabs(page);
  await expect(page.getByRole("button", { name: /^이 탭 모두 · 작업/ })).toHaveCount(2);
  await page.getByRole("button", { name: "모두 해제", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "탭, 터미널 이름, AI 또는 경로 검색" });
  await search.pressSequentially("backend");
  await expect(page.locator(".automation-picker-group")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "검색 지우기", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  const matches = page.getByRole("button", { name: "이 탭의 검색 결과 선택 · 작업 #2", exact: true });
  await expect(matches).toBeFocused();
  await page.keyboard.press("Tab");
  const first = page.getByRole("checkbox", { name: "작업 · zsh #3", exact: true });
  await expect(first).toBeFocused();
  await expect(first).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(first).toBeChecked();
  await page.keyboard.press("Shift+Tab");
  await expect(matches).toBeFocused();
  const path = page.locator(".automation-picker-cwd").first();
  await expect(path).toBeHidden();
  await page.setViewportSize({ width: 310, height: 800 });
  await expect(path).toBeVisible();
  await expect(matches).toBeFocused();
});

test("이름이 같은 탭의 선택 단추를 구분하고 키보드로 고른 두 곳에만 AI 지시를 보낸다", async ({ page }) => {
  const firstTab = await openTwoTabs(page);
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
  await page.getByRole("button", { name: "만들기", exact: true }).press("Enter");
  const send = page.getByRole("button", { name: "지금 보내기 · 첫 탭 검토", exact: true });
  await expect(send).toBeEnabled();
  await send.press("Space");
  await expect(page.getByRole("status", { name: "첫 탭 검토 · 실행 중" })).toBeFocused();
  await expect.poll(() => page.evaluate(async () => {
    const { rules } = await window.__mockDaemon!.client.automationList();
    return rules[0].targets.map(target => [target.session_id, target.fires]).sort();
  })).toEqual(firstTab.map(id => [id, 1]));
});
