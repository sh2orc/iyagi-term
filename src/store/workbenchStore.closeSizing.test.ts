import { afterEach, expect, it } from "vitest";
import { findSplit, makeLeaf, type SplitNode } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta } from "./workbenchStore";

const initial = useWorkbenchStore.getState();
afterEach(() => useWorkbenchStore.setState({
  tabs: initial.tabs, panes: initial.panes, activeTabId: initial.activeTabId, focusedLeafId: initial.focusedLeafId,
}));

it("keeps unrelated pane sizes when another pane closes", () => {
  const leaf = (id: string) => makeLeaf(id, `view-${id}`, `session-${id}`);
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `work-${id}`,
    title: id, cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
  });
  const unrelated: SplitNode = { kind: "split", id: "other", axis: "column", ratio: 0.3, first: leaf("c"), second: leaf("d") };
  const root: SplitNode = {
    kind: "split", id: "outer", axis: "row", ratio: 0.65,
    first: { kind: "split", id: "source", axis: "row", ratio: 0.5, first: leaf("a"), second: leaf("b") },
    second: unrelated,
  };
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab", title: "work", root }],
    panes: { a: pane("a"), b: pane("b"), c: pane("c"), d: pane("d") },
    activeTabId: "tab", focusedLeafId: "b",
  });

  useWorkbenchStore.getState().applyClose("a");

  const state = useWorkbenchStore.getState();
  const tab = state.tabs[0];
  if (tab.kind !== "terminal") throw new Error("terminal tab missing");
  const outer = findSplit(tab.root, "outer");
  expect(outer?.kind === "split" ? outer.ratio : null).toBe(0.5);
  expect(findSplit(tab.root, "other")).toBe(unrelated);
  expect(state.focusedLeafId).toBe("b");
  expect(state.panes.a).toBeUndefined();

  const crossAxis: SplitNode = {
    kind: "split", id: "outer", axis: "row", ratio: 0.65,
    first: { kind: "split", id: "source", axis: "column", ratio: 0.4, first: leaf("a"), second: leaf("b") },
    second: unrelated,
  };
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab", title: "work", root: crossAxis }],
    panes: { a: pane("a"), b: pane("b"), c: pane("c"), d: pane("d") },
    activeTabId: "tab", focusedLeafId: "b",
  });
  useWorkbenchStore.getState().applyClose("a");
  const nextTab = useWorkbenchStore.getState().tabs[0];
  if (nextTab.kind !== "terminal") throw new Error("terminal tab missing");
  const unchangedOuter = findSplit(nextTab.root, "outer");
  expect(unchangedOuter?.kind === "split" ? unchangedOuter.ratio : null).toBe(0.65);
  expect(findSplit(nextTab.root, "other")).toBe(unrelated);
});
