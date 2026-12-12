import { expect, it, vi } from "vitest";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

it("keeps the replacement terminal when an old view is disposed again", () => {
  const disposed = [vi.fn(), vi.fn()];
  let created = 0;
  const registry = new TerminalRegistry({
    createTerminal: (): TerminalLike => ({
      open() {}, write() {}, resize() {}, dispose: disposed[created++],
      onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
      attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
    }),
    createDom: (): RegistryDom => ({ className: "", parentElement: null, remove() {} }),
  });
  const visibility = vi.fn();
  registry.setVisibilityListener(visibility);
  try {
    const old = registry.acquire("view");
    old.mount({ appendChild() {} });
    old.dispose();
    const replacement = registry.acquire("view");
    expect(replacement).not.toBe(old);
    replacement.mount({ appendChild() {} });
    visibility.mockClear();

    old.unmount(); // React's cleanup may arrive after the replacement is visible
    old.mount({ appendChild() {} });
    old.dispose(); // a late cleanup for the former view
    expect(registry.get("view")).toBe(replacement);
    expect(registry.liveCount).toBe(1);
    expect(visibility).not.toHaveBeenCalled();
    expect(disposed[0]).toHaveBeenCalledTimes(1);
    expect(disposed[1]).not.toHaveBeenCalled();
  } finally {
    registry.disposeAll();
  }
  expect(disposed[1]).toHaveBeenCalledTimes(1);
});
