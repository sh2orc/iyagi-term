import { expect, test } from "@playwright/test";

test("배경색이 다른 공백을 대량 출력해도 장식이 있는 공백만 글자로 그린다", async ({ page }) => {
  await page.route("**/spaces.html", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><link rel="stylesheet" href="/node_modules/@xterm/xterm/css/xterm.css"><div id="term"></div>',
  }));
  await page.goto("/spaces.html");
  const result = await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { Terminal } = await load("/node_modules/@xterm/xterm/lib/xterm.mjs");
    const { WebglAddon } = await load("/src/vendor/xterm-addon-webgl/addon-webgl.js");
    const terminal = new Terminal({ cols: 80, rows: 24, cursorBlink: false });
    terminal.open(document.getElementById("term")!);
    const addon = new WebglAddon(true);
    terminal.loadAddon(addon);
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await frame();
    const atlas = addon._renderer._charAtlas;
    const rasterize = atlas._rasterize.bind(atlas);
    let spaces = 0;
    atlas._rasterize = (code: number, ...args: unknown[]) => {
      if (code === 32) spaces++;
      return rasterize(code, ...args);
    };
    let output = "";
    for (let i = 0; i < 1600; i++) output += `\x1b[48;2;64;${i >> 8};${i & 255}m `;
    output += "\x1b[4m \x1b[24;9m \x1b[29;53m ";
    await new Promise<void>(resolve => terminal.write(output, resolve));
    await frame();
    const gl: WebGL2RenderingContext = addon._renderer._gl;
    const pixel = new Uint8Array(4);
    gl.readPixels(1, gl.drawingBufferHeight - 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    terminal.dispose();
    return { spaces, pixel: Array.from(pixel) };
  });
  expect(result.pixel).toEqual([64, 0, 0, 255]);
  expect(result.spaces).toBe(3);
});
