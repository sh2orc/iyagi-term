import { afterEach, expect, it } from "vitest";
import { useWorkbenchStore, type PaneMeta } from "./workbenchStore";

const initialState = useWorkbenchStore.getState();

afterEach(() => useWorkbenchStore.setState({ panes: initialState.panes, tabs: initialState.tabs }));

it("does not carry an old exit reason into a replacement session", () => {
  const exit = { code: 137, reason: "oom", detail: "previous workload" };
  const pane: PaneMeta = {
    leafId: "leaf-1", viewId: "view-1", sessionId: "session-old", workloadId: "work-old",
    title: "terminal", cwd: "/work", phase: "exited", error: null, usage: null,
    flowBlocked: false, exit,
  };
  useWorkbenchStore.setState({ panes: { "leaf-1": pane }, tabs: [] });

  useWorkbenchStore.getState().paneSessionAssigned("leaf-1", "session-old", "work-old");
  expect(useWorkbenchStore.getState().panes["leaf-1"].exit).toEqual(exit);

  useWorkbenchStore.getState().paneSessionAssigned("leaf-1", "session-new", "work-new");
  useWorkbenchStore.getState().panePhase("leaf-1", "exited");
  expect(useWorkbenchStore.getState().panes["leaf-1"].exit).toBeNull();
});
