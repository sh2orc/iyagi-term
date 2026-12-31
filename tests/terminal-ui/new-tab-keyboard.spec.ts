import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널과 AI 작업을 함께 탐색할 때 워크스페이스 영역과 열린 탭 목록을 구분한다", async ({ page }) => {
  await prepare(page);
  await expectSingleTerminalFocus(page);
  await page.evaluate(async () => {
    const { openMissionTabAndSync } = await import("/src/features/missions/store.ts");
    openMissionTabAndSync("navigation-test", "결제 검토");
  });
  const nav = page.getByRole("banner").getByRole("navigation");
  const list = nav.getByRole("tablist");
  const tabs = list.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(nav).toHaveAccessibleName("워크스페이스");
  await expect(list).toHaveAccessibleName("열린 탭");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAccessibleName(/결제 검토/);
  await page.evaluate(async () => (await import("/src/i18n/index.ts")).useI18nStore.getState().setLanguage("en"));
  await expect(nav).toHaveAccessibleName("Workspace");
  await expect(list).toHaveAccessibleName("Open tabs");
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expectSingleTerminalFocus(page);
});

test("강제 색상에서 방향키로 초점을 옮겨도 현재 워크스페이스 탭을 구별한다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "강제 색상 에뮬레이션은 Chromium에서 확인한다");
  await page.emulateMedia({ forcedColors: "active" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const add = page.getByTestId("new-tab-button");
  await add.click();
  await add.click();
  const tabs = page.getByRole("tablist").getByRole("tab");
  await expect(tabs).toHaveCount(3);
  const middle = tabs.nth(1);
  const last = tabs.last();
  await last.press("ArrowLeft");
  await expect(middle).toBeFocused();
  await expect(last).toHaveAttribute("aria-selected", "true");
  const selected = await last.screenshot();
  await page.keyboard.press("Enter");
  await expect(middle).toHaveAttribute("aria-selected", "true");
  await expect(last).toHaveAttribute("aria-selected", "false");
  await middle.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  expect((await last.screenshot()).equals(selected)).toBe(false);
});

test("화살표로 탐색하는 탭 이름과 Tab으로 이동하는 닫기 단추의 이름을 구분한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const tabs = page.getByRole("tablist").getByRole("tab");
  const tab = tabs.last();
  const title = await tab.locator(".tab-title").innerText();
  await tab.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAccessibleName(title, { timeout: 1500 });
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const close = tab.getByRole("button");
  await expect(close).toBeFocused();
  await expect(close).toHaveAccessibleName(`탭 닫기 · ${title}`);
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(page.getByTestId("new-tab-button")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused({ timeout: 1500 });
});

test("Shift+F10으로 탭 메뉴를 열고 키보드로 새 탭을 왼쪽으로 옮긴다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expectSingleTerminalFocus(page);
  await page.getByTestId("new-tab-button").focus();
  await page.keyboard.press("Enter");
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const selected = tabs.nth(1);
  const id = await selected.getAttribute("data-tab-id");
  for (let i = 0; i < 30 && !await selected.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(selected).toBeFocused();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "탭 메뉴" });
  await expect(menu.getByRole("menuitem", { name: "이름 바꾸기" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "왼쪽으로 이동" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(tabs.first()).toHaveAttribute("data-tab-id", id!);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
});

test("비활성 빈 탭을 키보드로 닫으면 활성 탭에서 탐색을 이어간다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tab");
  const add = page.getByTestId("new-tab-button");
  await add.click();
  await add.click();
  await expect(tabs).toHaveCount(3);
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const activeId = await tabs.last().getAttribute("data-tab-id");
  await tabs.last().focus();
  await page.keyboard.press("ArrowLeft");
  const close = tabs.nth(1).locator(".tab-close");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).toHaveAttribute("data-tab-id", activeId!);
  await expect(tabs.last()).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
});

test("비활성 탭의 닫기에서 Shift+Tab으로 같은 탭에 돌아와 선택한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const tabs = page.getByRole("tablist").getByRole("tab");
  const first = tabs.first();
  await tabs.last().focus();
  await page.keyboard.press("ArrowLeft");
  await expect(first).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first.getByRole("button")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(first).toBeFocused();
  // macOS WebKit에서 단추까지 도는 Option+Tab으로 오가도 같은 탭으로 돌아온다 — 예전에는 탭 막대 밖(본문으로 건너뛰기)으로 나갔다.
  await page.keyboard.press("Alt+Tab");
  await expect(first.getByRole("button")).toBeFocused();
  await page.keyboard.press("Alt+Shift+Tab");
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Space");
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toHaveAttribute("id", (await first.getAttribute("aria-controls"))!);
  await expectSingleTerminalFocus(page);
});

// WebKit 초기화 중 입력란이 잠시 겹칠 수 있어 개수와 초점을 함께 확인한다.
async function expectSingleTerminalFocus(page: Page) {
  await expect.poll(() => page.locator(".xterm-helper-textarea").evaluateAll(fields =>
    fields.map(field => field === document.activeElement))).toEqual([true]);
}

test("탭 막대에서 Tab과 Shift+Tab으로 활성 탭, 닫기, 새 탭 단추를 오간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expectSingleTerminalFocus(page);
  const tab = page.getByRole("tab", { selected: true });
  const close = tab.getByRole("button");
  const add = page.getByTestId("new-tab-button");
  await tab.focus();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(add).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(tab).toBeFocused();
});

/**
 * Cmd+T(Windows/Linux Ctrl+Shift+T)로 연 빈 탭은 "새 터미널" 단추가 초점을 받는다 — Enter 한 번이면 그 탭에서
 * 셸이 열리고, 치는 글은 새 셸로 간다. 예전에는 초점이 body에 남아 Enter가 아무 일도 하지 않았고 마우스로 단추를
 * 눌러야 했다. 탭 막대 +로 열어도 같다.
 */

type TypedWindow = Window & { __typed: Array<[string, string]> };

function sessions(page: Page): Promise<string[]> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((pane) => pane.sessionId).filter(Boolean))`);
}

test("Cmd+T 뒤 Enter로 새 탭에 셸이 열리고 치는 글이 그 셸로 간다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as TypedWindow).__typed = [];
    client.sessionInput = async (params) => {
      (window as unknown as TypedWindow).__typed.push([params.session_id, atob(params.data_b64)]);
      return original(params);
    };
  });
  const [first] = await sessions(page);
  const newTerminal = page.locator(".empty-project .empty-actions .primary");

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
  await expect(newTerminal).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect.poll(async () => (await sessions(page)).length).toBe(2);
  const second = (await sessions(page)).find((id) => id !== first)!;
  // 새 pane의 입력 칸이 초점을 받은 뒤 친다(한 프레임 뒤에 옮겨 간다).
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("ls");
  await expect.poll(() => page.evaluate(() => (window as unknown as TypedWindow).__typed)).toEqual([[second, "l"], [second, "s"]]);

  // 탭 막대 +로 연 빈 탭도 같다.
  await page.getByTestId("new-tab-button").click();
  await expect(newTerminal).toBeFocused();
});

test("새 터미널의 필수 자원을 비우면 해당 입력에 초점과 오류 설명이 연결된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const picker = page.locator(".shell-picker");
  await picker.locator(".host-select").selectOption("__auto_custom_resources__");
  const cpu = picker.getByRole("textbox", { name: "CPU 슬롯" });
  const memory = picker.getByRole("textbox", { name: "메모리 (GiB)" });
  const disk = picker.getByRole("textbox", { name: /저널 디스크/ });
  const start = picker.locator(":scope > button.primary").first();
  const before = await sessions(page);
  await cpu.fill("");
  await memory.fill("");
  for (const field of [cpu, memory]) {
    await start.press("Enter");
    await expect(field).toBeFocused();
    const notice = picker.getByRole("status");
    await expect(notice).toContainText("CPU");
    await expect(field).toHaveAccessibleDescription(await notice.innerText());
    await expect(field).toHaveAttribute("aria-invalid", "true");
    expect(await field.evaluate(el => el.matches(":required"))).toBe(true);
    await page.keyboard.type("2");
    await expect(field).toBeFocused();
    await expect(field).toHaveAccessibleDescription("");
    await expect(field).not.toHaveAttribute("aria-invalid", "true");
    await expect(notice).toHaveCount(0);
  }
  expect(await disk.evaluate(el => el.matches(":optional"))).toBe(true);
  expect(await sessions(page)).toEqual(before);
});
