import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 탭 단축키: Cmd+T(Windows/Linux Ctrl+Shift+T)로 새 탭, macOS Cmd+1…9로 그 번째 탭(9는 마지막). 예전에는
 * 새 탭이 + 버튼과 메뉴에만 있었고 탭을 번호로 고를 방법이 없었다. 숫자·T는 터미널에 입력되지 않는다.
 */

type ReceivedWindow = Window & { __received: string[] };

/** 세션들이 session.input으로 받은 글자. */
async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as ReceivedWindow).__received = [];
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as ReceivedWindow).__received.push(new TextDecoder().decode(bytes));
      return original(params);
    };
  });
}

const typed = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as ReceivedWindow).__received.join(""));

/** 터미널의 입력 요소. */
const terminalInput = (scope: Locator): Locator => scope.getByRole("textbox", { name: "터미널 입력", exact: true });

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return Object.values(s.panes).find((pane) => pane.sessionId)?.sessionId ?? null;
  })`);
}

test("Cmd+T로 새 탭을 열고 Cmd+1…9로 그 번째·마지막 탭으로 간다 — 숫자와 T는 터미널에 가지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await expect.poll(() => firstSession(page)).not.toBeNull();
  await recordInput(page);
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  const terminal = page.locator(".terminal-view:visible").first();
  await terminal.click();

  const newTab = darwin ? "Meta+t" : "Control+Shift+t";
  await page.keyboard.press(newTab);
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press(newTab);
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  expect(await typed(page)).toBe("");
  if (!darwin) return; // 탭 번호는 macOS에만 있다 — 다른 OS의 숫자 조합은 셸 입력이다.

  const selected = (index: number) => expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Meta+1");
  await selected(0);
  // 첫 탭의 터미널이 키보드를 가진 채로(xterm 안에서) 누른다.
  await terminal.click();
  await page.keyboard.press("Meta+9");
  await selected(2);
  await page.keyboard.press("Meta+2");
  await selected(1);
  // 없는 번째는 아무 일도 없다.
  await page.keyboard.press("Meta+5");
  await selected(1);
  await page.keyboard.press("Meta+1");
  await selected(0);
  await terminal.click();
  await page.keyboard.press("Meta+3");
  await selected(2);
  await page.keyboard.press("Meta+1");
  await selected(0);

  // 탭을 오가도 첫 탭 터미널에는 사용자가 친 것만 간다.
  await terminal.click();
  await page.keyboard.type("ok");
  await expect.poll(() => typed(page)).toBe("ok");
});

test("화살표로 다른 탭을 탐색하다 현재 탭 번호를 다시 누르면 활성 셸로 입력이 돌아간다", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh)" });
  });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tablist").getByRole("tab");
  await page.keyboard.press("Meta+1");
  const input = terminalInput(page.locator(".terminal-view:visible"));
  await expect(input).toBeFocused();
  await recordInput(page);
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Meta+5");
  await expect(tabs.last()).toBeFocused();
  await page.keyboard.press("Meta+1");
  await expect(input).toBeFocused({ timeout: 1500 });
  await page.keyboard.type("ok");
  await expect.poll(() => typed(page)).toBe("ok");
});

test("탭 이름 편집은 Enter로만 저장하고 Escape는 취소하며 닫기 접근 이름도 갱신한다", async ({ page }) => {
  await prepare(page);
  const tab = page.getByRole("tab").first();
  const original = (await tab.locator(".tab-title").textContent())!;

  await tab.dblclick();
  const editor = page.locator(".tab-title-input");
  await expect(editor).toBeFocused();
  await editor.fill("취소할 이름");
  await editor.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(tab.locator(".tab-title")).toHaveText(original);
  await expect(tab.locator(".tab-close")).toHaveAttribute("aria-label", `탭 닫기 · ${original}`);

  await tab.dblclick();
  await expect(editor).toBeFocused();
  await editor.fill("새 이름");
  await editor.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(tab.locator(".tab-title")).toHaveText("새 이름");
  await expect(tab.locator(".tab-close")).toHaveAttribute("aria-label", "탭 닫기 · 새 이름");
});

for (const key of ["Escape", "Enter"]) {
  test(`비활성 탭에서 F2 편집을 ${key}로 끝내면 그 탭에서 탐색을 이어간다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.getByTestId("new-tab-button").click();
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
    const tabs = page.getByRole("tablist").getByRole("tab");
    const first = tabs.first();
    const title = await first.locator(".tab-title").innerText();
    await tabs.last().focus();
    await page.keyboard.press("ArrowLeft");
    await expect(first).toBeFocused();
    await page.keyboard.press("F2");
    await expect(first.getByRole("textbox")).toBeFocused();
    await page.keyboard.insertText("검토용");
    await page.keyboard.down(key);
    await expect(first).toBeFocused({ timeout: 1500 });
    // 편집을 확정한 Enter를 계속 눌러도 돌아온 탭을 선택하지 않는다.
    if (key === "Enter") await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(first).toHaveAttribute("aria-selected", "false");
    const expected = key === "Enter" ? "검토용" : title;
    await expect(first.locator(".tab-title")).toHaveText(expected);
    // 실행 중인 탭은 제목과 함께 실시간 자원 사용량도 읽는다.
    await expect(first).toHaveAccessibleName(new RegExp(`^${expected}(?:\\s|$)`));
    await expect(first.getByRole("button")).toHaveAccessibleName(`탭 닫기 · ${expected}`);
    await expect(first).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("ArrowRight");
    await expect(tabs.last()).toBeFocused();
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  });
}

test("탭을 탐색하고 전환해도 패널 이름에 닫기 버튼이 섞이지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const tabs = page.getByRole("tablist").getByRole("tab");
  const panel = page.getByRole("tabpanel");
  const checkPanel = async (index: number) => {
    const selected = tabs.nth(index);
    const title = await selected.locator(".tab-title").innerText();
    await expect(selected).toHaveAttribute("aria-selected", "true");
    await expect(selected).toHaveAttribute("tabindex", "0");
    await expect(panel).toHaveAttribute("id", (await selected.getAttribute("aria-controls"))!);
    await expect(panel).toHaveAttribute("aria-labelledby", (await selected.getAttribute("id"))!);
    await expect(selected.getByRole("button")).toHaveAccessibleName(`탭 닫기 · ${title}`);
    await expect(panel).toHaveAccessibleName(title, { timeout: 1500 });
  };
  await tabs.last().focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("tabindex", "-1");
  await checkPanel(1);
  await page.keyboard.press("Enter");
  await checkPanel(0);
  await expect(terminalInput(panel)).toBeFocused();
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.last()).toBeFocused();
  await page.keyboard.press("Space");
  await checkPanel(1);
});

test("F2 편집 중 입력을 비워도 탭과 패널은 저장된 이름을 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  const tab = page.getByRole("tab", { selected: true });
  const panel = page.getByRole("tabpanel");
  const original = await tab.locator(".tab-title").innerText();
  await tab.focus();
  await page.keyboard.press("F2");
  const editor = tab.getByRole("textbox", { name: "탭 이름 바꾸기" });
  await expect(editor).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(editor).toHaveValue("");
  await expect.soft(tab).toHaveAccessibleName(original, { timeout: 500 });
  await expect.soft(panel).toHaveAccessibleName(original, { timeout: 500 });
  await page.keyboard.insertText("작업탭");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Space");
  await expect(editor).toHaveValue("작업 탭");
  await expect.soft(panel).toHaveAccessibleName(original, { timeout: 500 });
  await page.keyboard.press("Enter");
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAccessibleName("작업 탭");
  await expect(panel).toHaveAccessibleName("작업 탭");
});

test("이름이 같은 탭을 키보드로 구별하고 연결된 패널과 닫기 버튼도 같은 이름으로 찾는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tablist").getByRole("tab");
  const panel = page.getByRole("tabpanel");
  for (let i = 0; i < 2; i++) {
    await page.getByTestId("new-tab-button").click();
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
    await tabs.last().focus();
    await page.keyboard.press("F2");
    await page.keyboard.insertText("검토");
    await page.keyboard.press("Enter");
    await expect(tabs.last()).toBeFocused();
  }
  const first = tabs.nth(1);
  const second = tabs.nth(2);
  await page.keyboard.press("ArrowLeft");
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute("aria-selected", "false");
  await expect(panel).toHaveAttribute("id", (await second.getAttribute("aria-controls"))!);
  await expect(panel).toHaveAccessibleName("검토 #2", { timeout: 1000 });
  for (const [index, tab] of [first, second].entries()) {
    const name = `검토 #${index + 1}`;
    await expect(tab).toHaveAccessibleName(name);
    await expect(tab.getByRole("button")).toHaveAccessibleName(`탭 닫기 · ${name}`);
  }
  await page.keyboard.press("Enter");
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(panel).toHaveAttribute("aria-labelledby", (await first.getAttribute("id"))!);
  await expect(panel).toHaveAccessibleName("검토 #1");
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  await first.focus();
  await page.keyboard.press("F2");
  await expect(first.getByRole("textbox")).toHaveValue("검토");
  await page.keyboard.insertText("완료");
  await page.keyboard.press("Enter");
  await expect(second).toHaveAccessibleName("검토");
  await expect(panel).toHaveAccessibleName("완료");
});

for (const key of ["Enter", "Space"]) {
  test(`탭 전환에 쓴 ${key}를 누르고 있어도 셸에 반복 입력하지 않는다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await recordInput(page);
    await page.getByTestId("new-tab-button").click();
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
    const tabs = page.getByRole("tablist").getByRole("tab");
    await tabs.last().focus();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.first()).toBeFocused();
    await page.keyboard.down(key);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expect(terminalInput(page.locator(".terminal-view:visible"))).toBeFocused();
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await page.keyboard.press("x");
    // 셸에서 새로 누른 키의 반복은 그대로 전달한다.
    await page.keyboard.down(key);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect.poll(() => typed(page)).toBe(key === "Enter" ? "x\r\r" : "x  ");
  });
}

test("돌아온 탭의 크기 변경 덮개가 화면을 복제해 둔 동안에도 터미널 입력은 하나로 잡히고 초점을 받는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  // 덮개는 크기 변경이 적용될 때까지 떠 있다 — 응답을 붙잡아 그 구간에서 검사한다.
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as { sessionResize: (params: unknown) => Promise<unknown> };
    const original = client.sessionResize.bind(client);
    const held = new Promise<void>(release => { (window as unknown as { __releaseResize: () => void }).__releaseResize = release; });
    client.sessionResize = async (params) => { await held; return original(params); };
  });
  await page.setViewportSize({ width: 900, height: 600 });
  const tabs = page.getByRole("tablist").getByRole("tab");
  await tabs.last().focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  const view = page.locator(".terminal-view:visible");
  const cover = view.locator(".terminal-zoom-preview");
  await expect(cover).toHaveCount(1);
  await expect(view.locator(".xterm-helper-textarea")).toHaveCount(1);
  await expect(terminalInput(view)).toBeFocused();
  await page.evaluate(() => (window as unknown as { __releaseResize: () => void }).__releaseResize());
  await expect(cover).toHaveCount(0);
});
