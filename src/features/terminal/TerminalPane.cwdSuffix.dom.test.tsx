import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { SessionController } from "./sessionController";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

it("copies the path shown when the menu opened and refreshes it on the next opening", async () => {
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pane: PaneMeta = {
    leafId: "pane", viewId: "view", sessionId: null, workloadId: null, title: "shell", cwd: "/work/첫 폴더",
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const writeText = vi.fn().mockRejectedValueOnce(new DOMException("denied", "NotAllowedError")).mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const toast = vi.fn();
  const controller = {
    copyText: SessionController.prototype.copyText, toast, paneHasSelection: () => false, paneFontSize: () => 13,
    paneMouseTrackingActive: () => false, paneHoveredLink: () => null, clearInterventionBadge: vi.fn(), focusPaneTerminal: vi.fn(),
  } as unknown as SessionController;
  const open = () => act(() => {
    host.querySelector(".terminal-pane")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
  });
  const copy = () => document.querySelector<HTMLButtonElement>('[data-id="copy-cwd"]')!;
  try {
    useWorkbenchStore.setState({ panes: { pane }, tabs: [], focusedLeafId: "pane" });
    act(() => root.render(<ControllerContext.Provider value={controller}><TerminalPane leafId="pane" /></ControllerContext.Provider>));
    open();
    await act(async () => vi.dynamicImportSettled());
    expect(copy().title).toBe(pane.cwd);
    await act(async () => copy().click());
    expect(toast).toHaveBeenLastCalledWith(t("terminal.contextMenu.copyFailed"));
    open();
    act(() => useWorkbenchStore.getState().paneCwd("pane", "/work/next"));
    await act(async () => copy().click());
    expect(writeText.mock.calls).toEqual([[pane.cwd], [pane.cwd]]);
    expect(toast).toHaveBeenLastCalledWith(t("terminal.contextMenu.copied"));
    open();
    expect(copy().title).toBe("/work/next");
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState(previous);
    vi.unstubAllGlobals();
  }
});

it("keeps roots and trailing separators with the final directory in the pane header", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pane: PaneMeta = {
    leafId: "pane", viewId: "view", sessionId: null, workloadId: null, title: "shell", cwd: "/",
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  try {
    act(() => {
      useWorkbenchStore.setState({ panes: { pane }, focusedLeafId: null, homeDir: null });
      root.render(<ControllerContext.Provider value={{} as SessionController}>
        <TerminalPane leafId="pane" />
      </ControllerContext.Provider>);
    });
    for (const [cwd, prefix, suffix] of [
      ["/", "", "/"],
      ["C:\\", "", "C:\\"],
      ["/work/project/", "/work/", "project/"],
      ["C:\\work\\project\\", "C:\\work\\", "project\\"],
    ]) {
      act(() => useWorkbenchStore.getState().paneCwd("pane", cwd));
      expect(host.querySelector(".pane-cwd")?.textContent).toBe(cwd);
      expect(host.querySelector(".pane-cwd-dir")?.textContent).toBe(prefix);
      expect(host.querySelector(".pane-cwd-base")?.textContent).toBe(suffix);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ panes: previous.panes, focusedLeafId: previous.focusedLeafId, homeDir: previous.homeDir });
    vi.unstubAllGlobals();
  }
});
