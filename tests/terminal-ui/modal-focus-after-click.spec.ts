import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * WebKit (the macOS app) does not focus a button or checkbox that is clicked: the focus stays on <body>.
 * A Tab pressed then never reached the dialog's own Tab trap, so it left the modal — to the status strip
 * behind it (Shift+Tab) or to <body> (Tab). From outside, Tab now continues inside the dialog the way
 * Chromium does after the same click: the control after the clicked one (Shift: before it), wrapping at
 * the ends, with a visible focus ring. A click on a non-control part of the dialog enters at the first
 * (Tab) or last (Shift+Tab) control. Escape had the same gap — the dialog stayed open, the quit
 * confirmation included — and now closes it by the same rule as inside the dialog.
 */

const DIALOGS = [
  { name: "close-panes (checkbox first)", open: `s.openModal({ kind: "close-panes", leafIds: Object.keys(s.panes) })`, box: ".close-panes-dialog input[type=checkbox]" },
  { name: "quit (checkbox in the middle)", open: `s.openModal({ kind: "quit", sessions: 1 })`, box: ".quit-remember input" },
  { name: "shell-select (checkbox last)", open: `s.openModal({ kind: "shell-select" })`, box: ".shell-select-save input" },
];
// Option+Tab is how WebKit reaches buttons from the keyboard; plain Tab is what a default Safari setup sends.
// Elsewhere Alt+Tab belongs to the window manager and moves no focus.
const KEYS = ["Tab", "Shift+Tab", ...(process.platform === "darwin" ? ["Alt+Tab", "Alt+Shift+Tab"] : [])];

const store = (page: Page, expr: string) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => { const s = m.useWorkbenchStore.getState(); return ${expr}; })`);

/** Where the focus is: its index among the dialog's tab stops (-1 when outside the dialog) and whether it shows a ring. */
const focusInDialog = (page: Page, box?: string) => page.evaluate((box) => {
  const dialog = document.querySelector(".modal")!;
  const stops = [...dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")]
    .filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled);
  const active = document.activeElement as HTMLElement;
  return {
    at: dialog.contains(active) ? stops.indexOf(active) : -1,
    where: dialog.contains(active) ? "inside" : `outside (${active.tagName.toLowerCase()}.${active.className})`,
    ring: active.matches(":focus-visible"),
    count: stops.length,
    box: box ? stops.indexOf(document.querySelector<HTMLElement>(box)!) : -1,
  };
}, box);

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await prepare(page);
});

for (const dialog of DIALOGS) {
  test(`after a click on the checkbox, Tab keys stay in the ${dialog.name} dialog`, async ({ page }) => {
    for (const key of KEYS) {
      await store(page, `s.closeModal()`);
      await expect(page.locator(".modal")).toHaveCount(0);
      await store(page, dialog.open);
      const box = page.locator(dialog.box).first();
      await expect(box).toBeVisible();
      await box.click();
      const { box: from, count } = await focusInDialog(page, dialog.box);
      expect(from, "the checkbox is a tab stop").toBeGreaterThanOrEqual(0);

      await page.keyboard.press(key);
      const back = key.includes("Shift");
      const state = await focusInDialog(page);
      expect(state.where, key).toBe("inside");
      expect(state.at, key).toBe((from + (back ? count - 1 : 1)) % count);
      expect(state.ring, key).toBe(true);
    }
  });
}

test("after a click on a non-control part of a dialog, Tab enters at the first control and Shift+Tab at the last", async ({ page }) => {
  for (const key of ["Tab", "Shift+Tab"]) {
    await store(page, `s.closeModal()`);
    await store(page, DIALOGS[0].open);
    // The lazy-loading status shares the modal frame but has no controls.
    const modal = page.getByRole("dialog");
    await expect(modal.locator(".close-panes-dialog")).toBeVisible();
    await expect(modal).toBeVisible();
    // The dialog's own padding, above its title.
    await modal.click({ position: { x: 6, y: 4 } });
    await page.keyboard.press(key);
    const state = await focusInDialog(page);
    expect(state.where, key).toBe("inside");
    expect(state.at, key).toBe(key === "Tab" ? 0 : state.count - 1);
    expect(state.ring, key).toBe(true);
  }
});

test("after a click on a checkbox or the dialog itself, Escape closes the dialog", async ({ page }) => {
  const cases = [
    { name: "close-panes checkbox", open: DIALOGS[0].open, click: DIALOGS[0].box },
    { name: "shell-select checkbox", open: DIALOGS[2].open, click: DIALOGS[2].box },
    { name: "close-panes padding", open: DIALOGS[0].open, click: ".modal" },
    // Inside, QuitDialog handles its own Escape (cancel unless a quit is under way); from outside it is the same cancel.
    { name: "quit checkbox", open: DIALOGS[1].open, click: DIALOGS[1].box },
  ];
  for (const item of cases) {
    await store(page, `s.closeModal()`);
    await expect(page.locator(".modal")).toHaveCount(0);
    await store(page, item.open);
    await expect(page.getByRole("dialog")).toBeVisible();
    const target = page.locator(item.click).first();
    await expect(target).toBeVisible();
    await (item.click === ".modal" ? target.click({ position: { x: 6, y: 4 } }) : target.click());
    await page.keyboard.press("Escape");
    await expect(page.locator(".modal"), item.name).toHaveCount(0);
  }
});
