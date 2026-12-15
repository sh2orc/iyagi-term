import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("Shift+F10으로 탭 메뉴를 열고 키보드로 새 탭을 왼쪽으로 옮긴다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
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

test("탭 막대에서 Tab과 Shift+Tab으로 활성 탭, 닫기, 새 탭 단추를 오간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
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
