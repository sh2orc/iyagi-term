import { afterEach, expect, it } from "vitest";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { handoffSource, sourceStillOpen } from "./handoff";

const savedPanes = useWorkbenchStore.getState().panes;
afterEach(() => useWorkbenchStore.setState({ panes: savedPanes }));

it.each(["view", "workload"] as const)("rejects a handoff after the source %s changes during an async read", async (changed) => {
  const pane: PaneMeta = {
    leafId: "leaf", viewId: "old-view", sessionId: "session", workloadId: "old-workload",
    hostId: "remote", title: "terminal", cwd: "/work", phase: "live", error: null,
    usage: null, flowBlocked: false,
    agent: { agent: "codex", pid: 42, detected_at_ms: 1, session_id: "conversation" },
  };
  useWorkbenchStore.setState({ panes: { leaf: pane } });
  const source = handoffSource(pane)!;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const sourceAfterRead = pending.then(() => sourceStillOpen(source));
  expect(sourceStillOpen(source)).toBe(true);

  useWorkbenchStore.setState({ panes: { leaf: {
    ...pane, ...(changed === "view" ? { viewId: "new-view" } : { workloadId: "new-workload" }),
  } } });
  finish();
  expect(await sourceAfterRead).toBe(false);
});
