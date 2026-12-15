import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadHostSummaries, refreshSummary, startSummarySync, summaryFor, summarySendGuard, useSummaryStore } from "./summaryStore";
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
  beforeEach(() => useSummaryStore.getState().reset());
  afterEach(() => vi.useRealTimers());

  it("keeps identical session ids separate by host and loads typed RPC results", async () => {
    const client = { summaryList: async () => ({ items: [record()] }) } as DaemonClient;
    await loadHostSummaries(client, "host-a", ["session"]);
    await loadHostSummaries(client, "host-b", ["session"]);
    expect(summaryFor("host-a", "session")?.source_seq).toBe("4");
    expect(summaryFor("host-b", "session")?.source_seq).toBe("4");
    expect(Object.keys(useSummaryStore.getState().records).sort()).toEqual(["host-a:session", "host-b:session"]);
  });

  it("invalidates even a first read on session removal without blocking another host or a later read", async () => {
    const client = { summaryList: async () => ({ items: [record()] }) } as DaemonClient;
    const first = refreshSummary(client, "host-a", "session");
    const other = loadHostSummaries(client, "host-b", ["session"]);
    useSummaryStore.getState().forget("host-a", "session");
    await expect(first).rejects.toThrow("summary unavailable");
    await other;
    expect(summaryFor("host-a", "session")).toBeNull();
    expect(summaryFor("host-b", "session")).toEqual(record());
    await expect(refreshSummary(client, "host-a", "session")).resolves.toEqual(record());
  });

  it("keeps a concurrent change without losing stale output or a newer summary", async () => {
    const store = useSummaryStore.getState();
    store.upsert("local", record());
    const old = { ...record(), stale: true };
    const latest = { ...record(), updated_at_ms: 20, source_seq: "8", summary: "complete" };
    const client = { summaryList: vi.fn().mockResolvedValueOnce({ items: [old] })
      .mockResolvedValueOnce({ items: [latest] }) } as unknown as DaemonClient;
    const read = refreshSummary(client, "local", "session");
    store.upsert("local", { ...record(), enabled: false });
    await expect(read).resolves.toMatchObject({ enabled: false, stale: true });
    const next = refreshSummary(client, "local", "session");
    store.upsert("local", record());
    await expect(next).resolves.toEqual(latest);
  });

  it.each([true, false])("prefers the later list request for the same summary (older resolves first: %s)", async olderFirst => {
    let finishOlder!: () => void;
    const older = new Promise(resolve => { finishOlder = () => resolve({ items: [record()] }); });
    const latest = { ...record(), enabled: false };
    const client = { summaryList: vi.fn().mockReturnValueOnce(older)
      .mockResolvedValueOnce({ items: [latest] }) } as unknown as DaemonClient;
    const first = loadHostSummaries(client, "local", ["session"]);
    if (olderFirst) finishOlder();
    const second = loadHostSummaries(client, "local", ["session"]);
    await second;
    if (!olderFirst) finishOlder();
    await first;
    expect(summaryFor("local", "session")).toEqual(latest);
  });

  it.each([true, false])("keeps the suggestion for newer output after a clock rollback (older resolves first: %s)", async olderFirst => {
    const old = { ...record(), source_seq: "9", updated_at_ms: 200, suggested_input: "echo old" };
    const latest = { ...record(), source_seq: "10", updated_at_ms: 100, suggested_input: "echo latest" };
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const client = { summaryList: async () => {
      await delayed;
      return { items: [old] };
    } } as DaemonClient;
    const read = loadHostSummaries(client, "local", ["session"]);
    if (!olderFirst) useSummaryStore.getState().upsert("local", latest);
    release();
    await read;
    if (olderFirst) useSummaryStore.getState().upsert("local", latest);
    expect(summaryFor("local", "session")).toEqual(latest);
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

  it("keeps subscribers quiet for output of a session without a summary", () => {
    const state = useSummaryStore.getState();
    const listener = vi.fn();
    const unsubscribe = useSummaryStore.subscribe(listener);
    try {
      for (const seq of ["1", "2", "3"]) state.observeOutput("local", "session", seq);
      expect(listener).not.toHaveBeenCalled();
      expect(useSummaryStore.getState()).toBe(state);
    } finally {
      unsubscribe();
    }
  });

  it("notifies only when observed output makes a live summary stale", () => {
    useSummaryStore.getState().upsert("local", record());
    const listener = vi.fn();
    const unsubscribe = useSummaryStore.subscribe(listener);
    try {
      useSummaryStore.getState().observeOutput("local", "session", "3");
      expect(listener).not.toHaveBeenCalled();
      useSummaryStore.getState().observeOutput("local", "session", "5");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(summaryFor("local", "session")?.stale).toBe(true);
      useSummaryStore.getState().observeOutput("local", "session", "6");
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("marks a late summary stale when output observed before it arrived is newer", () => {
    useSummaryStore.getState().observeOutput("local", "session", "9");
    useSummaryStore.getState().upsert("local", record());
    expect(summaryFor("local", "session")?.stale).toBe(true);
  });

  it("keeps subscribers quiet while an unsummarized session streams output events", () => {
    let listener: DaemonEventListener | undefined;
    const client = {
      events: { subscribe: (next: DaemonEventListener) => { listener = next; return { dispose: () => { listener = undefined; } }; } },
    } as unknown as DaemonClient;
    const notified = vi.fn();
    const unsubscribe = useSummaryStore.subscribe(notified);
    const stop = startSummarySync(client);
    try {
      for (const seq of ["1", "2", "3"]) listener?.({ kind: "session.output", payload: { session_id: "session", seq, kind: "output" } as never });
      expect(notified).not.toHaveBeenCalled();
      expect(summaryFor("local", "session")).toBeNull();
    } finally {
      stop();
      unsubscribe();
    }
  });

  it("drops the summary and the observed output of a session that ended", () => {
    const store = useSummaryStore.getState();
    store.upsert("host-a", record());
    store.upsert("host-b", record());
    store.observeOutput("host-a", "session", "5");
    store.observeOutput("host-b", "session", "5");
    const guard = summarySendGuard("host-a", "session");
    store.forget("host-a", "session");
    expect(summaryFor("host-a", "session")).toBeNull();
    expect(summaryFor("host-b", "session")?.source_seq).toBe("4");
    expect(guard()).toBe(false);
    // 관찰 기록도 함께 사라진다 — 같은 요약이 다시 도착해도 그전 출력으로 낡게 되지 않는다.
    useSummaryStore.getState().upsert("host-a", record());
    expect(summaryFor("host-a", "session")?.stale).toBe(false);
    // 요약이 없던 세션을 잊는 것은 스토어를 건드리지 않는다.
    const state = useSummaryStore.getState();
    const notified = vi.fn();
    const unsubscribe = useSummaryStore.subscribe(notified);
    try {
      state.forget("host-a", "other");
      expect(notified).not.toHaveBeenCalled();
      expect(useSummaryStore.getState()).toBe(state);
    } finally {
      unsubscribe();
    }
  });
});
