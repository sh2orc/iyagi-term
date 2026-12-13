import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

test("read and copy a journal excerpt after its terminal has closed", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const excerpt = "  failed\t" + "x".repeat(170) + "/프로젝트/report.log  ";
  const searchKey = await page.evaluate(async (line) => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const { currentPlatform } = await load("/src/features/terminal/shortcuts.ts");
    const state = useWorkbenchStore.getState();
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedJournalLine("archived-session", 1, line);
    client.seedJournalLine(state.panes[state.focusedLeafId].sessionId, 1, "failed in open terminal");

    // Keep clipboard writes inside this browser context.
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { copied = text; },
      readText: async () => copied,
    } });
    return currentPlatform() === "darwin" ? "Meta+f" : "Control+Shift+f";
  }, excerpt);
  await page.keyboard.press(searchKey);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: /All history|모든 기록/ }).check();
  const query = dialog.getByRole("textbox");
  await query.fill("failed");
  await query.press("Enter");

  const archived = dialog.getByRole("listitem").filter({ hasText: "report.log" });
  const copy = archived.getByRole("button", { name: /Copy excerpt|발췌 복사/ });
  await expect(archived.getByRole("button")).toHaveCount(1);
  const line = archived.locator(".search-journal-line");
  expect(await line.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return el.clientWidth > 0 && range.getClientRects().length > 1 && el.scrollWidth <= el.clientWidth + 1;
  })).toBe(true);

  await copy.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(excerpt);
  await expect(copy).toBeFocused();
  await expect(query).toHaveValue("failed");
  const live = dialog.getByRole("listitem").filter({ hasText: "failed in open terminal" });
  await live.getByRole("button", { name: /failed in open terminal/ }).click();
  await expect(dialog).toHaveCount(0);
  const focused = page.locator(".terminal-pane.focused");
  await expect(focused).toHaveCount(1);
  // Only the live xterm helper owns input. A renderer transition may
  // temporarily retain an inert copy of the previous screen.
  await expect(focused.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
});
