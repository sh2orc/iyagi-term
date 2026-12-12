import { expect, it, vi } from "vitest";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

it("fits each pane once with the final font when family and size change together", () => {
  const terminals: TerminalLike[] = [];
  const registry = new TerminalRegistry({
    createTerminal: () => {
      const terminal: TerminalLike = {
        open() {}, write() {}, resize() {}, dispose() {},
        onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
        attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
        options: { fontSize: 20, fontFamily: "old" },
      };
      terminals.push(terminal);
      return terminal;
    },
    createDom: (): RegistryDom => ({ className: "", parentElement: null, remove() {} }),
    createFitAddon: () => {
      const terminal = terminals[terminals.length - 1];
      return { proposeDimensions: () => ({ cols: terminal.options?.fontSize === 13 ? 100 : 65, rows: 24 }) };
    },
  });
  const fits = [vi.fn(), vi.fn()];
  try {
    for (const [index, id] of ["a", "b"].entries()) {
      const entry = registry.acquire(id);
      entry.setFitHandler(fits[index]);
      entry.mount({ appendChild() {} });
      fits[index].mockClear();
    }

    registry.applyGlobalPreferences({ theme: null, fontFamily: "new", fontSize: 13 });
    for (const fit of fits) {
      expect(fit).toHaveBeenCalledTimes(1);
      expect(fit).toHaveBeenCalledWith(expect.objectContaining({ cols: 100, rows: 24 }));
    }
    expect(terminals.map((terminal) => terminal.options?.fontFamily)).toEqual(["new", "new"]);

    fits.forEach((fit) => fit.mockClear());
    registry.applyGlobalPreferences({ theme: null, fontFamily: "another", fontSize: 13 });
    fits.forEach((fit) => expect(fit).toHaveBeenCalledTimes(1));

    fits.forEach((fit) => fit.mockClear());
    registry.applyGlobalPreferences({ theme: null, fontFamily: "another", fontSize: 15 });
    fits.forEach((fit) => {
      expect(fit).toHaveBeenCalledTimes(1);
      expect(fit).toHaveBeenCalledWith(expect.objectContaining({ cols: 65, rows: 24 }));
    });
    fits.forEach((fit) => fit.mockClear());
    registry.applyGlobalPreferences({ theme: null, fontFamily: "another", fontSize: 15 });
    fits.forEach((fit) => expect(fit).not.toHaveBeenCalled());
  } finally {
    registry.disposeAll();
  }
});
