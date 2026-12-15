import { create } from "zustand";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { DaemonClient } from "../daemon/client";
import { currentPlatform } from "../terminal/shortcuts";
import { showMobileForegroundNotification } from "../mobile/notifications";
import { maybeDesktopNotify, useNotificationStore } from "../notifications/notificationStore";
import { t } from "../../i18n";

interface SummaryState {
  records: Record<string, SummaryRecord>;
  openHostId: string | null;
  upsert(hostId: string, record: SummaryRecord): void;
  observeOutput(hostId: string, sessionId: string, seq: string): void;
  /** 끝난 세션의 요약과 관찰한 출력 순번을 함께 버린다. */
  forget(hostId: string | null | undefined, sessionId: string): void;
  /** 요약·관찰 기록·열린 호스트를 모두 비운다. */
  reset(): void;
  open(hostId: string): void;
  close(): void;
}

/**
 * 세션별로 관찰한 최신 출력 순번. 스토어 밖에 둔다 — 출력 레코드마다 스토어를
 * 갱신하면 요약이 없는 세션의 출력까지 모든 구독자를 깨우고, 끝난 세션의 기록이
 * 앱 수명 동안 남는다. 여기에는 항상 최신값만 적고, 살아 있는 요약이 그 출력으로
 * 낡는 순간에만 스토어를 갱신한다. 낡음 판정(`upsert`)과 전송 가드도 이 값을 읽는다.
 */
const observed = new Map<string, string>();

// 진행 중인 조회만 요청 순서대로 추적한다. 세션이 종료되면 첫 조회 중이라도 그 키를 지운다.
type SummaryRead = Map<string, "pending" | "changed">;
const pendingReads = new Set<SummaryRead>();
const pendingRuns = new Set<{ key: string; forgotten: boolean }>();

function storeSummary(hostId: string, record: SummaryRecord, source?: SummaryRead): void {
  const key = scopedSessionKey(hostId, record.session_id);
  useSummaryStore.setState((state) => {
    const previous = state.records[key];
    // 시스템 시각은 뒤로 갈 수 있으므로 같은 세션의 출력 순번을 먼저 비교한다.
    if (previous && (previous.source_seq === record.source_seq
      ? previous.updated_at_ms > record.updated_at_ms
      : isAfter(previous.source_seq, record.source_seq))) return state;

    // Set의 등록 순서대로 이번 요청보다 먼저 시작한 조회에만 변경을 표시한다.
    // 직접 저장과 이벤트는 source가 없으므로 진행 중인 모든 조회에 표시한다.
    for (const read of pendingReads) {
      if (read === source) break;
      if (read.has(key)) read.set(key, "changed");
    }
    // 켜기·끄기와 오류 갱신은 시각·순번을 바꾸지 않는다. 같은 요약의 뒤늦은 응답에서는
    // 새 출력이 있었다는 정보만 반영한다.
    const sameVersion = previous && previous.source_seq === record.source_seq && previous.updated_at_ms === record.updated_at_ms;
    const stale = record.stale || (sameVersion && previous.stale) || isAfter(observed.get(key), record.source_seq);
    const next = { ...(sameVersion && source?.get(key) === "changed" ? previous : record), stale };
    if (previous && Object.keys(next).length === Object.keys(previous).length &&
      (Object.keys(next) as Array<keyof SummaryRecord>).every((field) => next[field] === previous[field])) return state;
    return { records: { ...state.records, [key]: next } };
  });
}

export const useSummaryStore = create<SummaryState>((set, get) => ({
  records: {},
  openHostId: null,
  upsert: storeSummary,
  observeOutput: (hostId, sessionId, seq) => {
    const key = scopedSessionKey(hostId, sessionId);
    if (!isAfter(seq, observed.get(key))) return;
    observed.set(key, seq);
    // 살아 있는 요약이 이 출력으로 낡을 때만 구독자에게 알린다.
    const record = get().records[key];
    if (!record || record.updated_at_ms <= 0 || record.stale || !isAfter(seq, record.source_seq)) return;
    set((state) => {
      const current = state.records[key];
      if (!current || current.stale) return state;
      return { records: { ...state.records, [key]: { ...current, stale: true } } };
    });
  },
  forget: (hostId, sessionId) => {
    const key = scopedSessionKey(hostId, sessionId);
    observed.delete(key);
    for (const read of pendingReads) read.delete(key);
    for (const run of pendingRuns) if (run.key === key) run.forgotten = true;
    set((state) => {
      if (!(key in state.records)) return state;
      const records = { ...state.records };
      delete records[key];
      return { records };
    });
  },
  reset: () => {
    observed.clear();
    for (const read of pendingReads) read.clear();
    for (const run of pendingRuns) run.forgotten = true;
    set({ records: {}, openHostId: null });
  },
  open: (hostId) => set({ openHostId: normalizeHostId(hostId) }),
  close: () => set({ openHostId: null }),
}));

function isAfter(left: string | undefined, right: string | undefined): boolean {
  if (!left || left.length > 20 || !/^\d+$/.test(left)) return false;
  return !right || right.length > 20 || !/^\d+$/.test(right) || BigInt(left) > BigInt(right);
}

export function summaryFor(hostId: string | undefined, sessionId: string | null): SummaryRecord | null {
  if (!sessionId) return null;
  return useSummaryStore.getState().records[scopedSessionKey(hostId, sessionId)] ?? null;
}

/** Capture both the displayed summary and every locally observed output sequence. */
export function summarySendGuard(hostId: string | undefined, sessionId: string): () => boolean {
  const key = scopedSessionKey(hostId, sessionId);
  const record = useSummaryStore.getState().records[key];
  const seen = observed.get(key);
  return () => {
    const latest = useSummaryStore.getState().records[key];
    return !!record && !!latest && latest.source_seq === record.source_seq &&
      latest.updated_at_ms === record.updated_at_ms && latest.stale === record.stale &&
      observed.get(key) === seen;
  };
}

async function readSummaries(client: DaemonClient, hostId: string, sessionIds: string[]): Promise<number> {
  if (!client.summaryList) throw new Error("summary.list unavailable");
  const read: SummaryRead = new Map(sessionIds.map(id => [scopedSessionKey(hostId, id), "pending"]));
  pendingReads.add(read);
  try {
    const { items } = await client.summaryList({ session_ids: sessionIds });
    let received = 0;
    for (const record of items) {
      if (!read.has(scopedSessionKey(hostId, record.session_id))) continue;
      storeSummary(hostId, record, read);
      received++;
    }
    return received;
  } finally {
    pendingReads.delete(read);
  }
}

export async function loadHostSummaries(client: DaemonClient, hostId: string, sessionIds: string[]): Promise<void> {
  await readSummaries(client, hostId, sessionIds);
}

export async function refreshSummary(client: DaemonClient, hostId: string, sessionId: string): Promise<SummaryRecord> {
  const received = await readSummaries(client, hostId, [sessionId]);
  const current = summaryFor(hostId, sessionId);
  if (!received || !current) throw new Error("summary unavailable");
  return current;
}

export async function runSummaryNow(client: DaemonClient, hostId: string, sessionId: string): Promise<void> {
  if (!client.summaryRunNow) throw new Error(t("summary.unsupported"));
  const run = { key: scopedSessionKey(hostId, sessionId), forgotten: false };
  pendingRuns.add(run);
  try {
    const next = await client.summaryRunNow(sessionId);
    if (!run.forgotten) storeSummary(hostId, next);
  } finally {
    pendingRuns.delete(run);
  }
}

export function startSummarySync(client: DaemonClient, hosts?: HostClientManager): () => void {
  const listen = (record: SummaryRecord, hostId: string) => {
    // 데몬은 run_now 응답보다 먼저 같은 결과를 이벤트로도 보낸다.
    const key = scopedSessionKey(hostId, record.session_id);
    if (!useSummaryStore.getState().records[key]) {
      for (const run of pendingRuns) if (run.key === key && run.forgotten) return;
    }
    useSummaryStore.getState().upsert(hostId, record);
    // A failed or capped round sends the last summary again, with its error.
    if (!record.needs_attention || record.updated_at_ms === 0 || record.error) return;
    const title = t("summary.attentionTitle");
    if (currentPlatform() === "android") {
      void showMobileForegroundNotification(title, record.summary);
    } else {
      const id = `summary:${hostId}:${record.session_id}:${record.updated_at_ms}`;
      useNotificationStore.getState().push({
        id, kind: "intervention", title, detail: record.summary,
        at: new Date(record.updated_at_ms).toISOString(), sessionId: record.session_id,
        acknowledged: false,
      });
      maybeDesktopNotify(title, record.summary);
    }
  };
  const markOutput = (hostId: string, output: Extract<import("../daemon/client").DaemonEvent, { kind: "session.output" }>["payload"]) => {
    if (output.kind === "output") useSummaryStore.getState().observeOutput(hostId, output.session_id, output.seq);
  };
  const local = currentPlatform() === "android" ? null : client.events.subscribe((event) => {
    if (event.kind === "summary.updated") listen(event.payload.record, "local");
    if (event.kind === "session.output") markOutput("local", event.payload);
  });
  const remote = hosts?.subscribeEvents((event, hostId) => {
    if (event.kind === "summary.updated") listen(event.payload.record, hostId);
    if (event.kind === "session.output") markOutput(hostId, event.payload);
  });
  const refreshing = new Set<string>();
  const refreshVisible = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    const ids = hosts?.hostIds() ?? ["local"];
    for (const hostId of ids) {
      if (hostId === "local" && currentPlatform() === "android") continue;
      if (refreshing.has(hostId)) continue;
      const prefix = hostId === "local" ? "" : `${hostId}:`;
      const sessionIds = Object.keys(useSummaryStore.getState().records)
        .filter((key) => hostId === "local" ? !key.includes(":") : key.startsWith(prefix))
        .map((key) => hostId === "local" ? key : key.slice(prefix.length));
      if (sessionIds.length === 0) continue;
      let target: DaemonClient;
      try { target = hostId === "local" ? client : hosts!.get(hostId); } catch { continue; }
      if (!target.summaryList) continue;
      refreshing.add(hostId);
      void loadHostSummaries(target, hostId, sessionIds).catch(() => undefined).finally(() => refreshing.delete(hostId));
    }
  };
  const timer = setInterval(refreshVisible, 5000);
  return () => {
    clearInterval(timer);
    local?.dispose();
    remote?.();
  };
}

/** The daemon's known summary errors in the app's language; any other error is shown as sent. */
// shortcut: matches summary.rs's English messages; move to a reason code on SummaryRecord if more need translating.
export function summaryErrorText(error: string): string {
  if (error === "hourly summary call limit reached") return t("summary.errorLimit");
  if (error === "summary call budget is unavailable" || error.startsWith("summary storage failed")) return t("summary.errorBudget");
  if (error === "no AI connection is saved") return t("summary.errorNoConnection");
  return error;
}
