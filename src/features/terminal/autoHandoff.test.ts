// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useNotificationStore } from "../notifications/notificationStore";
import { syncHandoffs, useHandoffRules, watchHandoffs } from "./autoHandoff";
import type { HandoffRule, HandoffRuleAction } from "../daemon/client";
import type { SessionController } from "./sessionController";

afterEach(() => {
  useHandoffRules.setState({ rules: {} });
  useNotificationStore.getState().clear();
  useWorkbenchStore.setState({ panes: {}, queueDrawerOpen: false });
  vi.restoreAllMocks();
});
const reservation: HandoffRule = { source_id: "original", request_id: "one", status: "armed", provider: "kimi" };
const targetPane: PaneMeta = {
  leafId: "target", viewId: "view", sessionId: "new", workloadId: "work", title: "Kimi",
  cwd: null, phase: "replaying", error: null, usage: null, flowBlocked: false,
};

it("coalesces focus events during a slow list and then discovers a new reservation", async () => {
  let finishFirst!: (rows: HandoffRule[]) => void;
  const review: HandoffRule = { ...reservation, status: "review" };
  const handoffRules = vi.fn()
    .mockImplementationOnce(() => new Promise<HandoffRule[]>(resolve => { finishFirst = resolve; }))
    .mockResolvedValue([review]);
  const controller = { handoffRules, attachSessionAt: vi.fn(), toast: vi.fn() };
  const stop = watchHandoffs(controller as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    expect(handoffRules).toHaveBeenCalledTimes(1);
    finishFirst([]);
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(useHandoffRules.getState().rules.original).toEqual(review));
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true);
  } finally { stop(); }
});

it("does not run a queued focus refresh after the watcher is stopped", async () => {
  let finish!: (rows: HandoffRule[]) => void;
  const handoffRules = vi.fn(() => new Promise<HandoffRule[]>(resolve => { finish = resolve; }));
  const stop = watchHandoffs({ handoffRules } as unknown as SessionController);
  await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(1));
  window.dispatchEvent(new Event("focus"));
  stop();
  finish([]);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  expect(handoffRules).toHaveBeenCalledTimes(1);
});

it("restores an offline reservation and attaches its completed session on a later app start", async () => {
  let rows = [reservation];
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => {
    if (action.action === "ack") rows = [];
    return rows;
  });
  const controller = { handoffRules, attachSessionAt: vi.fn(() => {
    useWorkbenchStore.setState({ panes: { target: targetPane } });
    return true;
  }), toast: vi.fn() };
  let stop = watchHandoffs(controller as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useHandoffRules.getState().rules.original).toEqual(reservation));
    stop();
    rows = [{ ...reservation, status: "completed", session_id: "new", workload_id: "work" }];
    stop = watchHandoffs(controller as unknown as SessionController);
    await vi.waitFor(() => expect(controller.attachSessionAt).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(3));
    expect(useHandoffRules.getState().rules.original).toEqual(rows[0]);
    useWorkbenchStore.getState().panePhase("target", "live");
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith({ action: "ack", source_id: "original", request_id: "one" }));
    expect(controller.attachSessionAt).toHaveBeenCalledTimes(1);
    expect(controller.attachSessionAt).toHaveBeenCalledWith("new", "work", expect.objectContaining({ kind: "new-tab" }));
    expect(useHandoffRules.getState().rules).toEqual({});
  } finally { stop(); }
});

it("keeps a completed handoff available when tab placement fails, then acknowledges the recovered terminal", async () => {
  const row: HandoffRule = { ...reservation, status: "completed", session_id: "new", workload_id: "work" };
  const ack = { action: "ack", source_id: row.source_id, request_id: row.request_id };
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => action.action === "ack" ? [] : [row]);
  const controller = { handoffRules, attachSessionAt: vi.fn(() => false), toast: vi.fn() };
  const stop = watchHandoffs(controller as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true));
    useWorkbenchStore.getState().toggleQueueDrawer(false);
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(2));
    expect(controller.attachSessionAt).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(false);
    expect(handoffRules).not.toHaveBeenCalledWith(ack);
    expect(useHandoffRules.getState().rules.original).toEqual(row);
    useWorkbenchStore.setState({ panes: { target: { ...targetPane, phase: "exited" } } });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith(ack));
    expect(useHandoffRules.getState().rules).toEqual({});
  } finally { stop(); }
});

it("retains the later cancellation when a list request is still in flight", async () => {
  let resolve!: (rows: HandoffRule[]) => void;
  const list = syncHandoffs(() => new Promise(r => { resolve = r; }));
  const cancel = syncHandoffs(async () => []);
  await Promise.resolve();
  resolve([reservation]);
  await Promise.all([list, cancel]);
  expect(useHandoffRules.getState().rules).toEqual({});
});

it("only notifies subscribers when a reservation changes and keeps other rows stable", async () => {
  const other: HandoffRule = { ...reservation, source_id: "other", request_id: "two" };
  await syncHandoffs(async () => [reservation, other]);
  const notify = vi.fn();
  const unsubscribe = useHandoffRules.subscribe(notify);
  try {
    await syncHandoffs(async () => [{ ...other }, { ...reservation }]);
    expect(notify).not.toHaveBeenCalled();
    await syncHandoffs(async () => [{ ...other }, { ...reservation, status: "review" }]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(useHandoffRules.getState().rules.other).toBe(other);
    await syncHandoffs(async () => [other]);
    expect(useHandoffRules.getState().rules.original).toBeUndefined();
  } finally { unsubscribe(); }
});

it("retries a failed acknowledgement without repeating the toast or delaying another terminal", async () => {
  const failed: HandoffRule = {
    ...reservation, status: "failed", provider: "codex", cwd: "/projects/parser", error: "target unavailable",
  };
  const ready: HandoffRule = {
    ...reservation, source_id: "other", request_id: "two", status: "completed", session_id: "new", workload_id: "work",
  };
  let rows = [failed, ready];
  let offline = true;
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => {
    if (action.action === "ack") {
      if (offline && action.request_id === failed.request_id) throw new Error("disconnected");
      rows = rows.filter(row => row.request_id !== action.request_id);
    }
    return rows;
  });
  useWorkbenchStore.setState({ panes: { target: { ...targetPane, phase: "live" } } });
  const controller = { handoffRules, attachSessionAt: vi.fn(), toast: vi.fn() };
  const stop = watchHandoffs(controller as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useHandoffRules.getState().rules).toEqual({ original: failed }));
    expect(controller.attachSessionAt).not.toHaveBeenCalled();
    offline = false;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(useHandoffRules.getState().rules).toEqual({}));
    expect(controller.toast).toHaveBeenCalledTimes(1);
    expect(useNotificationStore.getState().items).toMatchObject([{
      kind: "handoff", sessionId: failed.source_id, detail: failed.error, acknowledged: false,
      title: t("handoff.failedTo", { source: "/projects/parser", target: "Codex" }),
    }]);
  } finally { stop(); }
});

it("keeps the read failure on watcher restart and records a subsequent failure in the same terminal", async () => {
  let failed: HandoffRule = { ...reservation, provider: "codex", status: "failed" };
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => {
    if (action.action === "ack") throw new Error("disconnected");
    return [failed];
  });
  useWorkbenchStore.setState({ panes: {
    source: { ...targetPane, sessionId: failed.source_id, terminalTitle: "Importer", phase: "live" },
  } });
  const controller = { handoffRules, toast: vi.fn() };
  let stop = watchHandoffs(controller as unknown as SessionController);
  try {
    const ack = { action: "ack", source_id: failed.source_id, request_id: failed.request_id };
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith(ack));
    const [first] = useNotificationStore.getState().items;
    expect(first).toMatchObject({
      title: t("handoff.failedTo", { source: "Importer", target: "Codex" }),
      detail: t("handoff.autoUnavailable"),
    });
    stop();
    useNotificationStore.getState().acknowledge(first.id);
    handoffRules.mockClear();
    stop = watchHandoffs(controller as unknown as SessionController);
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith(ack));
    expect(controller.toast).toHaveBeenCalledTimes(1);
    expect(useNotificationStore.getState().items).toEqual([{ ...first, acknowledged: true }]);

    failed = { ...failed, request_id: "another", error: "source agent changed" };
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(useNotificationStore.getState().items).toHaveLength(2));
    expect(useNotificationStore.getState().items[0]).toMatchObject({ detail: failed.error, acknowledged: false });
  } finally { stop(); }
});

it.each(["review", "interrupted"] as const)("keeps %s visible until the user decides", async status => {
  const review = { ...reservation, status, cwd: "/workspace" };
  const handoffRules = vi.fn(async () => [review]);
  const attachSessionAt = vi.fn();
  useWorkbenchStore.getState().toggleQueueDrawer(false);
  const stop = watchHandoffs({ handoffRules, attachSessionAt } as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true));
    useWorkbenchStore.getState().toggleQueueDrawer(false);
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(2));
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(false);
    expect(useHandoffRules.getState().rules.original).toEqual(review);
    expect(attachSessionAt).not.toHaveBeenCalled();
  } finally { stop(); }
});
