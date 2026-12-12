import { expect, it } from "vitest";
import { decodeWorkspace, decodeWorkspaceV1 } from "./workspaceStorage";

const leaf = (id: string) => ({ kind: "leaf", id, view_id: `view-${id}`, session_id: `session-${id}` });
const pane = (id: string, viewId: string) => ({
  viewId, sessionId: `session-${id}`, workloadId: `workload-${id}`, title: id, cwd: null,
});

it("quarantines duplicate view IDs and rolls back IDs from a rejected tab", () => {
  const raw = JSON.stringify({
    version: 3,
    tabs: [
      { kind: "terminal", id: "bad", title: "Bad", root: { kind: "split", id: "split", axis: "row", ratio: 0.5, first: leaf("a"), second: leaf("b") } },
      { kind: "terminal", id: "good", title: "Good", root: leaf("c") },
      { kind: "terminal", id: "duplicate", title: "Duplicate", root: leaf("d") },
      { kind: "terminal", id: "other", title: "Other", root: leaf("e") },
    ],
    panes: { a: pane("a", "shared"), b: pane("b", "shared"), c: pane("c", "shared"), d: pane("d", "shared"), e: pane("e", "independent") },
    activeTabId: "good", focusedLeafId: "c",
  });
  const restored = decodeWorkspace(raw)!;
  expect(restored.tabs.map((tab) => tab.id)).toEqual(["good", "other"]);
  expect(Object.keys(restored.panes).sort()).toEqual(["c", "e"]);
  expect(restored.panes.c.viewId).toBe("shared");
  expect(restored.focusedLeafId).toBe("c");
});

it("rejects a legacy workspace with two panes sharing a view", () => {
  const raw = JSON.stringify({
    version: 1,
    tabs: [{ id: "tab", title: "Tab", root: { kind: "split", id: "split", axis: "row", ratio: 0.5, first: leaf("a"), second: leaf("b") } }],
    panes: { a: pane("a", "shared"), b: pane("b", "shared") },
  });
  expect(decodeWorkspaceV1(raw)).toBeNull();
});
