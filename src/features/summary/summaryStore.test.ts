import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { loadHostSummaries, refreshSummary, runSummaryNow, startSummarySync, summaryFor, summarySendGuard, useSummaryStore } from "./summaryStore";
import type { HostClientManager } from "../bridge/hostClients";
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

  it("waits for the pending command suggestion when the panel is reopened", async () => {
    const store = useSummaryStore.getState();
    store.open("local");
    store.upsert("local", record());
    let finish!: (result: SummaryRecord) => void;
    const pending = new Promise<SummaryRecord>(resolve => { finish = resolve; });
    // The daemon returns the previous suggestion for concurrent runs.
    const summaryRunNow = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(record());
    const client = { summaryRunNow } as unknown as DaemonClient;
    const first = runSummaryNow(client, "local", "session");
    store.close();
    store.open("local");
    const reopened = runSummaryNow(client, "local", "session")
      .then(() => summaryFor("local", "session")?.suggested_input);
    await new Promise(resolve => setTimeout(resolve, 0));
    finish({ ...record(), updated_at_ms: 20, suggested_input: "echo new" });
    expect(await reopened).toBe("echo new");
    await first;
    expect(summaryRunNow).toHaveBeenCalledTimes(1);
  });

  it.each([
    { source_seq: "9223372036854775808" },
    { updated_at_ms: -1 }, { updated_at_ms: 10.5 }, { updated_at_ms: "20" },
    { updated_at_ms: undefined }, { updated_at_ms: Number.MAX_SAFE_INTEGER },
  ])("수동 요약의 잘못된 출처를 이벤트와 공유 응답에서 거부하고 다음 정상 제안을 받는다 (%o)", async fields => {
    let emit!: DaemonEventListener;
    const invalid = { ...record(), ...fields, suggested_input: "echo wrong" } as SummaryRecord;
    const fresh = { ...record(), source_seq: "5", suggested_input: "echo fresh" };
    const client = {
      events: { subscribe: (next: DaemonEventListener) => { emit = next; return { dispose() {} }; } },
      summaryRunNow: vi.fn().mockResolvedValueOnce(invalid).mockResolvedValueOnce(fresh),
    } as unknown as DaemonClient;
    const stop = startSummarySync(client);
    try {
      useSummaryStore.getState().upsert("local", record());
      const unchanged = summarySendGuard("local", "session");
      const run = () => runSummaryNow(client, "local", "session");
      const pending = Promise.allSettled([run(), run()]);
      emit({ kind: "summary.updated", payload: { record: invalid } });
      expect.soft(summaryFor("local", "session")).toEqual(record());
      expect.soft((await pending).map(result => result.status)).toEqual(["rejected", "rejected"]);
      expect.soft(unchanged()).toBe(true);
      await run();
      expect(summaryFor("local", "session")).toEqual(fresh);
    } finally {
      stop();
    }
  });

  it("수동 요약 응답이 다른 세션이면 공유 요청을 거부하고 두 세션의 제안을 보존한다", async () => {
    const store = useSummaryStore.getState();
    store.upsert("local", record());
    store.upsert("local", record("other"));
    const otherUnchanged = summarySendGuard("local", "other");
    const fresh = { ...record(), updated_at_ms: 12, suggested_input: "echo fresh" };
    const summaryRunNow = vi.fn()
      .mockResolvedValueOnce({ ...record("other"), updated_at_ms: 11, suggested_input: "echo wrong" })
      .mockResolvedValueOnce(fresh);
    const client = { summaryRunNow } as unknown as DaemonClient;
    const run = () => runSummaryNow(client, "local", "session");
    const results = await Promise.allSettled([run(), run()]);
    expect(summaryRunNow).toHaveBeenCalledTimes(1);
    expect.soft(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect.soft(summaryFor("local", "other")).toEqual(record("other"));
    expect.soft(otherUnchanged()).toBe(true);
    expect(summaryFor("local", "session")).toEqual(record());
    await run();
    expect(summaryRunNow).toHaveBeenCalledTimes(2);
    expect(summaryFor("local", "session")).toEqual(fresh);
  });

  it.each(["forget", "reset"] as const)("starts a fresh run after %s and ignores the cancelled result", async action => {
    const store = useSummaryStore.getState();
    let finish!: (result: SummaryRecord) => void;
    const pending = new Promise<SummaryRecord>(resolve => { finish = resolve; });
    const summaryRunNow = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(record());
    const client = { summaryRunNow } as unknown as DaemonClient;
    const cancelled = runSummaryNow(client, "local", "session");
    if (action === "forget") store.forget("local", "session");
    else store.reset();
    const fresh = runSummaryNow(client, "local", "session");
    finish({ ...record(), updated_at_ms: 30, suggested_input: "echo cancelled" });
    await Promise.all([cancelled, fresh]);
    expect(summaryRunNow).toHaveBeenCalledTimes(2);
    expect(summaryFor("local", "session")).toEqual(record());
  });

  it("does not re-enable a session disabled after the generation event but before the RPC response", async () => {
    const store = useSummaryStore.getState();
    const client = { summaryRunNow: async (_sessionId: string) => record() } as DaemonClient;
    const run = runSummaryNow(client, "local", "session");
    store.upsert("local", record());
    store.upsert("local", { ...record(), enabled: false });
    await run;
    expect(summaryFor("local", "session")?.enabled).toBe(false);
  });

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

  it.each([
    ["중복", null],
    ["주의 요청 누락", { needs_attention: undefined }],
    ["주의 요청 타입 오류", { needs_attention: "false" }],
    ["낡음 표시 누락", { stale: undefined }],
    ["낡음 표시 타입 오류", { stale: "false" }],
    ["본문 누락", { summary: undefined }],
    ["본문 4097자", { summary: "😀".repeat(4096) + "한" }],
    ["제안 타입 오류", { suggested_input: ["echo wrong"] }],
    ["제안에 널 문자 포함", { suggested_input: "echo\0wrong" }],
    ["제안 4097바이트", { suggested_input: "😀".repeat(1024) + "a" }],
  ] as const)(
    "여러 세션 조회에서 모호한 요약은 보존하고 정상 세션만 갱신한다 (%s)", async (_, invalid) => {
      const current = record();
      useSummaryStore.getState().upsert("host-a", current);
      const unchanged = summarySendGuard("host-a", "session");
      const candidate = { ...current, updated_at_ms: 11, suggested_input: "echo ambiguous" };
      const other = { ...record("other"), summary: "😀".repeat(4096), suggested_input: "😀".repeat(1024) };
      const items = invalid === null
        ? [candidate, other, { ...candidate, suggested_input: "echo conflicting" }]
        : [{ ...candidate, ...invalid }, other];
      const client = { summaryList: async () => ({ items }) } as unknown as DaemonClient;
      const result = await loadHostSummaries(client, "host-a", ["session", "other"]).catch(error => error);
      expect.soft(summaryFor("host-a", "session")).toEqual(current);
      expect.soft(unchanged()).toBe(true);
      expect(summaryFor("host-a", "other")).toEqual(other);
      expect(result).toBeInstanceOf(Error);
      await expect(refreshSummary(client, "host-a", "session")).rejects.toThrow(t("summary.changed"));
    },
  );

  it("요약 목록 1,000건을 한 번에 반영하고 동일한 재조회는 구독자에게 알리지 않는다", async () => {
    const items = Array.from({ length: 1000 }, (_, index) => record(`session-${index}`));
    const client = { summaryList: async () => ({ items }) } as unknown as DaemonClient;
    const load = () => loadHostSummaries(client, "local", items.map(item => item.session_id));
    let updates = 0;
    const unsubscribe = useSummaryStore.subscribe(() => { updates += 1; });
    try {
      await load();
      const first = useSummaryStore.getState().records;
      expect(Object.keys(first)).toHaveLength(items.length);
      expect(updates).toBe(1);
      await load();
      expect(updates).toBe(1);
      expect(useSummaryStore.getState().records).toBe(first);
      const unchanged = summaryFor("local", "session-0");
      items[999] = { ...items[999], summary: "updated", updated_at_ms: 11 };
      await load();
      expect(updates).toBe(2);
      expect(summaryFor("local", "session-0")).toBe(unchanged);
      expect(summaryFor("local", "session-999")?.summary).toBe("updated");
    } finally {
      unsubscribe();
    }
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
    // 비활성화 전 응답은 전송 재확인에 쓸 수 없지만 새 출력 정보는 보존한다.
    await expect(read).rejects.toThrow(t("summary.changed"));
    expect(summaryFor("local", "session")).toMatchObject({ enabled: false, stale: true });
    const next = refreshSummary(client, "local", "session");
    store.upsert("local", record());
    await expect(next).resolves.toEqual(latest);
  });

  it.each([
    ["04", 20], ["04", 10], ["4".padStart(21, "0"), 20],
  ] as const)("rejects a delayed send check after a newer suggestion at sequence %s and time %i", async (source_seq, updated_at_ms) => {
    const client = { summaryList: async () => ({ items: [record()] }) } as DaemonClient;
    const pending = refreshSummary(client, "local", "session");
    const latest = { ...record(), source_seq, updated_at_ms, suggested_input: "echo latest" };
    useSummaryStore.getState().upsert("local", latest);
    const guard = summarySendGuard("local", "session");
    await expect(pending).rejects.toThrow(t("summary.changed"));
    expect(summaryFor("local", "session")).toEqual(latest);
    expect(guard()).toBe(true);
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

  it("isolates summary polls by registration even when the host reuses its client", async () => {
    vi.useFakeTimers();
    const local = { events: { subscribe: () => ({ dispose: () => undefined }) } } as unknown as DaemonClient;
    let registration = Symbol();
    let finishOld!: () => void;
    let finishNew!: () => void;
    const current = { ...record(), suggested_input: "echo current" };
    const summaryList = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => {
        finishOld = () => resolve({ items: [{ ...record(), source_seq: "9", suggested_input: "echo old" }] });
      }))
      .mockImplementationOnce(() => new Promise(resolve => {
        finishNew = () => resolve({ items: [current] });
      }));
    const remote = { summaryList };
    const hosts = {
      hostIds: () => ["remote"], get: () => remote, registrationToken: () => registration,
      subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    useSummaryStore.getState().upsert("remote", record());
    const stop = startSummarySync(local, hosts);
    try {
      await vi.advanceTimersByTimeAsync(5000);
      registration = Symbol();
      const reviewed = summarySendGuard("remote", "session");
      await vi.advanceTimersByTimeAsync(5000);
      expect.soft(summaryList).toHaveBeenCalledTimes(2);
      finishOld();
      await vi.advanceTimersByTimeAsync(5000);
      expect.soft(summaryFor("remote", "session")).toEqual(record());
      expect.soft(reviewed()).toBe(true);
      // Finishing the old poll must not release the new registration's pending poll.
      expect(summaryList).toHaveBeenCalledTimes(2);
      finishNew();
      await vi.advanceTimersByTimeAsync(0);
      expect(summaryFor("remote", "session")).toEqual(current);
      expect(reviewed()).toBe(false);
    } finally {
      stop();
    }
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

  it.each([
    { stale: undefined }, { stale: "false" },
    { needs_attention: undefined }, { needs_attention: "false" },
  ])("불리언 표시가 잘못된 실시간 요약은 제안을 덮거나 알림을 보내지 않는다 (%o)", invalid => {
    let emit!: DaemonEventListener;
    const client = {
      events: { subscribe: (next: DaemonEventListener) => { emit = next; return { dispose() {} }; } },
    } as unknown as DaemonClient;
    const notify = Object.assign(vi.fn(), { permission: "granted" });
    vi.stubGlobal("Notification", notify);
    const stop = startSummarySync(client);
    const update = (next: SummaryRecord) => emit({ kind: "summary.updated", payload: { record: next } });
    try {
      const current = { ...record(), stale: true };
      update(current);
      const next = { ...record(), source_seq: "5", updated_at_ms: 20, needs_attention: true };
      update({ ...next, suggested_input: "echo wrong", ...invalid } as unknown as SummaryRecord);
      expect.soft(summaryFor("local", "session")).toEqual(current);
      expect.soft(useNotificationStore.getState().items).toHaveLength(0);
      expect.soft(notify).not.toHaveBeenCalled();
      // 같은 순번과 시각으로 정상 이벤트가 오면 알림을 누락하지 않는다.
      update(next);
      expect(summaryFor("local", "session")).toEqual(next);
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      stop();
      vi.unstubAllGlobals();
      useNotificationStore.getState().clear();
    }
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
      update({ ...waiting });
      expect(notify).toHaveBeenCalledTimes(1);
      update({ ...waiting, status: "error", error: "hourly summary call limit reached" });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(summaryFor("local", "session")?.error).toBe("hourly summary call limit reached");
      update({ ...waiting, updated_at_ms: 20 });
      expect(notify).toHaveBeenCalledTimes(2);
      update(waiting);
      update({ ...waiting, source_seq: "3", updated_at_ms: 30 });
      expect(notify).toHaveBeenCalledTimes(2);
      // A newer output sequence can share a timestamp with the previous summary.
      update({ ...waiting, source_seq: "5", updated_at_ms: 20 });
      expect(notify).toHaveBeenCalledTimes(3);
      expect(useNotificationStore.getState().items).toHaveLength(3);
    } finally {
      stop();
      vi.unstubAllGlobals();
      useNotificationStore.getState().clear();
    }
  });

  it("notifies once per remote host even if a list response arrived before the event", () => {
    const notify = Object.assign(vi.fn(), { permission: "granted" });
    vi.stubGlobal("Notification", notify);
    const client = { events: { subscribe: () => ({ dispose: () => undefined }) } } as unknown as DaemonClient;
    type Listener = Parameters<HostClientManager["subscribeEvents"]>[0];
    let emit!: Listener;
    const hosts = { subscribeEvents: (listener: Listener) => {
      emit = listener;
      return () => undefined;
    } } as unknown as HostClientManager;
    const stop = startSummarySync(client, hosts);
    const waiting = { ...record(), needs_attention: true };
    const update = (id: string) => emit({ kind: "summary.updated", payload: { record: waiting } }, id);
    try {
      useSummaryStore.getState().upsert("remote-a", waiting);
      update("remote-a");
      update("remote-a");
      expect(notify).toHaveBeenCalledTimes(1);
      update("remote-b");
      update("remote-a");
      expect(notify).toHaveBeenCalledTimes(2);
      expect(useNotificationStore.getState().items.map(item => item.hostId)).toEqual(["remote-b", "remote-a"]);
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

  it.each(["4", "04"])("keeps the stale warning when a newer summary covers the same output (%s)", async source_seq => {
    const store = useSummaryStore.getState();
    store.upsert("host-a", { ...record(), stale: true });
    const guard = summarySendGuard("host-a", "session");
    const revised = { ...record(), source_seq, updated_at_ms: 20, suggested_input: "echo revised" };
    const client = { summaryList: async () => ({ items: [revised] }) } as DaemonClient;
    expect(await refreshSummary(client, "host-a", "session")).toMatchObject({ ...revised, stale: true });
    expect(guard()).toBe(false);
    store.upsert("host-a", { ...revised, source_seq: "5" });
    expect(summaryFor("host-a", "session")?.stale).toBe(false);
  });

  it.each([{ suggested_input: "new" }, { suggested_input: null }, { summary: "new" }])(
    "invalidates a queued send when review content changes at the same sequence and timestamp (%o)", change => {
      const store = useSummaryStore.getState();
      const queued = { ...record(), enabled: true };
      store.upsert("host-a", queued);
      const guard = summarySendGuard("host-a", "session");
      expect(guard()).toBe(true);
      store.upsert("host-a", { ...queued, ...change });
      expect(guard()).toBe(false);
    });

  it.each(["forget", "reset", "replacement", "disable"] as const)(
    "never revives an earlier send when identical review content returns after %s", change => {
      const store = useSummaryStore.getState();
      store.upsert("host-a", record());
      store.upsert("host-b", record());
      const previous = summarySendGuard("host-a", "session");
      const other = summarySendGuard("host-b", "session");
      expect(previous()).toBe(true);
      if (change === "forget") store.forget("host-a", "session");
      else if (change === "reset") store.reset();
      else if (change === "disable") store.upsert("host-a", { ...record(), enabled: false });
      else store.upsert("host-a", { ...record(), suggested_input: "different" });
      expect(previous()).toBe(false);
      store.upsert("host-a", record());
      expect(previous()).toBe(false);
      expect(other()).toBe(change !== "reset");
      expect(summarySendGuard("host-a", "session")()).toBe(true);
    });

  it.each([
    ["5", "6"],
    ["5", "6".padStart(21, "0")],
    ["9223372036854775808", "6"],
  ])("invalidates an approved stale draft when more output arrives (%s → %s)", (previous, next) => {
    useSummaryStore.getState().upsert("host-a", { ...record(), stale: true });
    useSummaryStore.getState().observeOutput("host-a", "session", previous);
    const guard = summarySendGuard("host-a", "session");
    expect(guard()).toBe(true);
    useSummaryStore.getState().observeOutput("host-a", "session", next);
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
