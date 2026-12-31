import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 보고 있지 않은 탭이 확인창 없이 닫힐 때의 초점. 탭 전환도 대화상자도 없어, 예전에는 닫는 탭 안에 있던 초점이 탭과
 * 함께 사라졌다 — 키보드로 닫으면 화살표가 듣지 않았고, 마우스로 닫으면 치는 글이 어느 터미널에도 가지 않았다.
 * 빈 탭·AI 작업 탭을 키보드로 닫는 경우는 new-tab-keyboard.spec.ts가 본다.
 */

type ReceivedWindow = Window & { __received: string[] };

const tabsOf = (page: Page): Locator => page.getByRole("tablist").getByRole("tab");

/** 터미널의 입력 요소. */
const terminalInput = (page: Page): Locator => page.getByRole("textbox", { name: "터미널 입력", exact: true });

const shells = (page: Page): Promise<number> => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
  Object.values(m.useWorkbenchStore.getState().panes).filter((pane) => pane.sessionId).length)`);

/** 보고 있는 창의 세션. */
const watchedSession = (page: Page): Promise<string> => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
  const state = m.useWorkbenchStore.getState();
  return state.panes[state.focusedLeafId].sessionId;
})`);

/** 셸이 도는 탭 셋을 열고(마지막 탭을 보고 있다) 세션이 받는 글자를 "세션:글자"로 적어 둔다. */
async function openShellTabs(page: Page): Promise<void> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  for (let opened = 1; opened < 3; opened++) {
    await page.getByTestId("new-tab-button").click();
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => shells(page)).toBe(opened + 1);
  }
  await expect(tabsOf(page)).toHaveCount(3);
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as ReceivedWindow).__received = [];
    client.sessionInput = async (params) => {
      (window as unknown as ReceivedWindow).__received.push(`${params.session_id}:${atob(params.data_b64)}`);
      return original(params);
    };
  });
}

const received = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as ReceivedWindow).__received);

/** 가운데 탭의 셸을 0이 아닌 코드로 끝낸다 — 끝난 창은 탭에 남고, 그 탭은 확인 없이 닫힌다. */
async function endMiddleShell(page: Page): Promise<number> {
  // 보고 있지 않은 탭의 창은 화면에 없어서 상태를 저장소에서 읽는다.
  const phase = (kill: boolean): Promise<string> => page.evaluate(async (kill) => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const { listLeaves } = await load("/src/features/terminal/splitTree.ts");
    const state = useWorkbenchStore.getState();
    const pane = state.panes[listLeaves(state.tabs[1].root)[0].id];
    if (kill) (window.__mockDaemon!.client as unknown as { killSession: (id: string, code: number) => void }).killSession(pane.sessionId, 1);
    return pane.phase;
  }, kill);
  await phase(true);
  await expect.poll(() => phase(false)).toBe("exited");
  return 1;
}

/** 설정의 '닫을 때 종료' — 셸이 도는 탭도 확인 없이 닫힌다. */
async function terminateOnClose(page: Page): Promise<number> {
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.setState({ terminateOnClose: true }))`);
  return 1;
}

async function addEmptyTab(page: Page): Promise<number> {
  await page.getByTestId("new-tab-button").click();
  await expect(tabsOf(page)).toHaveCount(4);
  return 3;
}

async function addMissionTab(page: Page): Promise<number> {
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => { m.useWorkbenchStore.getState().openMissionTab("m-focus", "작업"); })`);
  await expect(tabsOf(page)).toHaveCount(4);
  return 3;
}

for (const [name, arrange] of [["셸이 끝난 탭", endMiddleShell], ["'닫을 때 종료'를 켠 탭", terminateOnClose]] as const) {
  test(`보고 있지 않은 ${name}을 키보드로 닫으면 선택된 탭에서 탐색을 이어간다`, async ({ page, browserName }) => {
    await openShellTabs(page);
    const closing = await arrange(page);
    const tabs = tabsOf(page);
    const watched = await tabs.nth(2).getAttribute("data-tab-id");
    await tabs.nth(2).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.nth(closing)).toBeFocused();
    // macOS WebKit은 Option+Tab이라야 단추에 선다.
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await expect(tabs.nth(closing).locator(".tab-close")).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(tabs).toHaveCount(2);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(tabs.nth(1)).toHaveAttribute("data-tab-id", watched!);
    await expect(tabs.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.nth(0)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  });
}

for (const [name, arrange] of [
  ["셸이 끝난 탭", endMiddleShell], ["'닫을 때 종료'를 켠 탭", terminateOnClose], ["빈 탭", addEmptyTab], ["AI 작업 탭", addMissionTab],
] as const) {
  test(`보고 있지 않은 ${name}을 마우스로 닫으면 치는 글이 보고 있는 터미널로 간다`, async ({ page }) => {
    await openShellTabs(page);
    const closing = await arrange(page);
    const tabs = tabsOf(page);
    // 새로 연 빈 탭·작업 탭은 열리면서 선택된다 — 세 번째 셸 탭으로 돌아와 그 터미널에서 일하던 상태로 둔다.
    await tabs.nth(2).click();
    await page.locator(".terminal-view:visible").first().click();
    await expect(terminalInput(page)).toBeFocused();
    const count = await tabs.count();

    await tabs.nth(closing).locator(".tab-close").click();
    await expect(tabs).toHaveCount(count - 1);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(terminalInput(page)).toBeFocused();
    await page.keyboard.type("z");
    await expect.poll(() => received(page)).toEqual([`${await watchedSession(page)}:z`]);
  });
}

test("다른 곳에 둔 초점은 보고 있지 않은 탭을 가운데 버튼으로 닫아도 옮기지 않는다", async ({ page }) => {
  await openShellTabs(page);
  const closing = await addEmptyTab(page);
  const tabs = tabsOf(page);
  await tabs.nth(2).click();
  await expect(terminalInput(page)).toBeFocused();
  const palette = page.getByTestId("command-palette-button");
  await palette.focus();

  // 가운데 버튼은 초점을 옮기지 않는다 — 닫는 탭 안에도, 사라진 자리에도 초점이 없으니 그대로 둔다.
  await tabs.nth(closing).click({ button: "middle" });
  await expect(tabs).toHaveCount(3);
  await expect(palette).toBeFocused();
});
