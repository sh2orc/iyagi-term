import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf, type SplitNode } from "./splitTree";

it("reports a read-only sibling while delivering a synchronized paste to the others", () => {
  const initial = useWorkbenchStore.getState();
  const pane = (id: string, readOnly = false): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `work-${id}`,
    title: id, cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, readOnly,
  });
  const root: SplitNode = {
    kind: "split", id: "outer", axis: "row", ratio: 0.5,
    first: makeLeaf("a", "view-a", "session-a"),
    second: { kind: "split", id: "inner", axis: "row", ratio: 0.5,
      first: makeLeaf("b", "view-b", "session-b"), second: makeLeaf("c", "view-c", "session-c") },
  };
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab", title: "work", root }], activeTabId: "tab",
    panes: { a: pane("a"), b: pane("b"), c: pane("c", true) }, broadcastInput: true,
  });
  const registry = new TerminalRegistry({
    createTerminal: () => ({} as TerminalLike),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  const controller = new SessionController({ client: {} as DaemonClient, registry, platform: "darwin" });
  const internals = controller as unknown as {
    pipelines: Map<string, unknown>;
    sendPaste(text: string, leafId: string): void;
  };
  const origin = vi.fn(async (_text: string, _options?: unknown) => true);
  const healthy = vi.fn(async (_text: string, _options?: unknown) => true);
  const readOnly = vi.fn(async (_text: string, _options?: unknown) => true);
  const canAccept = vi.fn(() => true);
  internals.pipelines.set("view-a", { canAcceptLargeInput: canAccept, sendLargeInput: origin });
  internals.pipelines.set("view-b", { sendLargeInput: healthy });
  internals.pipelines.set("view-c", { sendLargeInput: readOnly });
  const toast = vi.spyOn(controller, "toast");

  try {
    internals.sendPaste("first", "a");
    internals.sendPaste("second", "a");
    expect(origin).toHaveBeenCalledTimes(2);
    expect(healthy.mock.calls.map(call => call[0])).toEqual(["first", "second"]);
    expect(readOnly).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));

    useWorkbenchStore.setState(state => ({ panes: { ...state.panes, c: { ...state.panes.c, readOnly: false } } }));
    internals.sendPaste("recovered", "a");
    expect(readOnly).toHaveBeenCalledOnce();
    useWorkbenchStore.setState(state => ({ panes: { ...state.panes, c: { ...state.panes.c, readOnly: true } } }));
    internals.sendPaste("failed-again", "a");
    expect(toast).toHaveBeenCalledTimes(2);

    canAccept.mockReturnValue(false);
    internals.sendPaste("rejected-origin", "a");
    expect(healthy).toHaveBeenCalledTimes(4);
    expect(readOnly).toHaveBeenCalledOnce();
  } finally {
    internals.pipelines.clear();
    controller.dispose();
    useWorkbenchStore.setState({
      tabs: initial.tabs, panes: initial.panes, activeTabId: initial.activeTabId, broadcastInput: initial.broadcastInput,
    });
  }
});
