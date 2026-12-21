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

/** The vendored createProgram, bundled alone like the renderer above. */
function loadCreateProgram() {
  const { outputFiles } = buildSync({
    entryPoints: ["vendor/xterm-addon-webgl/src/WebglUtils.ts"],
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  return runInNewContext(outputFiles[0].text + "\nwebgl", { console: { error() {} } }).createProgram;
}

/**
 * A GL that tracks every shader and the program, and rejects calls a real context would flag:
 * detaching a shader that is not attached, or touching the program after it was deleted.
 * `nullShader`/`failedShader` pick which shader (0 vertex, 1 fragment) is not created or does not compile.
 */
function shaderGl({ linked = true, nullShader = -1, failedShader = -1 } = {}) {
  const live = new Set<object>(), attached = new Set<object>();
  let created = 0, programDeleted = false;
  const program = {};
  const useProgram = (p: object) => { if (p !== program || programDeleted) throw new Error("bad program"); };
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    createProgram: () => program,
    createShader: () => {
      const index = created++;
      if (index === nullShader) return null;
      const shader = { index };
      live.add(shader);
      return shader;
    },
    shaderSource() {}, compileShader() {}, getShaderInfoLog: () => "",
    getShaderParameter: (shader: { index: number }) => shader.index !== failedShader,
    attachShader: (p: object, shader: object) => { useProgram(p); attached.add(shader); },
    detachShader: (p: object, shader: object) => {
      useProgram(p);
      if (!attached.delete(shader)) throw new Error("not attached");
    },
    deleteShader: (shader: object) => { if (!live.delete(shader)) throw new Error("unknown shader"); },
    linkProgram: useProgram, getProgramParameter: () => linked, getProgramInfoLog: () => "",
    deleteProgram: vi.fn((p: object) => { useProgram(p); programDeleted = true; }),
  };
  return { gl, program, live, attached, created: () => created, programDeleted: () => programDeleted };
}

it("frees both shaders once the program is linked, whether or not the link succeeded", () => {
  // Contexts are pooled and reused, so shaders left behind pile up four per renderer created on one.
  const createProgram = loadCreateProgram();
  for (const linked of [true, false]) {
    const h = shaderGl({ linked });
    const program = createProgram(h.gl, "vertex", "fragment");
    expect(h.created()).toBe(2);
    expect(h.attached.size).toBe(0);
    expect(h.live.size).toBe(0);
    expect(program).toBe(linked ? h.program : undefined);
    expect(h.programDeleted()).toBe(!linked);
  }
});

it("frees the program and every shader it made when a shader cannot be created or compiled", () => {
  const createProgram = loadCreateProgram();
  for (const failure of [{ failedShader: 0 }, { failedShader: 1 }, { nullShader: 0 }, { nullShader: 1 }]) {
    const h = shaderGl(failure);
    expect(() => createProgram(h.gl, "vertex", "fragment"), JSON.stringify(failure)).toThrow();
    expect(h.live.size, JSON.stringify(failure)).toBe(0);
    expect(h.attached.size, JSON.stringify(failure)).toBe(0);
    expect(h.programDeleted(), JSON.stringify(failure)).toBe(true);
  }
});
