import { expect, test } from "@playwright/test";

test("WebGL loads on demand and preserves terminal input across renderer changes", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { gpuRenderer: false }, version: 0 }));
  });
  const setGpu = (enabled: boolean) => page.evaluate(async value => {
    const path = "/src/store/preferences.ts";
    (await import(path)).usePreferences.getState().setGpuRenderer(value);
  }, enabled);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route("**/src/features/terminal/webglRenderer.ts*", async route => {
    requests++;
    await gate;
    await route.continue();
  });
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  const screen = pane.locator(".xterm-screen:not(.terminal-zoom-preview *)");
  const rows = screen.locator(".xterm-rows");
  try {
    await page.goto("/");
    await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
    await expect(rows).toBeVisible();
    expect(requests).toBe(0);
    await setGpu(true);
    await expect.poll(() => requests).toBe(1);
    await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type("before");
    await expect(rows).toContainText("before");
  } finally {
    release();
  }
  await expect(screen.locator("canvas:not(.xterm-link-layer)")).toBeVisible();
  await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("-after");
  await setGpu(false);
  await expect(rows).toContainText("before-after");
  expect(requests).toBe(1);
});
