// @vitest-environment happy-dom
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";

function loadWebglRenderer() {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `export { WebglRenderer } from "./vendor/xterm-addon-webgl/src/WebglRenderer";`,
      resolveDir: process.cwd(),
    },
    tsconfig: "vendor/xterm-addon-webgl/tsconfig.json",
    nodePaths: [resolve("node_modules/@xterm/xterm/src")],
    bundle: true, write: false, format: "iife", globalName: "webgl",
  });
  return runInNewContext(outputFiles[0].text + "\nwebgl", {
    window, document, navigator, queueMicrotask,
  });
}

// WebKit fires no blur when a focused terminal is detached (the registry hides a tab's panes by removing their
// host), so the cursor blink of a hidden pane kept scheduling a timer and a frame every 600 ms.
it("stops the cursor blink of a detached terminal until the next focus", () => {
  const { WebglRenderer } = loadWebglRenderer();
  const timers = {
    setTimeout: vi.fn(() => 1), clearTimeout: vi.fn(),
    setInterval: vi.fn(() => 2), clearInterval: vi.fn(),
    requestAnimationFrame: vi.fn(() => 3), cancelAnimationFrame: vi.fn(),
    performance: { now: () => 0 },
  };
  const screenElement = { isConnected: true };
  const redraw = vi.fn();
  const renderer = Object.assign(Object.create(WebglRenderer.prototype), {
    _terminal: { options: { cursorBlink: true } },
    _coreService: { decPrivateModes: {} },
    _coreBrowserService: { isFocused: true, window: timers },
    _core: { screenElement },
    _cursorBlinkStateManager: { value: undefined, clear() { this.value = undefined; } },
    _requestRedrawCursor: redraw,
  });
  renderer._updateCursorBlink();
  const blink = renderer._cursorBlinkStateManager.value;
  expect(blink.isPaused).toBe(false);
  redraw.mockClear();

  blink._renderCallback();
  expect(redraw).toHaveBeenCalledTimes(1);

  screenElement.isConnected = false;
  blink._renderCallback();
  expect(redraw).toHaveBeenCalledTimes(1);
  expect(blink.isPaused).toBe(true);
  expect(timers.clearTimeout).toHaveBeenCalled();

  // Focus after the pane is shown again resumes blinking.
  screenElement.isConnected = true;
  blink.resume();
  expect(blink.isPaused).toBe(false);
});

// A renderer dropped while its pane was visible and focused (lost context, WebGL turned off) kept its blink timer
// and frame running for good, and with them the disposed renderer and its terminal.
it("stops the cursor blink timers when the renderer is disposed", () => {
  const { WebglRenderer } = loadWebglRenderer();
  const live = new Set<number>();
  let next = 0;
  const start = () => { live.add(++next); return next; };
  const stop = (id: number) => { live.delete(id); };
  const timers = {
    setTimeout: start, clearTimeout: stop, setInterval: start, clearInterval: stop,
    requestAnimationFrame: start, cancelAnimationFrame: stop, performance: { now: () => 0 },
  };
  // Run the real field initializers, then stop the constructor at its first service read (before any canvas or
  // listener exists). The instance is caught as the initializers register their disposables.
  let renderer: any;
  class Probe extends WebglRenderer {}
  Probe.prototype._register = function (this: unknown, disposable: unknown) {
    renderer = this;
    return WebglRenderer.prototype._register.call(this, disposable);
  };
  const halt = new Error("halt after the field initializers");
  expect(() => new Probe(undefined, undefined, undefined, { get mainDocument() { throw halt; } })).toThrow(halt);
  Object.assign(renderer, {
    _terminal: { options: { cursorBlink: true } },
    _coreService: { decPrivateModes: {} },
    _coreBrowserService: { isFocused: true, window: timers },
    _core: { screenElement: { isConnected: true } },
    _requestRedrawCursor: () => {},
  });
  renderer._updateCursorBlink();
  expect(renderer._cursorBlinkStateManager.value.isPaused).toBe(false);
  expect(live.size).toBe(1);

  renderer.dispose();
  expect(live.size).toBe(0);
});
