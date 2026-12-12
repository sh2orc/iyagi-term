import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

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
