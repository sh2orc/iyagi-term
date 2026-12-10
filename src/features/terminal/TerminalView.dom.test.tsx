import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { usePreferences } from "../../store/preferences";
import type { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { TerminalView } from "./TerminalView";

let host: HTMLDivElement;
let root: Root;
let selection = "";
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  selection = "stale terminal selection";
  writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  usePreferences.getState().setCopyOnSelect(true);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePreferences.getState().resetPreference("copyOnSelect");
  vi.unstubAllGlobals();
});

it("pane을 해제한 뒤의 mouseup에서는 오래된 터미널 선택을 복사하지 않는다", () => {
  const terminal = {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => selection !== "",
    getSelection: () => selection,
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
    options: { fontSize: 13 },
  } satisfies TerminalLike;
  const registry = new TerminalRegistry({
    createTerminal: () => terminal,
    createDom: () => document.createElement("div"),
  });
  const controller = { registry, toast: vi.fn() } as unknown as SessionController;
  act(() => root.render(
    <ControllerContext.Provider value={controller}>
      <TerminalView viewId="view-1" />
    </ControllerContext.Provider>,
  ));

  act(() => {
    host.querySelector(".terminal-view")!.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
  });
  act(() => root.unmount());
  window.dispatchEvent(new MouseEvent("mouseup"));

  expect(writeText).not.toHaveBeenCalled();
  registry.disposeAll();
});
