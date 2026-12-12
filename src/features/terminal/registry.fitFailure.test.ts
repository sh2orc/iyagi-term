import { expect, it, vi } from "vitest";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

it.each([false, true])("retries fitting after a transient measurement exception (handler: %s)", (hasHandler) => {
  const resize = vi.fn();
  const terminal: TerminalLike = {
    open() {}, write() {}, resize, dispose() {},
    onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
  };
  let available = false;
  const registry = new TerminalRegistry({
    createTerminal: () => terminal,
    createDom: (): RegistryDom => ({ className: "", parentElement: null, remove() {} }),
    createFitAddon: () => ({ proposeDimensions: () => {
      if (!available) throw new Error("render dimensions unavailable");
      return { cols: 100, rows: 30 };
    } }),
  });
  const entry = registry.acquire("view");
  const onFit = vi.fn();
  if (hasHandler) entry.setFitHandler(onFit);
  try {
    expect(() => entry.mount({ appendChild() {} })).not.toThrow();
    expect(entry.measure()).toBeNull();
    expect(onFit).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();

    available = true;
    expect(entry.measure()).toEqual({ cols: 100, rows: 30 });
    entry.refit();
    if (hasHandler) expect(onFit).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 30 }));
    else expect(resize).toHaveBeenCalledWith(100, 30);
  } finally {
    registry.disposeAll();
  }
});
