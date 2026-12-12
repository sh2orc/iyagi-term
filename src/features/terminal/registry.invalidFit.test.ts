import { expect, it, vi } from "vitest";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

it.each([false, true])("ignores invalid pane dimensions and accepts a later valid fit (handler: %s)", (hasHandler) => {
  const resize = vi.fn();
  const terminal: TerminalLike = {
    open() {}, write() {}, resize, dispose() {},
    onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
  };
  let dims = { cols: Number.NaN, rows: 24 };
  const dom: RegistryDom = { className: "", parentElement: null, remove() {} };
  const registry = new TerminalRegistry({
    createTerminal: () => terminal,
    createDom: () => dom,
    createFitAddon: () => ({ proposeDimensions: () => dims }),
  });
  const entry = registry.acquire("view");
  const onFit = vi.fn();
  if (hasHandler) entry.setFitHandler(onFit);
  try {
    entry.mount({ appendChild: () => undefined });
    for (const invalid of [
      { cols: 80, rows: Infinity }, { cols: 0, rows: 24 },
      { cols: 80, rows: 1.5 }, { cols: 65536, rows: 24 },
    ]) {
      dims = invalid;
      entry.refit();
    }
    expect(resize).not.toHaveBeenCalled();
    expect(onFit).not.toHaveBeenCalled();
    dims = { cols: 100, rows: 30 };
    entry.refit();
    if (hasHandler) {
      expect(onFit).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 30 }));
    } else {
      expect(resize).toHaveBeenCalledWith(100, 30);
    }
  } finally {
    entry.dispose();
  }
});
