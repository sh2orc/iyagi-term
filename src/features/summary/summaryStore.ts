import { create } from "zustand";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { HostClientManager } from "../bridge/hostClients";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { DaemonClient } from "../daemon/client";
import { parseSequence } from "../terminal/sequence";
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
// 검토한 내용이 바뀌거나 세션이 끝나면 같은 본문이 돌아와도 이전 클릭은 무효다.
const reviewTokens = new Map<string, symbol>();
// 조회로 먼저 표시된 요약도 첫 이벤트에서는 알린다. 세션별 마지막 알림만 기억한다.
const lastAttention = new Map<string, string>();

// 진행 중인 조회만 요청 순서대로 추적한다. 세션이 종료되면 첫 조회 중이라도 그 키를 지운다.
type SummaryRead = Map<string, "pending" | "changed">;
const pendingReads = new Set<SummaryRead>();
const pendingRuns = new Set<{
  key: string;
  client: DaemonClient;
  registration: symbol | undefined;
  request: Promise<SummaryRecord>;
  signal?: AbortSignal;
  forgotten: boolean;
}>();

function storeSummaries(hostId: string, items: SummaryRecord[], source?: SummaryRead): void {
  useSummaryStore.setState((state) => {
    // 한 응답에서 바뀐 항목만 모아 목록 복사와 구독자 알림을 한 번으로 제한한다.
    const changes: Record<string, SummaryRecord> = Object.create(null);
    for (const record of items) {
      const key = scopedSessionKey(hostId, record.session_id);
      const previous = state.records[key];
      // 시스템 시각은 뒤로 갈 수 있으므로 같은 세션의 출력 순번을 먼저 비교한다.
      // 선행 0이 다른 순번도 같은 출력이면 갱신 시각과 조회 순서로 판정한다.
      const previousSeq = parseSequence(previous?.source_seq);
      const incomingSeq = parseSequence(record.source_seq);
      const sameOutput = previousSeq !== null && previousSeq === incomingSeq;
      if (previousSeq !== null && (incomingSeq === null || previousSeq > incomingSeq ||
          (sameOutput && previous.updated_at_ms > record.updated_at_ms))) continue;

      // Set의 등록 순서대로 이번 요청보다 먼저 시작한 조회에만 변경을 표시한다.
      // 직접 저장과 이벤트는 source가 없으므로 진행 중인 모든 조회에 표시한다.
      for (const read of pendingReads) {
        if (read === source) break;
        if (read.has(key)) read.set(key, "changed");
      }
      // 켜기·끄기와 오류 갱신은 시각·순번을 바꾸지 않는다. 같은 요약의 뒤늦은 응답에서는
      // 새 출력이 있었다는 정보만 반영한다.
      const sameVersion = sameOutput && previous.updated_at_ms === record.updated_at_ms;
      // 같은 출력으로 다시 요약해도 이미 확인한 후속 출력은 사라지지 않는다.
      const stillStale = sameOutput && previous.stale;
      const stale = record.stale || stillStale || isAfter(observed.get(key), record.source_seq);
      const next = { ...(sameVersion && source?.get(key) === "changed" ? previous : record), stale };
      if (previous && Object.keys(next).length === Object.keys(previous).length &&
        (Object.keys(next) as Array<keyof SummaryRecord>).every((field) => next[field] === previous[field])) continue;
      if (!previous || !sameReviewedSummary(previous, next) || previous.stale !== next.stale) reviewTokens.delete(key);
      changes[key] = next;
    }
    return Object.keys(changes).length ? { records: { ...state.records, ...changes } } : state;
  });
}

export const useSummaryStore = create<SummaryState>((set, get) => ({
  records: {},
  openHostId: null,
  upsert: (hostId, record) => storeSummaries(hostId, [record]),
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
    reviewTokens.delete(key);
    lastAttention.delete(key);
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
    reviewTokens.clear();
    lastAttention.clear();
    for (const read of pendingReads) read.clear();
    for (const run of pendingRuns) run.forgotten = true;
    set({ records: {}, openHostId: null });
  },
  open: (hostId) => set({ openHostId: normalizeHostId(hostId) }),
  close: () => set({ openHostId: null }),
}));

function isAfter(left: string | undefined, right: string | undefined): boolean {
  const seq = typeof left === "string" ? parseSequence(left) : null;
  return seq !== null && seq > (parseSequence(right) ?? -1n);
}

export function summaryFor(hostId: string | undefined, sessionId: string | null): SummaryRecord | null {
  if (!sessionId) return null;
  return useSummaryStore.getState().records[scopedSessionKey(hostId, sessionId)] ?? null;
}

/** The daemon can update the visible error without changing the summary timestamp or output sequence. */
export function sameReviewedSummary(before: SummaryRecord, latest: SummaryRecord): boolean {
  return latest.source_seq === before.source_seq && latest.updated_at_ms === before.updated_at_ms &&
    latest.enabled === before.enabled && latest.status === before.status && latest.needs_attention === before.needs_attention &&
    (latest.error ?? null) === (before.error ?? null) &&
    latest.summary === before.summary && (latest.suggested_input ?? null) === (before.suggested_input ?? null);
}

/** Capture both the displayed summary and every locally observed output sequence. */
export function summarySendGuard(hostId: string | undefined, sessionId: string): () => boolean {
  const key = scopedSessionKey(hostId, sessionId);
  const record = useSummaryStore.getState().records[key];
  if (!record) return () => false;
  const token = reviewTokens.get(key) ?? Symbol();
  reviewTokens.set(key, token);
  const seen = observed.get(key);
  return () => {
    const latest = useSummaryStore.getState().records[key];
    return reviewTokens.get(key) === token && !!latest && sameReviewedSummary(record, latest) && latest.stale === record.stale &&
      observed.get(key) === seen;
  };
}

/** Pin the connection before rechecking a suggestion for insertion or sending. */
export async function summaryConnectionGeneration(client: DaemonClient): Promise<number> {
  const status = await client.transportStatus?.().catch(() => null);
  // undefined means an unguarded list read in readSummaries, never a valid connection.
  if (status?.controlAlive !== true || status.dataAlive !== true || !Number.isSafeInteger(status.generation) || status.generation < 0) {
    throw new Error(t("summary.sendNotReady"));
  }
  return status.generation;
}

const summaryStatuses = new Set<SummaryRecord["status"]>(["working", "waiting_input", "done", "error", "idle"]);

// 범위를 벗어난 순번이나 갱신 시각을 저장하면 이후 정상 응답도 오래된 것으로 버리게 된다.
export function hasValidSummarySource(record: SummaryRecord): boolean {
  // 본문은 데몬의 chars().count()와 같이 유니코드 코드 포인트로 센다.
  const body = record.summary;
  if (typeof body !== "string" || (body.length > 4096 && [...body].length > 4096)) return false;
  // 데몬의 제안 한도는 UTF-8 바이트 기준이다. 제안이 없는 응답도 허용한다.
  const suggestion = record.suggested_input;
  if (suggestion != null && (typeof suggestion !== "string" || suggestion.includes("\0") ||
      new TextEncoder().encode(suggestion).length > 4096)) return false;
  // 원격 키에서는 배열 [id]도 문자열 id와 같아지므로 원본 타입을 확인한다.
  return typeof record.session_id === "string" && record.session_id.length > 0 &&
    Number.isSafeInteger(record.updated_at_ms) && record.updated_at_ms >= 0 &&
    Number.isFinite(new Date(record.updated_at_ms).getTime()) &&
    (record.error == null || typeof record.error === "string") &&
    typeof record.enabled === "boolean" && summaryStatuses.has(record.status) &&
    typeof record.stale === "boolean" && typeof record.needs_attention === "boolean" &&
    typeof record.source_seq === "string" &&
    parseSequence(record.source_seq) !== null;
}

async function readSummaries(
  client: DaemonClient, hostId: string, requested: string | string[], isCurrent?: () => boolean,
  expectedGeneration?: number | null,
): Promise<SummaryRecord[]> {
  if (!client.summaryList) throw new Error("summary.list unavailable");
  const sessionIds = typeof requested === "string" ? [requested] : requested;
  const read: SummaryRead = new Map(sessionIds.map(id => [scopedSessionKey(hostId, id), "pending"]));
  pendingReads.add(read);
  try {
    const { items } = await client.summaryList({ session_ids: sessionIds });
    // A replaced client can still reply for the same host and session IDs.
    if (isCurrent && !isCurrent()) return [];
    // 이전 연결의 응답이 검토 중인 요약을 덮어쓰기 전에 연결 세대를 확인한다.
    // 처음에 세대를 확인했다면 재조회 중 상태 조회 기능이 사라져도 검사를 생략하지 않는다.
    if (expectedGeneration != null && !client.transportStatus) throw new Error(t("summary.sendNotReady"));
    if (expectedGeneration !== undefined && client.transportStatus) {
      const status = await client.transportStatus().catch(() => null);
      if (isCurrent && !isCurrent()) return [];
      if (status?.controlAlive !== true || status.dataAlive !== true || expectedGeneration === null || status.generation !== expectedGeneration) {
        throw new Error(t("summary.sendNotReady"));
      }
    }
    // 초안 재확인에서는 요청한 세션의 단일 응답만 캐시에 반영한다.
    if (typeof requested === "string" &&
        (!Array.isArray(items) || items.length !== 1 || items[0]?.session_id !== requested)) {
      throw new Error(t("summary.changed"));
    }
    // 같은 세션의 중복을 모두 확인한 뒤 정상 세션만 저장한다.
    const bySession = new Map<string, SummaryRecord | null>();
    for (const record of items) {
      const key = scopedSessionKey(hostId, record.session_id);
      if (!read.has(key)) continue;
      bySession.set(key, hasValidSummarySource(record) && !bySession.has(key) ? record : null);
    }
    const received = [...bySession.values()].filter((record): record is SummaryRecord => record !== null);
    storeSummaries(hostId, received, read);
    // 요약이 없는 세션에도 기본 레코드가 온다. 누락된 세션은 빈 요약으로 확정하지 않고 재시도를 허용한다.
    if (received.length !== read.size) throw new Error(t("summary.changed"));
    return received;
  } finally {
    pendingReads.delete(read);
  }
}

export async function loadHostSummaries(
  client: DaemonClient, hostId: string, sessionIds: string[], isCurrent?: () => boolean,
): Promise<void> {
  await readSummaries(client, hostId, sessionIds, isCurrent);
}

export async function refreshSummary(
  client: DaemonClient, hostId: string, sessionId: string, isCurrent?: () => boolean,
  expectedGeneration?: number | null,
): Promise<SummaryRecord> {
  const received = await readSummaries(client, hostId, sessionId, isCurrent, expectedGeneration);
  const current = summaryFor(hostId, sessionId);
  if (!received.length || !current) throw new Error("summary unavailable");
  // 저장소가 오래된 응답을 버렸다면 캐시만으로 초안의 출처를 재확인할 수 없다.
  if (!sameReviewedSummary(received[0], current)) throw new Error(t("summary.changed"));
  return current;
}

export async function runSummaryNow(client: DaemonClient, hostId: string, sessionId: string, hosts?: HostClientManager, signal?: AbortSignal): Promise<void> {
  if (!client.summaryRunNow) throw new Error(t("summary.unsupported"));
  const key = scopedSessionKey(hostId, sessionId);
  const registration = hosts?.registrationToken?.(hostId);
  // 같은 클라이언트로 재등록해도 이전 등록의 실행 요청은 공유하지 않는다.
  for (const active of pendingRuns) {
    if (active.key === key && active.client === client && active.registration === registration && !active.forgotten && !active.signal?.aborted) {
      await active.request;
      return;
    }
  }
  // 같은 실행을 기다리는 모든 패널이 세션 검증 결과까지 공유한다.
  const request = client.summaryRunNow(sessionId, signal).then(record => {
    signal?.throwIfAborted();
    if (record.session_id !== sessionId || !hasValidSummarySource(record)) throw new Error(t("summary.changed"));
    return record;
  });
  const run = { key, client, registration, request, signal, forgotten: false };
  pendingRuns.add(run);
  // 생성 이벤트 뒤에 바뀐 설정을 같은 버전의 RPC 응답으로 되돌리지 않는다.
  const read: SummaryRead = new Map([[key, "pending"]]);
  pendingReads.add(read);
  try {
    const next = await run.request;
    if (signal?.aborted) return;
    if (hosts && (!hosts.has(hostId) || hosts.get(hostId) !== client || hosts.registrationToken?.(hostId) !== registration)) return;
    if (!run.forgotten) storeSummaries(hostId, [next], read);
  } finally {
    pendingReads.delete(read);
    pendingRuns.delete(run);
  }
}

export function startSummarySync(client: DaemonClient, hosts?: HostClientManager): () => void {
  const listen = (record: SummaryRecord, hostId: string) => {
    if (!hasValidSummarySource(record)) return;
    // 데몬은 run_now 응답보다 먼저 같은 결과를 이벤트로도 보낸다.
    const key = scopedSessionKey(hostId, record.session_id);
    if (!useSummaryStore.getState().records[key]) {
      for (const run of pendingRuns) if (run.key === key && run.forgotten) return;
    }
    useSummaryStore.getState().upsert(hostId, record);
    // A failed or capped round sends the last summary again, with its error.
    if (!record.needs_attention || record.updated_at_ms === 0 || record.error) return;
    const current = useSummaryStore.getState().records[key];
    if (current?.source_seq !== record.source_seq || current.updated_at_ms !== record.updated_at_ms) return;
    const id = `summary:${hostId}:${record.session_id}:${record.source_seq}:${record.updated_at_ms}`;
    if (lastAttention.get(key) === id) return;
    lastAttention.set(key, id);
    const title = t("summary.attentionTitle");
    if (currentPlatform() === "android") {
      const registration = hosts?.registrationToken(hostId);
      void showMobileForegroundNotification(title, record.summary, () => {
        // 호스트를 삭제해도 캐시에는 이전 요약이 남을 수 있다.
        if (!registration || hosts?.registrationToken(hostId) !== registration) return false;
        // 권한 창이 열려 있는 동안 같은 터미널의 질문이 해결될 수 있다.
        const latest = useSummaryStore.getState().records[key];
        return !!latest && sameReviewedSummary(record, latest);
      });
    } else {
      useNotificationStore.getState().push({
        id, kind: "intervention", hostId, title, detail: record.summary,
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
  const refreshing = new Map<string, { client: DaemonClient; registration: symbol | undefined }>();
  const refreshVisible = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    const ids = hosts?.hostIds() ?? ["local"];
    for (const hostId of ids) {
      if (hostId === "local" && currentPlatform() === "android") continue;
      const prefix = hostId === "local" ? "" : `${hostId}:`;
      const sessionIds = Object.keys(useSummaryStore.getState().records)
        .filter((key) => hostId === "local" ? !key.includes(":") : key.startsWith(prefix))
        .map((key) => hostId === "local" ? key : key.slice(prefix.length));
      if (sessionIds.length === 0) continue;
      let target: DaemonClient;
      try { target = hostId === "local" ? client : hosts!.get(hostId); } catch { continue; }
      if (!target.summaryList) continue;
      const registration = hosts?.registrationToken?.(hostId);
      const pending = refreshing.get(hostId);
      if (pending?.client === target && pending.registration === registration) continue;
      const poll = { client: target, registration };
      refreshing.set(hostId, poll);
      // 재등록 전의 응답은 새 요약을 덮거나 새 조회의 대기 상태를 해제할 수 없다.
      const isCurrent = () => refreshing.get(hostId) === poll &&
        hosts?.registrationToken?.(hostId) === registration &&
        (hostId === "local" || hosts?.get(hostId) === target);
      void readSummaries(target, hostId, sessionIds, isCurrent).catch(() => undefined).finally(() => {
        if (refreshing.get(hostId) === poll) refreshing.delete(hostId);
      });
    }
  };
  const timer = setInterval(refreshVisible, 5000);
  return () => {
    clearInterval(timer);
    refreshing.clear();
    local?.dispose();
    remote?.();
  };
}

/**
 * The daemon's known summary errors in the app's language; any other error is shown as sent.
 * `retry: false` where the view has no "Summarize now" button (the mobile list): the notice then names the two retries
 * that do exist, the daemon's next periodic round (summary.rs `run`) and that button in the desktop panel.
 */
// shortcut: matches summary.rs's English messages; move to a reason code on SummaryRecord if more need translating.
export function summaryErrorText(error: string, retry = true): string {
  const elsewhere = (key: string) =>
    `${t(key)} ${t("summary.errorRetryElsewhere", { auto: t("summary.autoEnabled"), open: t("summary.open"), action: t("summary.runNow") })}`;
  if ([
    "summary response has no message content", "summary response is not valid JSON",
    "summary response must be an object", "summary response has an unknown status",
    "summary text is missing", "summary text is empty", "summary text is too long",
    "needs_attention must be boolean", "suggested_input is invalid",
  ].includes(error)) return retry ? t("summary.errorInvalidResponse", { action: t("summary.runNow") }) : elsewhere("summary.errorInvalidResponseNoAction");
  if (error === "hourly summary call limit reached") return t("summary.errorLimit");
  if (error === "summary call budget is unavailable") return t("summary.errorBudget");
  if (error.startsWith("summary storage failed")) return retry ? t("summary.errorStorage") : elsewhere("summary.errorStorageNoAction");
  if (error === "no AI connection is saved") return t("summary.errorNoConnection");
  return error;
}
