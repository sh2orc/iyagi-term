import { afterEach, expect, it } from "vitest";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { handoffSource, sourceStillOpen } from "./handoff";

const initialPanes = useWorkbenchStore.getState().panes;

afterEach(() => useWorkbenchStore.setState({ panes: initialPanes }));

it("rejects a handoff when the same pane identity now belongs to another host", () => {
  const pane: PaneMeta = {
    leafId: "pane-1", viewId: "view-1", sessionId: "session-1", workloadId: "work-1",
    hostId: "remote-a", title: "terminal", cwd: "/work", phase: "live", error: null,
    usage: null, flowBlocked: false,
    agent: { agent: "codex", pid: 42, detected_at_ms: 1, session_id: "conversation-1" },
  };
  useWorkbenchStore.setState({ panes: { "pane-1": pane } });
  const source = handoffSource(pane)!;
  expect(sourceStillOpen(source)).toBe(true);

  useWorkbenchStore.setState({ panes: { "pane-1": { ...pane, hostId: "remote-b" } } });
  expect(sourceStillOpen(source)).toBe(false);

  const local = { ...pane, hostId: undefined };
  useWorkbenchStore.setState({ panes: { "pane-1": local } });
  const localSource = handoffSource(local)!;
  useWorkbenchStore.setState({ panes: { "pane-1": { ...local, hostId: "local" } } });
  expect(sourceStillOpen(localSource)).toBe(true);
  expect(sourceStillOpen(source)).toBe(false);
});
