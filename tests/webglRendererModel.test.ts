// @vitest-environment happy-dom
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { expect, it } from "vitest";

it("skips string conversion for unchanged cells when scrolling repeated log lines", () => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        export { WebglRenderer } from "./vendor/xterm-addon-webgl/src/WebglRenderer";
        export { BufferLine } from "common/buffer/BufferLine";
        export { CellData } from "common/buffer/CellData";
      `,
      resolveDir: process.cwd(),
    },
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  const { WebglRenderer, BufferLine, CellData } = runInNewContext(outputFiles[0].text + "\nwebgl", {
    window, document, navigator, queueMicrotask,
  });
  const cols = 200, rows = 60;
  const cell = new CellData();
  const line = new BufferLine(cols);
  const log = "INFO job completed ".repeat(11);
  for (let x = 0; x < cols; x++) line.setCellFromCodepoint(x, log.charCodeAt(x), 1, cell);
  let conversions = 0;
  const getChars = cell.getChars.bind(cell);
  cell.getChars = () => { conversions++; return getChars(); };
  const renderer = Object.create(WebglRenderer.prototype);
  const updates: string[] = [];
  Object.assign(renderer, {
    _core: { rows, cols, options: {}, buffer: { ydisp: 0, lines: { get: () => line } } },
    _terminal: { buffer: { active: { baseY: 0, cursorY: 0, cursorX: 0 } } },
    _coreService: { decPrivateModes: {} },
    _model: { cells: new Uint32Array(rows * cols * 4), lineLengths: new Uint32Array(rows) },
    _workCell: cell,
    _characterJoinerService: { getJoinedCharacters: () => [] },
    _cellColorResolver: { resolve() {}, result: { bg: 0, fg: 0, ext: 0 } },
    dimensions: { device: { cell: { width: 8 } } },
    _glyphRenderer: { value: { updateCell(...args: unknown[]) { updates.push(String(args[6])); } } },
    _rectangleRenderer: { value: { updateBackgrounds() {}, updateCursor() {} } },
  });
  renderer._updateModel(0, rows - 1);
  expect(updates).toHaveLength(cols * rows);
  updates.length = conversions = 0;

  // Every row shares the same prefix, only the final counter digit changes.
  line.setCellFromCodepoint(cols - 1, "7".charCodeAt(0), 1, cell);
  renderer._updateModel(0, rows - 1);
  expect(updates).toEqual(Array(rows).fill("7"));
  expect(conversions).toBe(rows);
  renderer._updateModel(0, rows - 1);
  expect(conversions).toBe(rows);
});
