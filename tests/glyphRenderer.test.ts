import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";

it("batches consecutive full terminal rows without copying padding or zero-area glyphs", () => {
  const { outputFiles } = buildSync({
    entryPoints: ["vendor/xterm-addon-webgl/src/GlyphRenderer.ts"],
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  const renderer = runInNewContext(
    outputFiles[0].text + "\nObject.create(webgl.GlyphRenderer.prototype)",
    { window: {}, navigator: { userAgent: "", platform: "" } },
  );
  const cols = 200, rows = 60, stride = 11;
  const attributes = new Float32Array(cols * rows * stride).fill(1);
  for (let i = 0; i < cols * rows; i++) attributes[i * stride] = i;
  const views = vi.spyOn(attributes, "subarray");
  const bufferData = vi.fn(), drawElementsInstanced = vi.fn();
  Object.assign(renderer, {
    _gl: { useProgram() {}, bindVertexArray() {}, bindBuffer() {}, bufferData, drawElementsInstanced },
    _atlas: { pages: [] }, _atlasTextures: [], _activeBuffer: 0, _terminal: { cols, rows },
    _vertices: { attributes, attributesBuffers: [new Float32Array(attributes.length), new Float32Array(attributes.length)] },
  });
  const lineLengths = new Uint32Array(rows).fill(cols);
  renderer.render({ lineLengths });
  const dense = bufferData.mock.lastCall?.[1] as Float32Array;
  expect(dense.length).toBe(attributes.length);
  expect(dense.every((value, i) => value === attributes[i])).toBe(true);
  expect(drawElementsInstanced.mock.lastCall?.[4]).toBe(cols * rows);
  expect(views.mock.calls.length).toBeLessThanOrEqual(1);

  lineLengths[1] = 3;
  lineLengths[2] = 0;
  attributes[3 * cols * stride + 2] = 0;
  renderer.render({ lineLengths });
  const uploaded = bufferData.mock.lastCall?.[1] as Float32Array;
  const count = cols + 3 + (rows - 3) * cols - 1;
  expect(drawElementsInstanced.mock.lastCall?.[4]).toBe(count);
  expect(uploaded.length).toBe(count * stride);
  const split = (cols + 3) * stride;
  const skipped = (2 * cols - 3 + 1) * stride;
  expect(uploaded.every((value, i) => value === attributes[i < split ? i : i + skipped])).toBe(true);
});
