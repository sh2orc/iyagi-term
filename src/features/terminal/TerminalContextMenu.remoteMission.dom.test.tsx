import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { TerminalContextMenu } from "./TerminalContextMenu";

it("hides local mission creation for a remote pane while retaining cwd copy and local creation", () => {
  const previous = useWorkbenchStore.getState();
  const pane: PaneMeta = {
    leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: null,
    title: "shell", cwd: "/work/app/src", project: "/work/app", phase: "live",
    error: null, usage: null, flowBlocked: false,
  };
  const controller = {
    paneHasSelection: () => false,
    paneFontSize: () => 13,
  } as unknown as SessionController;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    useWorkbenchStore.setState({ panes: { leaf: pane }, tabs: [], missionProtocol: 1, modal: null, missionCreate: null });
    act(() => root.render(
      <ControllerContext.Provider value={controller}>
        <TerminalContextMenu leafId="leaf" anchor={{ x: 10, y: 10, link: null, cwd: pane.cwd, handoff: null }} onClose={vi.fn()} />
      </ControllerContext.Provider>,
    ));
    expect(document.querySelector('[data-id="new-mission-here"]')).toBeNull();
    expect(document.querySelector('[data-id="copy-cwd"]')?.getAttribute("title")).toBe("/work/app/src");

    act(() => useWorkbenchStore.setState({ panes: { leaf: { ...pane, hostId: "local" } } }));
    const create = document.querySelector<HTMLButtonElement>('[data-id="new-mission-here"]');
    expect(create?.getAttribute("title")).toBe("/work/app");
    act(() => create!.click());
    expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create", repositoryPath: "/work/app" });
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState({
      panes: previous.panes, tabs: previous.tabs, missionProtocol: previous.missionProtocol,
      modal: previous.modal, missionCreate: previous.missionCreate, focusedLeafId: previous.focusedLeafId,
      page: previous.page, settingsGroup: previous.settingsGroup, renamingTabId: previous.renamingTabId,
    });
    container.remove();
  }
});
