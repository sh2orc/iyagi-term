import { expect, test, type Locator, type Page } from "@playwright/test";

import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

const SEPARATOR = /Previous output · continued in a new shell|이전 출력 · 새 셸에서 이어서/;

// While a resize settles, a cover (.terminal-zoom-preview) holds a copy of the screen: a plain
// ".xterm-rows" lookup then matches two elements. Look inside the pane's own screen only.
const screenOf = (pane: Locator) => pane.locator(".xterm-screen:not(.terminal-zoom-preview *)");
const rowsOf = (pane: Locator) => screenOf(pane).locator(".xterm-rows");

async function scrollToFirstLine(page: Page, pane: Locator) {
  const rows = rowsOf(pane);
  await screenOf(pane).hover();
  // xterm normalizes wheel deltas on macOS. Wait for each batch to paint.
  await expect(async () => {
    if (!(await rows.textContent())?.includes("history line 0")) {
      for (let i = 0; i < 8; i++) await page.mouse.wheel(0, -600);
    }
    await expect(rows).toContainText("history line 0", { timeout: 350 });
  }).toPass({ timeout: 12_000, intervals: [50] });
}

async function openWithHistory(page: Page) {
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

  await expect(rowsOf(pane)).toContainText("history line 79");
  return { pane, id };
}

async function finishWithHistory(page: Page) {
  const { id } = await openWithHistory(page);
  // A nonzero exit leaves the pane open for inspection.
  await page.evaluate(id => (window.__mockDaemon!.client as MockDaemonClient).killSession(id, 1), id);

  // The pane that just finished: its history stays above the exit actions and scrolls.
  const finished = page.locator('.pane-body[data-phase="exited"]').first();
  await expect(finished.locator(".pane-overlay-exited")).toBeVisible();
  return finished;
}

test("finished terminal keeps history visible and scrollable, and connecting it continues below that history", async ({ page }) => {
  const finished = await finishWithHistory(page);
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
  await expect(rowsOf(continued)).toContainText(SEPARATOR);
  // The continued terminal is a running workload again, so the row leaves the finished list.
  await expect(page.locator(".finished-row")).toHaveCount(0);
  await scrollToFirstLine(page, continued);
  await page.screenshot({ path: "node_modules/.cache/terminal-ui/finished-history-continued.png" });
});

test("retrying a failed shell launch keeps the replayed output of a finished terminal", async ({ page, browserName }) => {
  await finishWithHistory(page);
  await page.locator(".pane-close").first().press("Enter");
  await page.getByRole("button", { name: "Open workload queue" }).press("Enter");
  const launches = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    let count = 0;
    client.workloadLaunch = async request => {
      if (++count === 1) throw new Error("mock launch failed");
      return launch(request);
    };
    return () => count;
  });

  const connect = page.locator(".finished-row button");
  await connect.press("Enter");
  const failed = page.locator('.pane-body[data-phase="failed"]');
  await expect(failed.getByRole("alert")).toContainText("mock launch failed");
  await expect(rowsOf(failed)).toContainText("history line 79");
  await expect(connect).toBeVisible();
  const retry = failed.getByRole("button", { name: /Retry|재시도|다시 시도/ });
  for (let i = 0; i < 30 && !await retry.evaluate(el => el.matches(":focus")); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  }
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");

  const continued = page.locator('.pane-body[data-phase="live"]');
  await expect(rowsOf(continued)).toContainText(SEPARATOR);
  await expect(screenOf(continued).locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page.locator(".finished-row")).toHaveCount(0);
  expect(await launches.evaluate(count => count())).toBe(2);
  await scrollToFirstLine(page, continued);
});

test("a resize cover's copy of the screen does not double the row, screen and input lookups", async ({ page }) => {
  const { pane } = await openWithHistory(page);
  // The cover stays up until the resize is applied: hold the reply and look while it is up.
  const release = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const resize = client.sessionResize.bind(client);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    client.sessionResize = async request => {
      await held;
      return resize(request);
    };
    return release;
  });
  await page.setViewportSize({ width: 1040, height: 720 });
  await expect(pane.locator(".terminal-zoom-preview .xterm-rows")).toHaveCount(1);
  await expect(pane.locator(".xterm-rows")).toHaveCount(2);
  await expect(rowsOf(pane)).toContainText("history line 79");
  await screenOf(pane).hover();
  await expect(screenOf(pane).locator(".xterm-helper-textarea")).toBeFocused();
  await release.evaluate(open => open());
  await expect(pane.locator(".xterm-rows")).toHaveCount(1);
});
