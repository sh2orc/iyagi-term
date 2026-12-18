// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { HandoffRule, HandoffRuleAction } from "../daemon/client";
import { syncHandoffs, useHandoffRules, watchHandoffs } from "./autoHandoff";
import type { SessionController } from "./sessionController";

it("앞선 인계 확인을 기다리는 동안 재연결된 터미널은 재생이 끝나야 확인한다", async () => {
  const a: HandoffRule = { source_id: "a", request_id: "first", status: "completed", provider: "kimi", session_id: "session-a" };
  const b: HandoffRule = { ...a, source_id: "b", request_id: "second", session_id: "session-b" };
  const pane: PaneMeta = {
    leafId: "a", viewId: "view-a", sessionId: "session-a", workloadId: "work-a",
    title: "Kimi", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ panes: {
    a: pane, b: { ...pane, leafId: "b", viewId: "view-b", sessionId: "session-b", workloadId: "work-b" },
  } });
  let finish!: (rows: HandoffRule[]) => void;
  let rows = [a, b];
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => {
    if (action.action !== "ack") return rows;
    if (action.source_id === "a") return new Promise<HandoffRule[]>(resolve => { finish = resolve; });
    return [];
  });
  const ack = { action: "ack", source_id: "b", request_id: "second" };
  const stop = watchHandoffs({ handoffRules } as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(finish).toBeDefined());
    useWorkbenchStore.getState().panePhase("b", "replaying");
    rows = [b];
    finish(rows);
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules.mock.calls.filter(([action]) => action.action === "list")).toHaveLength(2));
    expect(handoffRules).not.toHaveBeenCalledWith(ack);
    expect(useHandoffRules.getState().rules.b).toEqual(b);
    useWorkbenchStore.getState().panePhase("b", "live");
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith(ack));
    expect(useHandoffRules.getState().rules).toEqual({});
  } finally {
    stop();
    finish?.([]);
    await syncHandoffs(async () => []);
    useWorkbenchStore.setState({ panes: previous.panes, queueDrawerOpen: previous.queueDrawerOpen });
  }
});

it("opens other completed terminals before a slow acknowledgement and rechecks later receipts", async () => {
  const a: HandoffRule = { source_id: "a", request_id: "request-a", status: "completed", provider: "kimi", session_id: "session-a", workload_id: "work-a" };
  const b: HandoffRule = { source_id: "b", request_id: "request-b", status: "completed", provider: "kimi", session_id: "session-b", workload_id: "work-b" };
  const c: HandoffRule = { source_id: "c", request_id: "request-c", status: "completed", provider: "kimi", session_id: "session-c", workload_id: "work-c" };
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `work-${id}`,
    title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  });
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ panes: { a: pane("a"), c: pane("c") } });
  let finishAck!: (rows: HandoffRule[]) => void;
  const handoffRules = vi.fn((action: HandoffRuleAction): Promise<HandoffRule[]> => {
    if (action.action === "list") return Promise.resolve([a, b, c]);
    if (action.action === "ack" && action.source_id === "a") return new Promise(resolve => { finishAck = resolve; });
    return Promise.resolve([]);
  });
  const attachSessionAt = vi.fn(() => true);
  const stop = watchHandoffs({ handoffRules, attachSessionAt, toast: vi.fn() } as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith({ action: "ack", source_id: "a", request_id: "request-a" }));
    expect(attachSessionAt).toHaveBeenCalledWith("session-b", "work-b", expect.objectContaining({ kind: "new-tab" }));
    expect(handoffRules).not.toHaveBeenCalledWith({ action: "ack", source_id: "c", request_id: "request-c" });

    finishAck([b, { ...c, status: "review" }]);
    await vi.waitFor(() => expect(useHandoffRules.getState().rules.c?.status).toBe("review"));
    expect(handoffRules).not.toHaveBeenCalledWith({ action: "ack", source_id: "c", request_id: "request-c" });
  } finally {
    stop();
    finishAck?.([]);
    await syncHandoffs(async () => []);
    useHandoffRules.setState({ rules: {} });
    useWorkbenchStore.setState({ panes: previous.panes, queueDrawerOpen: previous.queueDrawerOpen });
  }
});
