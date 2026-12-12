import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadHostSummaries, startSummarySync, summaryFor, summarySendGuard, useSummaryStore } from "./summaryStore";
import type { DaemonClient, DaemonEventListener } from "../daemon/client";
import { useNotificationStore } from "../notifications/notificationStore";
import type { SummaryRecord } from "../../generated/SummaryRecord";

function record(sessionId = "session"): SummaryRecord {
  return {
    session_id: sessionId, enabled: true, status: "working", summary: "working", needs_attention: false,
    suggested_input: "echo safe", source_seq: "4", updated_at_ms: 10, stale: false,
  };
}

describe("summary store", () => {
  beforeEach(() => useSummaryStore.setState({ records: {}, observedOutput: {}, openHostId: null }));
  afterEach(() => vi.useRealTimers());

  it("keeps identical session ids separate by host and loads typed RPC results", async () => {
    const client = { summaryList: async () => ({ items: [record()] }) } as DaemonClient;
    await loadHostSummaries(client, "host-a", ["session"]);
    await loadHostSummaries(client, "host-b", ["session"]);
    expect(summaryFor("host-a", "session")?.source_seq).toBe("4");
    expect(summaryFor("host-b", "session")?.source_seq).toBe("4");
    expect(Object.keys(useSummaryStore.getState().records).sort()).toEqual(["host-a:session", "host-b:session"]);
  });

  it("marks a cached draft stale when its session emits new output", async () => {
    let listener: DaemonEventListener | undefined;
    const client = {
      summaryList: async () => ({ items: [record()] }),
      events: { subscribe: (next: DaemonEventListener) => { listener = next; return { dispose: () => { listener = undefined; } }; } },
    } as DaemonClient;
    await loadHostSummaries(client, "local", ["session"]);
    const stop = startSummarySync(client);
    listener?.({ kind: "session.output", payload: { session_id: "session", seq: "3", kind: "output" } as never });
    expect(summaryFor("local", "session")?.stale).toBe(false);
    listener?.({ kind: "session.output", payload: { session_id: "session", seq: "5", kind: "resize" } as never });
    expect(summaryFor("local", "session")?.stale).toBe(false);
    listener?.({ kind: "session.output", payload: { session_id: "session", seq: "5", kind: "output" } as never });
    expect(summaryFor("local", "session")?.stale).toBe(true);
    useSummaryStore.getState().upsert("local", record());
    expect(summaryFor("local", "session")?.stale).toBe(true);
    stop();
  });

  it("refreshes stale status for an unattached session", async () => {
    vi.useFakeTimers();
    const client = {
      summaryList: vi.fn(async () => ({ items: [{ ...record(), stale: true }] })),
      events: { subscribe: () => ({ dispose: () => undefined }) },
    } as unknown as DaemonClient;
    useSummaryStore.getState().upsert("local", record());
    const stop = startSummarySync(client);
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.summaryList).toHaveBeenCalled();
    expect(summaryFor("local", "session")?.stale).toBe(true);
    stop();
  });

  it("asks for attention once per summary, not again for each later round that fails", () => {
    const notify = Object.assign(vi.fn(), { permission: "granted" });
    vi.stubGlobal("Notification", notify);
    let listener: DaemonEventListener | undefined;
    const client = {
      events: { subscribe: (next: DaemonEventListener) => { listener = next; return { dispose: () => undefined }; } },
    } as unknown as DaemonClient;
    const stop = startSummarySync(client);
    const update = (next: SummaryRecord) => listener?.({ kind: "summary.updated", payload: { record: next } });
    const waiting: SummaryRecord = { ...record(), needs_attention: true, summary: "continue?" };
    try {
      update(waiting);
      expect(notify).toHaveBeenCalledTimes(1);
      update({ ...waiting, status: "error", error: "hourly summary call limit reached" });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(summaryFor("local", "session")?.error).toBe("hourly summary call limit reached");
      update({ ...waiting, updated_at_ms: 20 });
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      vi.unstubAllGlobals();
      useNotificationStore.getState().clear();
    }
  });

  it("marks an updated draft stale without losing the draft", () => {
    const current = record();
    useSummaryStore.getState().upsert("host-a", current);
    useSummaryStore.getState().upsert("host-a", { ...current, stale: true });
    expect(summaryFor("host-a", "session")).toMatchObject({ stale: true, suggested_input: "echo safe" });
  });

  it("invalidates an approved stale draft when more output arrives", () => {
    useSummaryStore.getState().upsert("host-a", { ...record(), stale: true });
    useSummaryStore.getState().observeOutput("host-a", "session", "5");
    const guard = summarySendGuard("host-a", "session");
    expect(guard()).toBe(true);
    useSummaryStore.getState().observeOutput("host-a", "session", "6");
    expect(guard()).toBe(false);
  });
});
