import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("WebGL에서도 프로그램이 요청한 커서 깜박임은 동작 줄이기를 켜면 멈춘다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const term = await page.evaluateHandle(async () => {
    const setup = "/src/features/terminal/xtermSetup.ts";
    const renderer = "/src/features/terminal/webglRenderer.ts";
    const terminal = (await import(setup)).createDefaultTerminalFactory()();
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    terminal.open(host);
    terminal.focus();
    await new Promise<void>(resolve => terminal.write("\x1b[1 q", resolve));
    (await import(renderer)).createWebglRenderer(terminal, {});
    return terminal;
  });
  const canvas = page.locator(".xterm-screen canvas:not(.xterm-link-layer)");
  await expect(canvas).toBeVisible();
  const frames = () => canvas.evaluate(async source => {
    const crop = document.createElement("canvas");
    crop.width = crop.height = 32;
    const ctx = crop.getContext("2d")!;
    const samples = new Set<string>();
    for (let i = 0; i < 8; i++) {
      await new Promise(resolve => setTimeout(resolve, 150));
      ctx.clearRect(0, 0, 32, 32);
      ctx.drawImage(source as HTMLCanvasElement, 0, 0);
      samples.add(crop.toDataURL());
    }
    return samples.size;
  });
  expect(await frames()).toBeGreaterThan(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => term.evaluate(t => t.options.cursorBlink)).toBe(false);
  expect(await frames()).toBe(1);
  await term.evaluate(t => t.dispose());
});

test("터미널 프로그램이 깜박이는 막대 커서를 요청해도 동작 줄이기 설정을 따른다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const term = await page.evaluateHandle(async () => {
    const path = "/src/features/terminal/xtermSetup.ts";
    const { createDefaultTerminalFactory } = await import(path);
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const terminal = createDefaultTerminalFactory()();
    terminal.open(host);
    terminal.focus();
    // DECSCUSR 5 selects a blinking bar independently of the default cursor.
    await new Promise<void>(resolve => terminal.write("\x1b[5 q", resolve));
    return terminal;
  });
  const cursor = page.locator(".xterm-rows.xterm-focus .xterm-cursor-bar");
  await expect(cursor).toBeVisible();
  await expect(cursor).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(cursor).toHaveCSS("animation-name", /^blink_bar_/);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(cursor).toHaveCSS("animation-name", "none");
  await term.evaluate(terminal => terminal.dispose());
});
