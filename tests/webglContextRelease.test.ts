// @vitest-environment happy-dom
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";

function load(exports: string, globals: object) {
  const { outputFiles } = buildSync({
    stdin: { contents: `export { ${exports} } from "./vendor/xterm-addon-webgl/src/${exports.includes("Context") ? "ContextPool" : "WebglRenderer"}";`, resolveDir: process.cwd() },
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  return runInNewContext(outputFiles[0].text + "\nwebgl", globals);
}

afterEach(() => vi.restoreAllMocks());

// A dropped canvas keeps a drawing buffer as large as its terminal until garbage collection gets to it.
it("shrinks every canvas it does not keep: lost, given up, or past the pool's size", () => {
  const { returnContext, takeContext } = load("returnContext, takeContext", { requestAnimationFrame: vi.fn() });
  const doc = { body: { appendChild: vi.fn() } };
  const canvas = () => ({ width: 800, height: 600, style: { cssText: "" }, remove: vi.fn(), removeAttribute: vi.fn() });
  const gl = (lost = false) => ({ isContextLost: () => lost, bindVertexArray() {}, useProgram() {}, clearColor() {}, clear() {}, COLOR_BUFFER_BIT: 1 });

  const lost = canvas();
  returnContext({ canvas: lost, gl: gl(true) }, doc, true);
  const givenUp = canvas();
  returnContext({ canvas: givenUp, gl: gl() }, doc, true, false);
  expect(takeContext(doc, true)).toBeUndefined();

  const kept = Array.from({ length: 12 }, () => canvas());
  for (const c of kept) returnContext({ canvas: c, gl: gl() }, doc, true);
  const extra = canvas();
  returnContext({ canvas: extra, gl: gl() }, doc, true);
  for (const c of [lost, givenUp, extra, ...kept]) expect([c.width, c.height]).toEqual([1, 1]);
  const taken = kept.map(() => takeContext(doc, true)?.canvas);
  expect(new Set(taken)).toEqual(new Set(kept));
  expect(takeContext(doc, true)).toBeUndefined();
});

// A renderer whose constructor throws is never handed to anyone who could dispose it. A context that
// cannot create a program (lost while the renderer starts) left both canvases in the terminal and the
// renderer subscribed to the terminal's services, once for each retry.
it("gives back everything a renderer that fails to start has taken", () => {
  const { WebglRenderer } = load("WebglRenderer", { window, document, navigator, queueMicrotask });
  const live = new Set<object>();
  const event = () => () => { const d = { dispose: () => live.delete(d) }; live.add(d); return d; };
  const observers: { connected: boolean }[] = [];
  class ResizeObserver { connected = false; constructor() { observers.push(this); } observe() { this.connected = true; } disconnect() { this.connected = false; } }
  const gl = { isContextLost: () => false, getParameter: () => 4096, createProgram: () => null };
  const webglCanvases: HTMLCanvasElement[] = [];
  vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, type: string) {
    if (type !== "webgl2") return {} as never;
    webglCanvases.push(this);
    return gl as never;
  });
  const screenElement = document.body.appendChild(document.createElement("div"));
  const terminal = { _core: { screenElement, linkifier: { onShowLinkUnderline: event(), onHideLinkUnderline: event() } }, options: {}, buffer: { active: { cursorY: 0 } }, cols: 80, rows: 24 };
  const start = () => new WebglRenderer(
    terminal, {}, { width: 8, height: 16 },
    { mainDocument: document, dpr: 1, window: { ResizeObserver }, onWindowChange: event() },
    { decPrivateModes: {} }, {},
    { onOptionChange: event(), rawOptions: { lineHeight: 1, letterSpacing: 0 } },
    { onChangeColors: event() },
    true,
  );

  expect(start).toThrow();
  expect(screenElement.children).toHaveLength(0);
  expect(live.size).toBe(0);
  expect(observers.map(o => o.connected)).toEqual([false]);
  expect([webglCanvases[0].width, webglCanvases[0].height]).toEqual([1, 1]);

  // Its context is not pooled for the next try.
  expect(start).toThrow();
  expect(webglCanvases).toHaveLength(2);
  expect(webglCanvases[1]).not.toBe(webglCanvases[0]);
  expect(screenElement.children).toHaveLength(0);
});
