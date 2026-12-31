import { expect, test, type Page } from "@playwright/test";

async function focusedTerminal(page: Page) {
  return page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const pane = state.panes[state.focusedLeafId];
    return { tab: state.activeTabId, session: pane?.sessionId, workload: pane?.workloadId };
  });
}

test("reattach an unplaced terminal in a new tab using the keyboard", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const original = await focusedTerminal(page);
  expect(original.session).toBeTruthy();
  expect(original.workload).toBeTruthy();

  await page.getByRole("button", { name: /^(Layout|배치 편집)$/ }).click();
  await page.getByRole("button", { name: /^(Delete group|그룹 삭제)/ }).click();
  const item = page.locator("[data-layout-roster-session]").filter({
    has: page.getByRole("button", { name: /Open in new tab|새 탭에서 열기/ }),
  });
  await expect(item).toHaveAttribute("data-layout-roster-session", original.session);
  const open = item.getByRole("button");
  await page.setViewportSize({ width: 640, height: 400 });
  await page.getByRole("searchbox").focus();
  await page.keyboard.press("Tab");
  await expect(open).toBeFocused();
  await expect(open).toBeInViewport({ ratio: 1 });
  const meta = item.locator(".layout-roster-meta");
  await expect(meta).toBeInViewport({ ratio: 1 });
  expect(await meta.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Enter");

  await expect(live).toBeVisible();
  await expect(live.locator("textarea.xterm-helper-textarea")).toBeFocused();
  const reopened = await focusedTerminal(page);
  expect(reopened.tab).not.toBe(original.tab);
  expect(reopened.session).toBe(original.session);
  expect(reopened.workload).toBe(original.workload);
});

test("the built-in font stays drawable when the window crosses a layout breakpoint with no terminal on screen", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: /^(Layout|배치 편집)$/ }).click();
  await page.getByRole("button", { name: /^(Delete group|그룹 삭제)/ }).click();
  await expect(page.locator("[data-layout-roster-session]")).toBeVisible();

  await page.setViewportSize({ width: 640, height: 400 });
  // Chromium rebuilds the @font-face rules of a stylesheet whose media query just flipped and loads the font again
  // only after its next use. A terminal opened at that moment measured the fallback font and stayed on it
  // (77 columns instead of 88 here), so the font rules live in a stylesheet of their own (index.html).
  const missing = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { checkFontStack } = await load("/src/features/terminal/defaultFont.ts");
    return checkFontStack('"Nanum Gothic Coding"').missing;
  });
  expect(missing).toEqual([]);
});
