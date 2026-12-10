import { expect, test, type Locator, type Page } from "@playwright/test";

import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

const SEPARATOR = /Previous output · continued in a new shell|이전 출력 · 새 셸에서 이어서/;

async function scrollToFirstLine(page: Page, pane: Locator) {
  const rows = pane.locator(".xterm-rows");
  await pane.locator(".xterm-screen").hover();
  // xterm normalizes wheel deltas on macOS. Wait for each batch to paint.
  await expect(async () => {
    if (!(await rows.textContent())?.includes("history line 0")) {
      for (let i = 0; i < 8; i++) await page.mouse.wheel(0, -600);
    }
    await expect(rows).toContainText("history line 0", { timeout: 350 });
  }).toPass({ timeout: 12_000, intervals: [50] });
}

test("finished terminal keeps history visible and scrollable, and connecting it continues below that history", async ({ page }) => {
  // This test reads xterm's DOM rows. Select that renderer before the registry is created.
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { gpuRenderer: false }, version: 0 }));
  });
  await page.goto("/", { waitUntil: "load" });
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await expect(pane).toBeVisible();
  const id = await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const id = state.panes[state.focusedLeafId].sessionId;
    client.emitProgramOutput(id, new TextEncoder().encode(Array.from({ length: 80 }, (_, i) => `history line ${i}\r\n`).join("")));
    return id;
  });

  await expect(pane.locator(".xterm-rows")).toContainText("history line 79");
  // A nonzero exit leaves the pane open for inspection.
  await page.evaluate(id => (window.__mockDaemon!.client as MockDaemonClient).killSession(id, 1), id);

  // The pane that just finished: its history stays above the exit actions and scrolls.
  const finished = page.locator('.pane-body[data-phase="exited"]').first();
  await expect(finished.locator(".pane-overlay-exited")).toBeVisible();
  await expect.poll(async () => {
    const screen = await finished.locator(".terminal-view").boundingBox();
    const actions = await finished.locator(".pane-overlay-exited").boundingBox();
    return Boolean(screen && actions && screen.height > 150 && screen.y + screen.height <= actions.y + 1);
  }).toBe(true);
  await page.screenshot({ path: "node_modules/.cache/terminal-ui/finished-history.png" });
  await scrollToFirstLine(page, finished);

  // Recently finished → connect: the journal replays, then a fresh shell continues below it.
  await page.locator(".pane-close").first().click();
  await page.getByRole("button", { name: "Open workload queue" }).click();
  await page.locator(".finished-row button").first().click();
  const continued = page.locator('.pane-body[data-phase="live"]').first();
  await expect(continued).toBeVisible();
  await expect(continued.locator(".xterm-rows")).toContainText(SEPARATOR);
  // The continued terminal is a running workload again, so the row leaves the finished list.
  await expect(page.locator(".finished-row")).toHaveCount(0);
  await scrollToFirstLine(page, continued);
  await page.screenshot({ path: "node_modules/.cache/terminal-ui/finished-history-continued.png" });
});
