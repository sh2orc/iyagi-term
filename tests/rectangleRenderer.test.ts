import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";

it("uploads only visible background rectangles after a dense terminal frame", () => {
  // Bundle the renderer alone in memory using xterm's internal module paths.
  const { outputFiles } = buildSync({
    entryPoints: ["vendor/xterm-addon-webgl/src/RectangleRenderer.ts"],
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  const renderer = runInNewContext(outputFiles[0].text + "\nObject.create(webgl.RectangleRenderer.prototype)");
  const cols = 200, rows = 60;
  const bufferData = vi.fn(), drawElementsInstanced = vi.fn();
  Object.assign(renderer, {
    _gl: {
      useProgram() {}, bindVertexArray() {}, uniformMatrix4fv() {}, bindBuffer() {},
      bufferData, drawElementsInstanced,
    },
    _terminal: { cols, rows },
    _dimensions: { device: { cell: { width: 8, height: 16 }, canvas: { width: 1600, height: 960 } } },
    _vertices: { attributes: new Float32Array(160), count: 0 },
    _verticesCursor: { attributes: new Float32Array(160), count: 0 },
  });
  const cells = new Uint32Array(cols * rows * 4);
  // Alternate RGB backgrounds to force one rectangle per cell, plus the viewport clear.
  for (let i = 0; i < cols * rows; i++) cells[i * 4 + 1] = 0x03000001 + (i % 2);
  for (const count of [cols * rows + 1, 1]) {
    renderer.updateBackgrounds({ cells });
    renderer.renderBackgrounds();
    expect(drawElementsInstanced.mock.lastCall?.[4]).toBe(count);
    expect(bufferData.mock.lastCall?.[1].byteLength).toBe(count * 8 * Float32Array.BYTES_PER_ELEMENT);
    cells.fill(0);
  }
  renderer.renderCursor();
  expect(bufferData).toHaveBeenCalledTimes(2);
  expect(drawElementsInstanced).toHaveBeenCalledTimes(2);
});
