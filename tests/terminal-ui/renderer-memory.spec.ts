import { expect, test } from "@playwright/test";

/**
 * 글자 그림(아틀라스)은 색이 바뀔 때마다 쌓이고, 터미널마다 GPU 복사본을 한 벌씩 더 갖는다. 예전에는 창 크기와
 * 무관하게 128MB까지 자랐고, 비우거나 글꼴 크기를 바꿔도 옛 복사본이 남았다. 창 넓이에 맞춰 묶고 남은 복사본을
 * 놓되, 화면은 새로 그린 것과 같아야 한다. macOS의 WebKit은 축소본 단계를 0으로 묶지 않으면 텍스처 크기가 바뀔 때
 * 옛 저장 공간을 통째로 붙들어, 터미널 6개에서 5GB를 넘겼다.
 */

interface Page2D { canvas: HTMLCanvasElement }
interface Internals {
  _renderer: {
    _charAtlas: { pages: Page2D[]; pageLayoutVersion: number };
    _glyphRenderer: { value: { _atlasTextures: { version: number; texture: WebGLTexture }[] } };
    _gl: WebGL2RenderingContext;
  };
  clearTextureAtlas(): void;
  dispose(): void;
}

// Chromium은 deviceScaleFactor를 흉내 내면 device-pixel-content-box를 CSS 크기로 알려 캔버스 백킹이 1배가 되고,
// 화면에는 터미널의 왼쪽 아래 1/4만 확대돼 비교가 나머지를 보지 못한다. 그래서 Chromium만 실제 배율 2로 띄운다.
test.use({
  viewport: async ({ browserName }, use) => use(browserName === "chromium" ? null : { width: 900, height: 600 }),
  deviceScaleFactor: async ({ browserName }, use) => use(browserName === "chromium" ? undefined : 2),
  launchOptions: [async ({ browserName }, use) => use(browserName === "chromium" ? { args: ["--force-device-scale-factor=2", "--window-size=900,600"] } : {}), { scope: "worker" }],
});

test("색이 끝없이 바뀌어도 아틀라스는 창 넓이에 묶이고, 남은 GPU 복사본을 놓으며, 화면은 깨지지 않는다", async ({ page }) => {
  await page.route("**/renderer-memory.html", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><link rel="stylesheet" href="/node_modules/@xterm/xterm/css/xterm.css"><style>body{margin:0;display:flex}body>div{width:440px;height:560px;overflow:hidden}</style><div id="a"></div><div id="b"></div>`,
  }));
  await page.goto("/renderer-memory.html");
  const seen = await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { Terminal } = await load("/node_modules/@xterm/xterm/lib/xterm.mjs");
    const { WebglAddon } = await load("/src/vendor/xterm-addon-webgl/addon-webgl.js");
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const made = ["a", "b"].map((id) => {
      const terminal = new Terminal({ cols: 50, rows: 30, fontSize: 13, fontFamily: "Menlo, monospace", cursorBlink: false });
      terminal.open(document.getElementById(id)!);
      const addon = new WebglAddon(true) as Internals;
      terminal.loadAddon(addon);
      return { terminal, addon };
    });
    const [first, second] = made;
    const atlas = () => first.addon._renderer._charAtlas;
    const pixels = () => atlas().pages.reduce((sum, p) => sum + p.canvas.width * p.canvas.height, 0);
    const extra = (addon: Internals) => addon._renderer._glyphRenderer.value._atlasTextures
      .slice(addon._renderer._charAtlas.pages.length).filter((t) => t.version !== 0).length;
    let most = 0, emptied = 0, before = 0, colour = 0;
    for (let round = 0; round < 15; round++) {
      for (const { terminal } of made) {
        let text = "\x1b[H";
        for (let y = 0; y < 29; y++) {
          for (let x = 0; x < 48; x++) {
            colour = (colour + 7919) % 16777216;
            text += `\x1b[38;2;${colour >> 16};${(colour >> 8) & 255};${colour & 255}m${String.fromCharCode(33 + ((x * 7 + y) % 90))}`;
          }
          text += "\x1b[0m\r\n";
        }
        await new Promise<void>((resolve) => terminal.write(text, resolve));
      }
      await frame();
      const now = pixels();
      if (now < before) emptied++;
      before = now;
      most = Math.max(most, now);
    }
    const shared = second.addon._renderer._charAtlas === atlas();
    // 다른 터미널이 아틀라스를 비우면 이 터미널은 다음에 그릴 때 놓는다 — 둘 다 다시 그린 뒤에 센다.
    for (let i = 0; i < 3; i++) {
      for (const { terminal } of made) terminal.refresh(0, terminal.rows - 1);
      await frame();
    }
    const leftAfterFill = extra(first.addon) + extra(second.addon);
    const mipLevels = made.flatMap(({ addon }) => {
      const { _gl: gl, _glyphRenderer: glyphs } = addon._renderer;
      return glyphs.value._atlasTextures.map(({ texture }) => {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        return gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL) as number;
      });
    });
    for (const { terminal } of made) terminal.options.fontSize = 15;
    await frame();
    await frame();
    (window as unknown as { link: () => Promise<void> }).link = () => new Promise((resolve) => first.terminal.write("\x1b[H\x1b]8;;https://example.com/\x1b\\LINK\x1b]8;;\x1b\\", resolve));
    (window as unknown as { redraw: () => Promise<unknown> }).redraw = () => { for (const { addon } of made) addon.clearTextureAtlas(); return frame(); };
    (window as unknown as { release: () => Promise<number> }).release = async () => {
      for (const { addon } of made) addon.dispose();
      for (let i = 0; i < 4; i++) await frame();
      return document.querySelectorAll("body > canvas").length;
    };
    return { most, emptied, shared, mipLevels: Math.max(...mipLevels), leftAfterFill, leftAfterZoom: extra(first.addon) + extra(second.addon), window: innerWidth * innerHeight * devicePixelRatio ** 2 };
  });
  expect(seen.shared).toBe(true);
  expect(seen.emptied).toBeGreaterThan(0);
  expect(seen.most).toBeLessThanOrEqual(Math.max(4194304, seen.window * 1.5));
  expect(seen.mipLevels).toBe(0);
  expect(seen.leftAfterFill).toBe(0);
  expect(seen.leftAfterZoom).toBe(0);
  // 화면 비교가 터미널 전체를 보려면 캔버스가 화면 상자와 같은 CSS 크기이고 백킹이 그 DPR배여야 한다.
  // 글꼴마다 칸 크기가 달라(CI는 Linux) 숫자 대신 관계를 본다.
  const canvases = await page.locator(".xterm-screen canvas:not([class])").evaluateAll((list: HTMLCanvasElement[]) => list.map((canvas) => {
    const box = canvas.getBoundingClientRect(), screen = canvas.parentElement!.getBoundingClientRect();
    return { css: [box.width, box.height], screen: [screen.width, screen.height], backing: [canvas.width, canvas.height], dpr: devicePixelRatio };
  }));
  expect(canvases).toHaveLength(2);
  for (const { css, screen, backing, dpr } of canvases) {
    expect(dpr).toBe(2);
    expect(css[0] * css[1]).toBeGreaterThan(0);
    expect(css).toEqual(screen);
    expect(backing, "캔버스 백킹 = CSS 크기 × DPR").toEqual(css.map((size) => Math.round(size * dpr)));
  }
  const shown = await page.screenshot();
  await page.evaluate(() => (window as unknown as { redraw: () => Promise<unknown> }).redraw());
  expect((await page.screenshot()).equals(shown), "새로 그린 화면과 같다").toBe(true);

  // 링크 밑줄용 캔버스는 터미널 넓이의 버퍼를 하나 더 쓰므로 밑줄이 있을 때만 보인다.
  const underline = page.locator("#a .xterm-link-layer");
  await expect(underline).toBeHidden();
  await page.evaluate(() => (window as unknown as { link: () => Promise<void> }).link());
  await page.mouse.move(200, 200);
  await page.mouse.move(20, 8);
  await expect(underline).toBeVisible();
  await page.mouse.move(200, 200);
  await expect(underline).toBeHidden();

  // 놓은 렌더러의 캔버스는 옛 버퍼를 비우는 몇 프레임만 문서에 남는다.
  expect(await page.evaluate(() => (window as unknown as { release: () => Promise<number> }).release())).toBe(0);
});

test("반전된 링크 위에 마우스를 올리면 밑줄이 배경에 묻히지 않는다", async ({ page }) => {
  await page.route("**/renderer-memory.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><link rel="stylesheet" href="/node_modules/@xterm/xterm/css/xterm.css"><style>body{margin:0}</style><div id="a"></div>',
  }));
  await page.goto("/renderer-memory.html");
  await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { Terminal } = await load("/node_modules/@xterm/xterm/lib/xterm.mjs");
    const { WebglAddon } = await load("/src/vendor/xterm-addon-webgl/addon-webgl.js");
    const terminal = new Terminal({ cols: 50, rows: 10, theme: { foreground: "#ffffff", background: "#000000" } });
    terminal.open(document.getElementById("a")!);
    terminal.loadAddon(new WebglAddon(true));
    await new Promise<void>((resolve) => terminal.write("\x1b[7m\x1b]8;;https://example.com/\x1b\\LINK\x1b]8;;\x1b\\\x1b[0m", resolve));
  });
  await page.mouse.move(200, 100);
  await page.mouse.move(15, 8);
  const underline = page.locator(".xterm-link-layer");
  await expect(underline).toBeVisible();
  const pixel = await underline.evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext("2d")!.getImageData(2, canvas.height / 10 - 2, 1, 1).data));
  expect(pixel).toEqual([0, 0, 0, 255]);
});
