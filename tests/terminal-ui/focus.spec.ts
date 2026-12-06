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
 * Chromium exposes — those checks are skipped on WebKit.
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
  const pane = await focusedPane(page);
  expect(pane.leafId, "a pane is focused").not.toBeNull();
  expect(pane.sessionId).toBeTruthy();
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

async function shortcuts(page: Page): Promise<{ split: string; closePane: string; nextTab: string; prevTab: string; palette: string; search: string }> {
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  return {
    split: darwin ? "Meta+d" : "Control+Shift+d",
    closePane: darwin ? "Meta+w" : "Control+Shift+w",
    nextTab: darwin ? "Meta+Shift+BracketRight" : "Control+PageDown",
    prevTab: darwin ? "Meta+Shift+BracketLeft" : "Control+PageUp",
    palette: darwin ? "Meta+Shift+p" : "Control+Shift+p",
    search: darwin ? "Meta+f" : "Control+Shift+f",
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

test("typing reaches the focused pane right after a split, by shortcut and by the top-bar button", async ({ page }) => {
  const keys = await shortcuts(page);
  await expectTyped(page, "before");

  await page.keyboard.press(keys.split);
  await expectTyped(page, "after split");

  // The button keeps its own focus: the pane it created must still take the keyboard.
  await page.locator(".shell-picker > button.primary").first().click();
  await expectTyped(page, "after button");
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
  await page.keyboard.press("Tab");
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
  test.skip(browserName !== "chromium", "Input.imeSetComposition exists only in Chromium");
  const keys = await shortcuts(page);
  await page.keyboard.press(keys.search);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "한글", selectionStart: 2, selectionEnd: 2 });
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toBeVisible();

  await cdp.send("Input.insertText", { text: "한글" });
  await page.keyboard.press("Escape");
  await expect(page.locator(".search-dialog")).toHaveCount(0);
  await expectTyped(page, "after dialog");
});

test("Korean composed right after a split or a tab switch reaches the focused pane intact", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Input.imeSetComposition exists only in Chromium");
  const keys = await shortcuts(page);
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) => async () => {
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await cdp.send("Input.insertText", { text });
  };

  await expectTyped(page, "한글", compose("한글"));
  await page.keyboard.press(keys.split);
  await expectTyped(page, "가나다", compose("가나다"));
  await openSecondTab(page);
  await expectTyped(page, "라마", compose("라마"));
  await page.keyboard.press(keys.prevTab);
  await expectTyped(page, "바사", compose("바사"));
});
