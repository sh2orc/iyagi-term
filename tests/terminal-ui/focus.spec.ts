import { beginComposition } from "../compose";
import { expect, test, type Page } from "@playwright/test";

/**
 * Keyboard focus must come back to the focused pane by itself. xterm receives keys only
 * through its own textarea, and a split, a tab switch or a dialog unmounts that textarea:
 * focus fell to <body>, so typing reached no terminal until the pane was clicked again.
 * A toolbar toggle (bell, broadcast, language) must not take the focus away either, and neither
 * must the strip buttons: panels keep the terminal's focus, popups hand it back when they close.
 * Opened from the keyboard, a control keeps its focus and gets it back when its panel closes —
 * xterm swallows Tab and Shift+Tab, so a keyboard user could not leave the terminal.
 *
 * The same must hold for Korean composed right after those actions, and Esc pressed while an
 * input method is composing must not close the dialog that owns the input. Composition is
 * created with CDP Input.imeSetComposition (the browser's real IME state), which only
 * Chromium exposes — WebKit receives DOM composition events.
 */

type Received = { session: string; data: string };
type ReceivedWindow = Window & { __received: Received[] };

/** Records what every session receives through session.input — what the terminals typed. */
async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as ReceivedWindow).__received = [];
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as ReceivedWindow).__received.push({
        session: params.session_id,
        data: new TextDecoder().decode(bytes),
      });
      return original(params);
    };
  });
}

const received = (page: Page): Promise<Received[]> =>
  page.evaluate(() => (window as unknown as ReceivedWindow).__received);

async function focusedPane(page: Page): Promise<{ leafId: string | null; sessionId: string | null }> {
  return page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    return { leafId: state.focusedLeafId, sessionId: state.panes[state.focusedLeafId ?? ""]?.sessionId ?? null };
  });
}

/** The focused pane's terminal owns the keyboard focus — nobody clicked the pane for it. */
async function expectPaneFocused(page: Page): Promise<{ leafId: string; sessionId: string }> {
  // A new pane gets its session when the daemon answers the launch — on a busy machine that is after the key press returns.
  await expect.poll(async () => (await focusedPane(page)).sessionId, { timeout: 5_000 }).toBeTruthy();
  const pane = await focusedPane(page);
  expect(pane.leafId, "a pane is focused").not.toBeNull();
  // The first textarea is the one keys go through (xterm adds a hidden one for screen readers).
  await expect.poll(async () => page.evaluate((leafId: string | null) => {
    const terminal = document.querySelector(`[data-leaf-id="${leafId}"] .xterm-helpers textarea.xterm-helper-textarea`);
    return terminal !== null && terminal === document.activeElement;
  }, pane.leafId), { timeout: 3_000, message: "the focused pane's terminal owns the keyboard focus" }).toBe(true);
  return { leafId: pane.leafId!, sessionId: pane.sessionId! };
}

/**
 * Waits for the focused pane to own the keyboard focus, then checks that exactly `text`
 * reached that pane's session (and nothing reached another session).
 */
async function expectTyped(
  page: Page,
  text: string,
  type: () => Promise<void> = () => page.keyboard.type(text, { delay: 20 }),
): Promise<void> {
  const { sessionId } = await expectPaneFocused(page);
  await page.evaluate(() => { (window as unknown as ReceivedWindow).__received = []; });
  await type();
  await expect.poll(async () => {
    const all = await received(page);
    return {
      text: all.filter((entry) => entry.session === sessionId).map((entry) => entry.data).join(""),
      elsewhere: all.filter((entry) => entry.session !== sessionId).length,
    };
  }, { timeout: 5_000 }).toEqual({ text, elsewhere: 0 });
}

async function shortcuts(page: Page): Promise<{
  split: string; splitDown: string; closePane: string; nextTab: string; prevTab: string; palette: string; search: string;
  paneLeft: string; paneRight: string; paneUp: string; paneDown: string;
}> {
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  return {
    split: darwin ? "Meta+d" : "Control+Shift+d",
    splitDown: darwin ? "Meta+Shift+d" : "Control+Shift+e",
    closePane: darwin ? "Meta+w" : "Control+Shift+w",
    nextTab: darwin ? "Meta+Shift+BracketRight" : "Control+PageDown",
    prevTab: darwin ? "Meta+Shift+BracketLeft" : "Control+PageUp",
    palette: darwin ? "Meta+Shift+p" : "Control+Shift+p",
    search: darwin ? "Meta+f" : "Control+Shift+f",
    paneLeft: darwin ? "Meta+ArrowLeft" : "Control+Shift+ArrowLeft",
    paneRight: darwin ? "Meta+ArrowRight" : "Control+Shift+ArrowRight",
    paneUp: darwin ? "Meta+ArrowUp" : "Control+Shift+ArrowUp",
    paneDown: darwin ? "Meta+ArrowDown" : "Control+Shift+ArrowDown",
  };
}

/** A second terminal tab with one pane, opened the way the tab bar's "+" does it. */
async function openSecondTab(page: Page): Promise<void> {
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/", { waitUntil: "load" });
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await recordInput(page);
});

for (const { keyCode, isComposing } of [
  { keyCode: 13, isComposing: true },
  { keyCode: 13, isComposing: false },
  { keyCode: 229, isComposing: false },
]) {
  test(`한글 조합 확정용 Enter는 명령을 제출하지 않고 다음 Enter만 전송한다 (keyCode=${keyCode}, isComposing=${isComposing})`, async ({ page, browserName }) => {
    await expectTyped(page, "한\r", async () => {
      const commit = await beginComposition(page, browserName, "한");
      await page.locator(".xterm-helper-textarea:focus").dispatchEvent("keydown", {
        key: "Enter", code: "Enter", keyCode, isComposing,
      });
      expect((await received(page)).map(entry => entry.data).join("")).not.toMatch(/[\r\n]/);
      await commit();
      await expect.poll(async () => (await received(page)).map(entry => entry.data).join("")).toContain("한");
      expect((await received(page)).map(entry => entry.data).join("")).toBe("한");
      await page.keyboard.press("Enter");
    });
  });
}

for (const key of ["Enter", "Shift+Enter"]) {
  test(`한글 조합 중 누른 ${key}의 기본 개행이 확정 본문에 섞이지 않는다`, async ({ page, browserName }) => {
    await expectTyped(page, "한\n\r", async () => {
      const commit = await beginComposition(page, browserName, "한");
      await page.keyboard.press(key);
      await commit();
      const text = async () => (await received(page)).map(entry => entry.data).join("");
      await expect.poll(text).toContain("한");
      expect(await text()).toBe("한");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.press("Enter");
    });
  });
}

test("터미널에서 물음표는 도움말을 열지 않고 셸에 한 번 입력된다", async ({ page }) => {
  await expectTyped(page, "?", () => page.keyboard.press("Shift+Slash"));
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("returning from automation respects a toolbar focus change before the next frame", async ({ page }) => {
  const open = page.locator(".automation-button");
  await open.click();
  const back = page.locator(".automation-return");
  await back.evaluate(async (button: HTMLButtonElement) => {
    button.click();
    // Move before the workbench's deferred refit, even on a fast machine.
    await Promise.resolve();
    document.querySelector<HTMLButtonElement>(".automation-button")!.focus();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(open).toBeFocused();
  await open.press("Enter");
  await back.click();
  await expectTyped(page, "back");
});

test("typing reaches the focused pane right after a split, by shortcut and by the top-bar button", async ({ page }) => {
  const keys = await shortcuts(page);
  await expectTyped(page, "before");

  await page.keyboard.press(keys.split);
  await expectTyped(page, "after split");

  // The button keeps its own focus: the pane it created must still take the keyboard.
  await page.locator(".shell-picker > button.primary").first().click();
  await expectTyped(page, "after button");
});

test("arrow shortcuts move the keyboard focus between split panes and never type into a terminal", async ({ page }) => {
  // Before this, panes could only be told apart with the mouse: Tab is terminal input, and no
  // modified arrow key did anything. Cmd+arrows (Ctrl+Shift+arrows elsewhere) now move the focus
  // to the neighbouring pane; at an edge, or from a focused divider, the pane still owns the keys.
  const keys = await shortcuts(page);
  // Panes as drawn: position decides which one is left/right/above/below.
  const panes = (): Promise<Array<{ leafId: string; focused: boolean; left: number; top: number }>> =>
    page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".terminal-pane")].map((pane) => ({
      leafId: pane.dataset.leafId!, focused: pane.classList.contains("focused"),
      left: pane.getBoundingClientRect().left, top: pane.getBoundingClientRect().top,
    })));
  const focusedLeaf = async (): Promise<string> => (await panes()).find((pane) => pane.focused)!.leafId;
  // Presses a shortcut and checks that it reached no terminal.
  const quiet = async (key: string): Promise<void> => {
    await page.evaluate(() => { (window as unknown as ReceivedWindow).__received = []; });
    await page.keyboard.press(key);
    await page.waitForTimeout(100);
    expect(await received(page), `${key} types nothing`).toEqual([]);
  };

  await page.keyboard.press(keys.split);
  const [first, second] = (await panes()).sort((a, b) => a.left - b.left);
  const left = first.leafId;
  const right = second.leafId;
  expect(second.focused, "the pane created by the split takes the focus").toBe(true);
  await expectTyped(page, "right pane");

  await quiet(keys.paneLeft);
  expect(await focusedLeaf()).toBe(left);
  await expectTyped(page, "left pane");
  // No pane above the left one: the focus stays.
  await quiet(keys.paneUp);
  expect(await focusedLeaf()).toBe(left);
  await expectTyped(page, "still left");
  await quiet(keys.paneRight);
  expect(await focusedLeaf()).toBe(right);
  await expectTyped(page, "right again");

  // Split the right pane: right-top and right-bottom, the new one focused.
  await page.keyboard.press(keys.splitDown);
  await expect(page.locator(".terminal-pane")).toHaveCount(3);
  const column = (await panes()).filter((pane) => pane.leafId !== left).sort((a, b) => a.top - b.top);
  const [top, bottom] = column.map((pane) => pane.leafId);
  expect(column[1].focused).toBe(true);
  await expectTyped(page, "bottom");
  await quiet(keys.paneUp);
  expect(await focusedLeaf()).toBe(top);
  await expectTyped(page, "top");
  await quiet(keys.paneLeft);
  expect(await focusedLeaf()).toBe(left);
  await expectTyped(page, "top to left");
  await quiet(keys.paneDown);
  expect(await focusedLeaf()).toBe(left);
  // Back to the right: the two right-hand panes are equally far, so the upper one is taken.
  await quiet(keys.paneRight);
  expect(await focusedLeaf()).toBe(top);
  await expectTyped(page, "back to top");
  await quiet(keys.paneDown);
  expect(await focusedLeaf()).toBe(bottom);
  await expectTyped(page, "bottom again");

  // A focused divider used to swallow modified arrows by moving itself; the shortcut wins now.
  const divider = page.locator('[role="separator"]').first();
  await divider.focus();
  const ratio = await divider.getAttribute("aria-valuenow");
  await quiet(keys.paneLeft);
  expect(await divider.getAttribute("aria-valuenow")).toBe(ratio);
  expect(await focusedLeaf()).toBe(left);
  await expectTyped(page, "after divider");
});

test("typing reaches the focused pane right after a tab switch, by shortcut and by clicking a tab", async ({ page }) => {
  const keys = await shortcuts(page);
  await openSecondTab(page);
  await expectTyped(page, "second tab");

  await page.keyboard.press(keys.prevTab);
  await expectTyped(page, "first tab");
  await page.keyboard.press(keys.nextTab);
  await expectTyped(page, "second again");

  await page.getByRole("tab").first().click();
  await expectTyped(page, "clicked tab");
});

for (const key of ["Space", "Enter"]) {
  test(`closing a background tab with ${key} keeps the current terminal selected`, async ({ page }) => {
    await openSecondTab(page);
    await expectPaneFocused(page);
    const tabs = page.getByRole("tab");
    const current = tabs.nth(1);
    const currentId = await current.getAttribute("data-tab-id");
    const close = tabs.first().getByRole("button");
    await close.focus();
    await page.keyboard.down(key);
    expect(await current.getAttribute("aria-selected")).toBe("true");
    await page.keyboard.up(key);

    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAttribute("data-kind", "close-panes");
    if (key === "Space") {
      await page.keyboard.press("Escape");
      await expect(tabs).toHaveCount(2);
    } else {
      await dialog.getByRole("button", { name: /^(창만 닫기|Close panes only)$/ }).press("Enter");
      await expect(tabs).toHaveCount(1);
    }
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("data-tab-id", currentId!);
    await expectTyped(page, "still in second tab");
  });
}

test("command palette keeps the selected command and search field visible in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 400 });
  const keys = await shortcuts(page);
  await page.keyboard.press(keys.palette);
  // The toolbar's host picker is a combobox too — look inside the palette dialog only.
  const palette = page.getByRole("dialog");
  const input = palette.getByRole("combobox");
  const list = palette.getByRole("listbox");
  await expect(input).toBeFocused();
  const originalTop = await input.evaluate(element => element.getBoundingClientRect().top);
  const options = list.getByRole("option").filter({ has: page.locator("button:enabled") });
  const count = await options.count();
  for (let i = 1; i < count; i++) await page.keyboard.press("ArrowDown");

  await expect(options.last()).toHaveAttribute("aria-selected", "true");
  await expect(options.last()).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect(await input.evaluate(element => element.getBoundingClientRect().top)).toBe(originalTop);
  await expect(input).toBeFocused();

  await input.fill("team");
  expect(await list.evaluate(element => element.scrollTop)).toBe(0);
  await expect(list.getByRole("option", { selected: true })).toBeInViewport({ ratio: 1 });
});

test("Esc closes a dialog without a close button and typing continues where it was", async ({ page }) => {
  const keys = await shortcuts(page);
  await page.keyboard.press(keys.palette);
  await page.keyboard.press("Escape");
  await expect(page.locator(".palette-input")).toHaveCount(0);
  await expectTyped(page, "after palette");

  await page.keyboard.press(keys.search);
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toHaveCount(0);
  await expectTyped(page, "after search");

  // Closing a pane moves the focus to the pane that stays; cancelling keeps it where it was.
  await page.keyboard.press(keys.split);
  await expectPaneFocused(page);
  await page.keyboard.press(keys.closePane);
  await expect(page.locator(".modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".modal")).toHaveCount(0);
  await expectTyped(page, "after cancel");
  await page.keyboard.press(keys.closePane);
  await page.locator(".modal button").last().click();
  await expect(page.locator(".modal")).toHaveCount(0);
  await expect(page.locator("[data-leaf-id]")).toHaveCount(1);
  await expectTyped(page, "after close");
});

test("the notification panel never strands the keyboard focus", async ({ page }) => {
  // A mouse click on the bell does not take the focus away from the terminal.
  const { sessionId } = await expectPaneFocused(page);
  await page.evaluate(async (sessionId: string) => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    useNotificationStore.getState().push({
      id: "focus:1", kind: "workload-finished", title: "finished", detail: null,
      at: new Date().toISOString(), sessionId, acknowledged: false,
    });
  }, sessionId);
  const bell = page.locator(".notif-bell");
  await bell.click();
  await expect(page.locator(".notif-panel")).toBeVisible();
  await expectPaneFocused(page);
  await bell.click();
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  await expectTyped(page, "after bell");

  // Choosing an item removes the button that was pressed: the focus goes back to the terminal.
  await bell.click();
  await page.locator(".notif-item > button").first().click();
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  await expectTyped(page, "after item");

  // Opened and closed from the keyboard, the bell keeps the focus so Tab can move on.
  await bell.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notif-panel")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  await expect(bell).toBeFocused();
});

test("동시 입력을 끌 때 Enter를 길게 눌러도 다른 창에 입력이 전송되지 않는다", async ({ page }) => {
  await page.keyboard.press((await shortcuts(page)).split);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const toggle = page.locator(".broadcast-toggle");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.down("Enter");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  // 키를 떼지 않고 다시 down을 보내 브라우저의 자동 반복을 재현한다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await toggle.getAttribute("aria-pressed")).toBe("false");
  await page.locator(".terminal-view").last().click();
  await expectTyped(page, "only here");
});

test("the broadcast and language toggles leave the keyboard focus in the terminal", async ({ page }) => {
  // A mouse click on a toolbar toggle must not leave the focus on the button.
  const broadcast = page.locator(".broadcast-toggle");
  await expectTyped(page, "before");
  await broadcast.click();
  await expect(broadcast).toHaveAttribute("aria-pressed", "true");
  await expectTyped(page, "after broadcast on");
  await broadcast.click();
  await expect(broadcast).toHaveAttribute("aria-pressed", "false");
  await expectTyped(page, "after broadcast off");

  const language = page.locator(".lang-toggle");
  const title = (await language.getAttribute("title"))!;
  await language.click();
  await expect(language).not.toHaveAttribute("title", title);
  await expectTyped(page, "after language");
  await language.click();
  await expect(language).toHaveAttribute("title", title);
  await expectTyped(page, "after language back");

  // Reached with the keyboard, the toggle keeps the focus so Tab can move on.
  await broadcast.focus();
  await page.keyboard.press("Space");
  await expect(broadcast).toHaveAttribute("aria-pressed", "true");
  await expect(broadcast).toBeFocused();
  await page.keyboard.press("Space");
  await expect(broadcast).toHaveAttribute("aria-pressed", "false");
});

test("터미널 관제에서 같은 이름의 분할 창을 구별하고 Tab 순서대로 이동해 키보드로 연다", async ({ page }) => {
  await page.keyboard.press((await shortcuts(page)).split);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(2);
  const opener = page.getByRole("button", { name: /^(터미널 관제|Terminal overview)$/ });
  const overview = page.locator(".terminal-overview");
  const actions = overview.getByRole("article").getByRole("button");
  for (const [index, key] of [[0, "Enter"], [1, "Space"]] as const) {
    await opener.press("Enter");
    await expect(overview.getByRole("searchbox")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(overview.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(actions.first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(actions.nth(1)).toBeFocused();
    if (index === 0) {
      await page.keyboard.press("Shift+Tab");
      await expect(actions.first()).toBeFocused();
    }
    await expect(actions).toHaveCount(2);
    await expect(actions.nth(index)).toHaveAccessibleName(/^(터미널로 이동|Go to terminal).*zsh/);
    await expect(actions.nth(1)).not.toHaveAccessibleName((await actions.first().getAttribute("aria-label"))!);
    await page.keyboard.press(key);
    await expect(overview).toBeHidden();
    const focused = await expectPaneFocused(page);
    await expect(page.locator(".terminal-pane").nth(index)).toHaveAttribute("data-leaf-id", focused.leafId);
  }
  expect(await received(page)).toEqual([]);
});

test("터미널 관제에서 키보드로 검색을 초기화하면 검색창에서 계속 입력하고 Escape로 돌아간다", async ({ page, browserName }) => {
  const opener = page.getByRole("button", { name: /^(터미널 관제|Terminal overview)$/ });
  await opener.press("Enter");
  const overview = page.locator(".terminal-overview");
  const search = overview.getByRole("searchbox");
  const reset = overview.getByRole("button", { name: /검색·필터 초기화|Clear search and filter/ });
  await expect(search).toBeFocused();
  await page.keyboard.type("no-match");
  const tab = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tab);
  await page.keyboard.press(tab);
  await expect(reset).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(reset).toBeDisabled();
  await expect(search).toHaveValue("");
  await page.keyboard.type("zsh");
  await expect(search).toHaveValue("zsh");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  expect(await received(page)).toEqual([]);
});

test("작업 대기 사이드바에서 Shift+Tab으로 닫기 버튼에 도달하고 접으면 호출 버튼으로 돌아온다", async ({ page }) => {
  const trigger = page.locator(".strip-managed");
  const drawer = page.locator(".queue-drawer");
  const close = drawer.getByRole("button", { name: /^(대기열 닫기|Close queue)$/ });
  await expect(trigger).toHaveAccessibleName(/^(작업 대기열 열기|Open workload queue)$/);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.press("Enter");
  await expect(drawer).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toHaveAccessibleName(/^(대기열 닫기|Close queue)$/);
  await expect(trigger).toBeFocused();
  for (let i = 0; i < 12 && !await close.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(close).toBeFocused();
  await close.dispatchEvent("keydown", { key: "Escape", repeat: true });
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0, { timeout: 1500 });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Space");
  await expect(drawer).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("셸 프로필 메뉴를 Enter로 길게 열어도 항목을 이동하고 Escape로 복귀할 수 있다", async ({ page }) => {
  const toggle = page.locator(".shell-picker-toggle");
  const items = page.locator(".shell-picker-menu .shell-picker-start");
  await toggle.focus();
  await page.keyboard.down("Enter");
  await expect(items.first()).toBeVisible();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
});

test("strip panels keep the terminal's focus; the quota popover and the shell menu hand it back when they close", async ({ page }) => {
  // Panels you keep working alongside: the terminal keeps the focus while they are open and after they close.
  const queue = page.locator(".strip-managed");
  const queueDrawer = page.locator(".queue-drawer");
  await expectTyped(page, "before");
  await queue.click();
  await expect(queueDrawer).toBeVisible();
  await expectTyped(page, "queue open");
  await queueDrawer.locator(".drawer-header button").click();
  await expect(queueDrawer).toHaveCount(0);
  await expectTyped(page, "queue closed");

  const graphs = page.locator(".strip-metrics");
  const graphDrawer = page.locator(".graph-drawer");
  await graphs.click();
  await expect(graphDrawer).toBeVisible();
  await expectTyped(page, "graphs open");
  await graphDrawer.locator(".drawer-header button").click();
  await expect(graphDrawer).toHaveCount(0);
  await expectTyped(page, "graphs closed");

  // Popups you pick from: opened with the mouse they take the focus (so Esc closes them)
  // and hand it back to the terminal when they close.
  const quota = page.locator(".strip-subscription-button");
  const popover = page.locator(".subscription-popover");
  const refresh = popover.locator("button").first();
  await quota.click();
  await expect(popover).toBeVisible();
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expectTyped(page, "quota closed");

  const shell = page.locator(".shell-picker-toggle");
  const menu = page.locator(".shell-picker-menu");
  await shell.click();
  await expect(menu).toBeVisible();
  await expect(menu.locator(".shell-picker-start").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expectTyped(page, "menu closed");

  // "Set default" replaces its own button: the focus moves to the menu, so Esc still closes it.
  await shell.click();
  await expect(menu).toBeVisible();
  await menu.locator(".shell-picker-setdefault").first().click();
  await expect(menu).toBeFocused();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expectTyped(page, "after set default");

  // Opened from the keyboard, the control keeps the focus and gets it back when its surface closes.
  await quota.focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();
  await expect(quota).toBeFocused();
  await expect(quota).toHaveAttribute("aria-controls", (await popover.getAttribute("id"))!);
  await page.keyboard.press("Tab");
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(quota).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Shift+Slash");
  await expect(page.locator('[data-kind="shortcut-help"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(quota).toBeFocused();

  await shell.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await expect(shell).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu.locator(".shell-picker-start").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(shell).toBeFocused();

  // A panel closed from inside (its ×) returns the focus to the control that opened it.
  for (const [control, drawer] of [[queue, queueDrawer], [graphs, graphDrawer]] as const) {
    await control.focus();
    await page.keyboard.press("Enter");
    await expect(drawer).toBeVisible();
    await expect(control).toBeFocused();
    await drawer.locator(".drawer-header button").focus();
    await page.keyboard.press("Enter");
    await expect(drawer).toHaveCount(0);
    await expect(control).toBeFocused();
  }
});

test("Esc during a Korean composition does not close the search dialog; it closes once the composition is done", async ({ page, browserName }) => {
  const keys = await shortcuts(page);
  await page.keyboard.press(keys.search);
  const commit = await beginComposition(page, browserName, "한글");
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toBeVisible();

  await commit();
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toHaveCount(0);
  await expectTyped(page, "after dialog");
});

test("Korean composed right after a split or a tab switch reaches the focused pane intact", async ({ page, browserName }) => {
  const keys = await shortcuts(page);
  const compose = (text: string) => async () => {
    const commit = await beginComposition(page, browserName, text);
    await commit();
  };

  await expectTyped(page, "한글", compose("한글"));
  await page.keyboard.press(keys.split);
  await expectTyped(page, "가나다", compose("가나다"));
  await openSecondTab(page);
  await expectTyped(page, "라마", compose("라마"));
  await page.keyboard.press(keys.prevTab);
  await expectTyped(page, "바사", compose("바사"));
});
