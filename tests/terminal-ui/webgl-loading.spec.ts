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

test("시계가 뒤로 바뀌어도 포커스를 받은 WebGL 커서는 계속 깜박인다", async ({ page }) => {
  await page.route("**/cursor.html", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><link rel="stylesheet" href="/node_modules/@xterm/xterm/css/xterm.css"><div id="term"></div>',
  }));
  await page.clock.install({ time: new Date("2026-01-01T12:00:00Z") });
  await page.goto("/cursor.html");
  await page.clock.pauseAt(new Date("2026-01-01T12:01:00Z"));
  await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { Terminal } = await load("/node_modules/@xterm/xterm/lib/xterm.mjs");
    const { WebglAddon } = await load("/src/vendor/xterm-addon-webgl/addon-webgl.js");
    const terminal = new Terminal({ cols: 10, rows: 3, cursorBlink: true });
    terminal.open(document.getElementById("term")!);
    terminal.loadAddon(new WebglAddon(true));
    terminal.focus();
  });
  const frame = () => page.locator(".xterm-screen canvas:not(.xterm-link-layer)")
    .evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  await page.clock.runFor(100);
  const visible = await frame();
  await page.clock.setSystemTime(new Date("2026-01-01T11:01:00Z"));
  await page.clock.runFor(600);
  expect(await frame()).not.toBe(visible);
  await page.clock.runFor(600);
  expect(await frame()).toBe(visible);
});
