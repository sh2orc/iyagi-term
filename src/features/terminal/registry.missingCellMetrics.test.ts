import { afterEach, expect, it, vi } from "vitest";
import { TerminalRegistry, type MountPoint, type RegistryDom, type TerminalLike } from "./registry";

afterEach(() => { vi.unstubAllGlobals(); });

it("refits after cell metrics become available following the first mount", () => {
  const frames: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { frames.push(callback); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  const listeners = new Set<() => void>();
  const terminal: TerminalLike & { _core?: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } } } } = {
    open() {}, write() {}, resize() {}, dispose() {},
    onData: () => ({ dispose() {} }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler() {},
    loadAddon() {},
    onRender: (callback) => { listeners.add(callback); return { dispose: () => { listeners.delete(callback); } }; },
    element: null,
  };
  const dom: RegistryDom = { className: "", parentElement: null, remove() { dom.parentElement = null; } };
  const parent = {
    appendChild(node: RegistryDom) { node.parentElement = parent as never; },
    getBoundingClientRect: () => ({ width: 1000, height: 600 }),
  } as unknown as MountPoint;
  const proposeDimensions = vi.fn(() => terminal._core ? { cols: 100, rows: 40 } : undefined);
  const registry = new TerminalRegistry({ createTerminal: () => terminal, createFitAddon: () => ({ proposeDimensions }), createDom: () => dom });
  const entry = registry.acquire("view");
  const onFit = vi.fn();
  entry.setFitHandler(onFit);
  try {
    entry.mount(parent);
    expect(onFit).not.toHaveBeenCalled();
    for (const listener of Array.from(listeners)) listener();
    expect(frames).toHaveLength(0);
    terminal._core = { _renderService: { dimensions: { css: { cell: { width: 10, height: 15 } } } } };
    for (const listener of Array.from(listeners)) listener();
    expect(onFit).not.toHaveBeenCalled();
    for (const frame of frames.splice(0)) frame();
    expect(onFit).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 40 }));
    for (const listener of Array.from(listeners)) listener();
    expect(frames).toHaveLength(0);
  } finally {
    registry.disposeAll();
  }
});
