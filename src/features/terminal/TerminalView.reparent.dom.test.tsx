import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { TerminalView } from "./TerminalView";

it("keeps a terminal mounted in its new host when the old host cleans up", () => {
  const disposed = vi.fn();
  const terminal: TerminalLike = {
    open() {}, write() {}, resize() {}, dispose: disposed,
    onData: () => ({ dispose() {} }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
  };
  const registry = new TerminalRegistry({
    createTerminal: () => terminal,
    createDom: () => document.createElement("div"),
  });
  const controller = { registry, toast: vi.fn() } as unknown as SessionController;
  const firstHost = document.createElement("div");
  const secondHost = document.createElement("div");
  document.body.append(firstHost, secondHost);
  const first = createRoot(firstHost);
  const second = createRoot(secondHost);
  const visibility = vi.fn();
  registry.setVisibilityListener(visibility);
  const view = <ControllerContext.Provider value={controller}><TerminalView viewId="view" /></ControllerContext.Provider>;
  try {
    act(() => first.render(view));
    const terminalDom = firstHost.querySelector(".terminal-view")!.firstElementChild;
    expect(terminalDom).not.toBeNull();
    act(() => second.render(view));
    expect(secondHost.querySelector(".terminal-view")!.firstElementChild).toBe(terminalDom);
    visibility.mockClear();

    act(() => first.unmount());
    expect(secondHost.querySelector(".terminal-view")!.firstElementChild).toBe(terminalDom);
    expect(visibility).not.toHaveBeenCalled();
    expect(disposed).not.toHaveBeenCalled();

    act(() => second.unmount());
    expect(terminalDom?.parentElement).toBeNull();
    expect(visibility).toHaveBeenCalledWith("view", false);
  } finally {
    registry.disposeAll();
    firstHost.remove();
    secondHost.remove();
  }
});
