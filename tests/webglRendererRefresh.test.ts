// @vitest-environment happy-dom
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";

it("redraws one reattached terminal without clearing the atlas other terminals share", () => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `export { WebglRenderer } from "./vendor/xterm-addon-webgl/src/WebglRenderer";`,
      resolveDir: process.cwd(),
    },
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  const { WebglRenderer } = runInNewContext(outputFiles[0].text + "\nwebgl", {
    window, document, navigator, queueMicrotask,
  });
  const atlas = { clearTexture: vi.fn() };
  const glyphs = { clear: vi.fn(), invalidateAtlasTextures: vi.fn() };
  const model = { clear: vi.fn() };
  const redraw = vi.fn();
  const renderer = Object.assign(Object.create(WebglRenderer.prototype), {
    _charAtlas: atlas,
    _glyphRenderer: { value: glyphs },
    _model: model,
    _requestRedrawViewport: redraw,
  });

  renderer.refreshGpuState();
  expect(atlas.clearTexture).not.toHaveBeenCalled();
  expect(model.clear).toHaveBeenCalledTimes(1);
  expect(glyphs.clear).toHaveBeenCalledTimes(1);
  expect(glyphs.invalidateAtlasTextures).toHaveBeenCalledTimes(1);
  expect(redraw).toHaveBeenCalledTimes(1);

  // The recovery path still rebakes the shared atlas.
  renderer.clearTextureAtlas();
  expect(atlas.clearTexture).toHaveBeenCalledTimes(1);
});
