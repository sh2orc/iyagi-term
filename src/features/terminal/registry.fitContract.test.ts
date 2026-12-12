import { expect, it, vi } from "vitest";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

it.each([false, true])("uses the daemon grid limits for pane fits (handler: %s)", (hasHandler) => {
  const resize = vi.fn();
  const terminal: TerminalLike = {
    open() {}, write() {}, resize, dispose() {},
    onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
  };
  let dims = { cols: 1, rows: 24 };
  const dom: RegistryDom = { className: "", parentElement: null, remove() {} };
  const registry = new TerminalRegistry({
    createTerminal: () => terminal, createDom: () => dom,
    createFitAddon: () => ({ proposeDimensions: () => dims }),
  });
  const entry = registry.acquire("view");
  const onFit = vi.fn();
  if (hasHandler) entry.setFitHandler(onFit);
  try {
    entry.mount({ appendChild: () => undefined });
    for (const invalid of [{ cols: 80, rows: 1 }, { cols: 1001, rows: 24 }, { cols: 80, rows: 1001 }]) {
      dims = invalid;
      expect(entry.measure()).toBeNull();
      entry.refit();
    }
    expect(resize).not.toHaveBeenCalled();
    expect(onFit).not.toHaveBeenCalled();
    dims = { cols: 2, rows: 1000 };
    expect(entry.measure()).toEqual(dims);
    entry.refit();
    if (hasHandler) expect(onFit).toHaveBeenCalledWith(expect.objectContaining(dims));
    else expect(resize).toHaveBeenCalledWith(2, 1000);
  } finally {
    entry.dispose();
  }
});
