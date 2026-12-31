import { create } from "zustand";
import type { Mission } from "../../generated/Mission";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { StaleActionError } from "./errors";
import { inFlightLimit } from "./inFlightLimit";
import { BATCH_KEY, newBatch, parseBatch, replaceSequence, type Parallel, type Sequence } from "./missionBatchJournal";
import { missionReadGuard, observeMissionConnection, useMissionConnectionStore } from "./missionConnection";
import { isFinishedMissionState } from "./missionStatus";
import {
  currentMissionListOrder, listAllMissions, subscribeActiveMissionLists, syncMissionFromHint, upsertMissionSummaries, useMissionStore,
} from "./store";

export type BatchMode = "parallel" | "sequential";
type Entry = {
  mission: Mission;
  status: "waiting" | "sending" | "unconfirmed" | "sent" | "error" | "skipped";
  missing?: boolean;
  error?: unknown;
};
type Batch = {
  runId: string;
  mode: BatchMode;
  entries: Entry[];
  failure?: { mission: Mission; resume: (nextId: string) => void };
  removeWaiting: (missionId: string) => void;
  stopWaiting: () => void;
  dismiss: () => void;
};

// 관제 창을 닫고 개별 작업을 관리해도 대기열은 같은 앱 연결에서 계속된다.
export type RecoveryDraft = { id: string; position: number; mission?: Mission; changed: boolean };
type Recovery = {
  reason: "checking" | "reconnecting" | "nextList" | "invalid" | "unavailable" | "changed" | "unknown" | "storage"
    | "parallelUnknown" | "parallelMismatch" | "replaced" | "removed" | "ready";
  parallel?: boolean;
  reviewQueue?: Sequence | Parallel;
  raw: string | null;
  lastCheck?: {
    clientVersion: number;
    reconnects: number;
    listOrder?: number;
    rows?: { id: string; mission?: Mission; confirmed: boolean }[];
    mismatch?: boolean;
    verifiedStarts?: Mission[];
    waiting?: RecoveryDraft[];
    id?: string;
    mission?: Mission;
  };
};
export const useMissionBatch = create<{ batch: Batch | null; recovery: Recovery | null }>(() => ({
  batch: null, recovery: null,
}));

// 다른 창이 기록을 교체했다면 이전 화면의 조회·삭제 의사를 새 묶음에 적용하지 않는다.
function inspectBatchRecord(expected: Pick<Recovery, "raw"> | null): string | Recovery | null {
  let raw: string | null;
  try { raw = localStorage.getItem(BATCH_KEY); }
  catch { return { reason: "storage", raw: null }; }
  if (raw === null || !expected || expected.raw === raw) return raw;
  const next = parseBatch(raw);
  return {
    reason: next ? "replaced" : "invalid", raw, parallel: next?.mode === "parallel",
    reviewQueue: next ?? undefined,
  };
}

// 이 창이 보유한 기록이 없으면 새로 발견한 묶음은 사용자가 검토할 때까지 실행하지 않는다.
function unexpectedBatchRecord(): Recovery | null {
  const record = inspectBatchRecord({ raw: null });
  return typeof record === "string" ? null : record;
}

function readBatchRecord(expected: Recovery | null): string | null {
  const record = inspectBatchRecord(expected);
  if (typeof record === "string") return record;
  useMissionBatch.setState({ recovery: record });
  return null;
}

// 다른 창의 삭제·교체는 관제가 닫혀 있거나 서버 조회가 지연돼도 반영한다.
// 연달아 도착한 이벤트의 값 대신 현재 저장된 기록을 대조한다.
function onBatchStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== BATCH_KEY) return;
  const { recovery } = useMissionBatch.getState();
  if (recovery?.raw != null) readBatchRecord(recovery);
}

useMissionBatch.subscribe(({ recovery }, previous) => {
  if (typeof window === "undefined" || (recovery?.raw != null) === (previous.recovery?.raw != null)) return;
  if (recovery?.raw != null) window.addEventListener("storage", onBatchStorage);
  else window.removeEventListener("storage", onBatchStorage);
});

function reportWriteFailure(recovery: Recovery): void {
  // 저장하지 못한 변경은 반영되지 않았을 수 있다. 실제로 남은 기록만 검토 대상으로 삼는다.
  if (recovery.raw !== null && readBatchRecord(recovery) === null) return;
  const saved = recovery.raw === null ? null : parseBatch(recovery.raw);
  useMissionBatch.setState({ recovery: { ...recovery, reason: "storage", reviewQueue: saved ?? undefined } });
}

export function discardSequence(recovery: Recovery): void {
  if (useMissionBatch.getState().recovery !== recovery || recovery.reason === "checking" || recovery.raw === null) return;
  if (replaceSequence(recovery.raw, null)) useMissionBatch.setState({ recovery: null });
  else reportWriteFailure(recovery);
}

// 제출 구간이 모두 확인된 경우에만 같은 조회에서 변경된 미제출 초안을 제외할 수 있다.
export function removableRecoveryDrafts(recovery: Recovery): RecoveryDraft[] {
  const check = recovery.lastCheck;
  const connection = useMissionConnectionStore.getState();
  if (recovery.reason !== "changed" || !check?.waiting || check.waiting.length < 2 ||
      !getMissionClient() || check.clientVersion !== getMissionClientVersion() ||
      connection.status === "disconnected" || connection.reconnects !== check.reconnects) return [];
  const changed = check.waiting.filter(row => row.changed);
  return changed.some(row => row.id === check.id) ? changed : [];
}

export function removeRecoveryDrafts(recovery: Recovery, ids: readonly string[]): void {
  if (useMissionBatch.getState().recovery !== recovery || !recovery.raw) return;
  const check = recovery.lastCheck;
  const selected = new Set(ids);
  if (!check?.waiting || !selected.size || selected.size >= check.waiting.length) return;
  const targets = removableRecoveryDrafts(recovery).filter(row => selected.has(row.id));
  if (targets.length !== selected.size) return;
  const saved = parseBatch(recovery.raw);
  if (!saved || saved.mode === "parallel" || targets.some(row =>
    row.position <= saved.through + 1 || saved.requests[row.position - 1]?.id !== row.id)) return;
  const next = { ...saved, requests: saved.requests.filter(row => !selected.has(row.id)) };
  const raw = JSON.stringify(next);
  if (!replaceSequence(recovery.raw, raw)) return reportWriteFailure(recovery);
  // 변경된 순서를 직접 확인하기 전에는 재연결로도 실행하지 않는다.
  const waiting = check.waiting.filter(row => !selected.has(row.id))
    .map((row, index) => ({ ...row, position: next.through + index + 2 }));
  const blocked = waiting.find(row => row.changed);
  showSequenceReview(next, {
    reason: blocked ? "changed" : "removed", raw, reviewQueue: next,
    lastCheck: {
      ...check, waiting, id: blocked?.id,
      mission: blocked?.mission?.archived_at ? undefined : blocked?.mission,
    },
  });
}

function hasStarted(mission: Mission, draftRevision: string): boolean {
  return mission.state !== "draft" && typeof mission.revision === "string" &&
    /^\d+$/.test(mission.revision) && /^\d+$/.test(draftRevision) && BigInt(mission.revision) > BigInt(draftRevision);
}

// 목록 갱신이 시작 응답보다 빠르거나 응답이 유실돼도 확인된 실행 상태를 유지한다.
// 로컬에서 제출을 막은 초안과 아직 순서를 기다리는 초안은 다른 곳에서 시작해도 집계하지 않는다.
export function batchExecutionState(entry: Entry, current: Mission) {
  if (entry.status === "sent") return current.state === "draft" ? null : current.state;
  if (entry.status !== "sending" && entry.status !== "unconfirmed" && entry.status !== "error") return null;
  if (entry.error instanceof StaleActionError) return null;
  return hasStarted(current, entry.mission.revision) ? current.state : null;
}

// 중단된 조회와 별도로 연결을 관찰한다. 이전 응답이 늦게 끝나도 새 구독은 유지한다.
function waitForParallelReconnect(raw: string, keepResults: boolean): void {
  const waiting: Recovery = { reason: "reconnecting", raw, parallel: true };
  const release = observeMissionConnection();
  const resume = () => {
    if (useMissionBatch.getState().recovery !== waiting || useMissionConnectionStore.getState().status !== "connected") return;
    void restoreMissionBatch(keepResults ? waiting : undefined);
  };
  const disconnect = subscribeMissionClient(() => {
    if (useMissionBatch.getState().recovery === waiting) useMissionBatch.setState({ recovery: null });
  });
  const unwatch = useMissionConnectionStore.subscribe(resume);
  const unsubscribe = useMissionBatch.subscribe(({ recovery }) => {
    if (recovery === waiting) return;
    unsubscribe();
    unwatch();
    disconnect();
    release();
  });
  useMissionBatch.setState({ recovery: waiting });
  // 끊김 알림 없이 연결 세대만 바뀐 경우에도 한 번 확인한다.
  resume();
}

function inspectSequence(sequence: Sequence, items: readonly Mission[], ids = new Set(sequence.requests.map(row => row.id))) {
  const byId = new Map<string, Mission>();
  for (const mission of items) if (ids.has(mission.id)) byId.set(mission.id, mission);
  const missions: Mission[] = [];
  const result = (reason: "unknown" | "changed" | "ready", id?: string, mission?: Mission) => {
    const waiting = sequence.requests.slice(sequence.through + 1).map((request, index) => {
      const current = byId.get(request.id);
      return { id: request.id, position: sequence.through + index + 2, mission: current, changed: !matchesQueuedDraft(request, current) };
    });
    const verifiedStarts = missions.slice(0, sequence.through + 1);
    return { missions, reason, details: { id, mission, verifiedStarts, waiting } };
  };
  for (const [i, request] of sequence.requests.entries()) {
    const mission = byId.get(request.id);
    if (!mission || mission.archived_at) return result("changed", request.id);
    if (i <= sequence.through) {
      // 전송 직후 종료됐다면 서버가 시작을 확인할 때까지 같은 초안을 재전송하지 않는다.
      if (!hasStarted(mission, request.revision)) {
        return result("unknown", request.id, mission);
      }
      if (i < sequence.through && mission.state !== "completed" &&
          !(request.skippedFailure && mission.state === "failed")) return result("changed", request.id, mission);
    } else if (!matchesQueuedDraft(request, mission)) {
      return result("changed", request.id, mission);
    }
    missions.push(mission);
  }
  return result("ready");
}

function sameReviewMission(a?: Mission, b?: Mission): boolean {
  return a === b || (a?.revision === b?.revision && a?.state === b?.state && a?.archived_at === b?.archived_at &&
    a?.title === b?.title && a?.repository_path === b?.repository_path);
}

// 복구가 멈춘 동안 관제의 새 전체 목록은 표시와 제외 대상만 갱신한다. 실행은 복구 요청에서만 진행한다.
function showSequenceReview(sequence: Sequence, pending: Recovery) {
  useMissionBatch.setState({ recovery: pending });
  const client = getMissionClient();
  const check = pending.lastCheck;
  if (!client || !check || useMissionBatch.getState().recovery !== pending ||
      check.clientVersion !== getMissionClientVersion() || check.reconnects !== useMissionConnectionStore.getState().reconnects) return;
  const canRead = missionReadGuard(client);
  const ids = new Set(sequence.requests.map(row => row.id));
  const stopLists = subscribeActiveMissionLists(client, (items, order) => {
    const previous = pending.lastCheck;
    if (!previous || !canRead() || useMissionBatch.getState().recovery !== pending || readBatchRecord(pending) === null) return;
    const { reason, details } = inspectSequence(sequence, items, ids);
    if ((reason === pending.reason || (reason === "ready" && pending.reason === "removed")) &&
        previous.id === details.id && sameReviewMission(previous.mission, details.mission) &&
        previous.verifiedStarts?.length === details.verifiedStarts.length &&
        previous.verifiedStarts?.every((m, i) => sameReviewMission(m, details.verifiedStarts[i])) &&
        previous.waiting?.every((row, i) => sameReviewMission(row.mission, details.waiting[i].mission))) return;
    pending = { ...pending, reason, lastCheck: { ...previous, ...details, listOrder: order } };
    useMissionBatch.setState({ recovery: pending });
  }, check.listOrder);
  const stop = () => {
    stopLists();
    unsubscribe();
    disconnect();
    unwatch();
  };
  const unsubscribe = useMissionBatch.subscribe(({ recovery }) => { if (recovery !== pending) stop(); });
  const disconnect = subscribeMissionClient(stop);
  const unwatch = useMissionConnectionStore.subscribe(() => { if (!canRead()) stop(); });
}

export async function restoreMissionBatch(expected?: Recovery): Promise<void> {
  const client = getMissionClient();
  const { batch, recovery } = useMissionBatch.getState();
  if (!client || batch || recovery?.reason === "checking") return;
  if (expected && expected !== recovery) return;
  const raw = readBatchRecord(recovery);
  if (raw === null) return;
  // 취소·제외가 저장되지 않은 대기열은 재연결만으로 실행하지 않는다.
  if (recovery?.reviewQueue && !expected) return;
  const sequence = parseBatch(raw);
  const parallel = sequence?.mode === "parallel";
  if (!sequence) {
    useMissionBatch.setState({ recovery: { reason: "invalid", raw } });
    return;
  }

  // 같은 기록의 마지막 조회 결과는 안내용으로만 보존한다. 실행 판단에는 새 응답만 쓴다.
  const release = observeMissionConnection();
  const canRead = missionReadGuard(client);
  const clientVersion = getMissionClientVersion();
  const { reconnects } = useMissionConnectionStore.getState();
  const previous = recovery?.lastCheck;
  const checking: Recovery = {
    reason: "checking", raw, parallel, reviewQueue: recovery?.reviewQueue,
    lastCheck: previous?.clientVersion === clientVersion && previous.reconnects === reconnects ? previous : undefined,
  };
  const current = () => useMissionBatch.getState().recovery === checking && canRead();
  let parallelCheck: ReturnType<typeof watchParallelRecovery>;
  const unavailable = () => {
    if (useMissionBatch.getState().recovery === checking && readBatchRecord(checking) !== null) {
      // 순차 실행과 사용자의 검토가 필요한 기록은 자동으로 이어가지 않는다.
      if (parallel && !checking.reviewQueue && !canRead() && getMissionClientVersion() === clientVersion) {
        return waitForParallelReconnect(raw, !!expected);
      }
      if (parallelCheck && !checking.reviewQueue && canRead()) return parallelCheck.failed();
      useMissionBatch.setState({ recovery: { ...checking, reason: "unavailable" } });
    }
  };
  // 끊긴 연결의 응답이 끝나지 않아도 새 연결에서 다시 확인할 수 있어야 한다.
  let stopLists: (() => void) | undefined;
  const stop = () => {
    stopLists?.();
    disconnect();
    unwatch();
    release();
  };
  const disconnect = subscribeMissionClient(() => {
    stop();
    if (useMissionBatch.getState().recovery === checking) {
      useMissionBatch.setState({ recovery: recovery?.reviewQueue ? recovery : null });
    }
  });
  const unwatch = useMissionConnectionStore.subscribe(() => {
    if (canRead()) return;
    stop();
    unavailable();
  });
  const accept = (items: readonly Mission[], order: number, alreadyApplied = false) => {
    if (!current()) return;
    if (readBatchRecord(checking) === null) return;
    if (sequence.mode === "parallel") {
      parallelCheck?.received(items);
      return;
    }
    const { missions, reason, details } = inspectSequence(sequence, items);
    if (reason !== "ready") return showSequenceReview(sequence, {
      ...checking, reason, lastCheck: { clientVersion, reconnects, listOrder: order, ...details },
    });
    if (!alreadyApplied) upsertMissionSummaries(missions);
    // 이전 연결의 더 높은 버전이 요약에 남아 있어도 새 목록에서 확인되지 않은 완료로 진행하지 않는다.
    const summaries = useMissionStore.getState().missions;
    const head = missions[sequence.through];
    const latest = summaries[head.id];
    if (latest?.state !== head.state || latest.archived_at !== head.archived_at ||
        missions.some((m, i) => i > sequence.through && !matchesQueuedDraft(m, summaries[m.id]))) return unavailable();
    useMissionBatch.setState({ recovery: null });
    runBatch(missions, sequence, raw, { afterOrder: order });
  };
  useMissionBatch.setState({ recovery: checking });
  let items: Mission[];
  let order: number;
  let stopWaiting: (() => void) | undefined;
  try {
    if (!current()) return unavailable();
    // 새 목록이나 기록 변경으로 확인이 끝나면 지연된 요청과 별개로 복구 호출도 끝낸다.
    const superseded = new Promise<null>(resolve => {
      stopWaiting = useMissionBatch.subscribe(({ recovery }) => {
        if (recovery !== checking) resolve(null);
      });
    });
    if (sequence.mode === "parallel") parallelCheck = watchParallelRecovery(sequence, raw, checking, !!expected, stop);
    const request = listAllMissions(client, false, current);
    order = currentMissionListOrder();
    if (sequence.mode !== "parallel") {
      // 복구 요청이 지연되는 동안 더 최신인 전체 목록을 받으면 그 목록으로 한 번만 확인한다.
      stopLists = subscribeActiveMissionLists(client, (newer, newerOrder) => {
        if (!current()) return;
        stop();
        accept(newer, newerOrder, true);
      });
    }
    const result = await Promise.race([request, superseded]);
    if (result === null) return;
    items = result;
  } catch {
    return unavailable();
  } finally {
    stopWaiting?.();
    stop();
  }
  accept(items, order);
}

function watchParallelRecovery(sequence: Parallel, raw: string, checking: Recovery, keepResults: boolean, stopCheck: () => void) {
  const client = getMissionClient();
  if (!client) return;
  const clientVersion = getMissionClientVersion();
  let { reconnects } = useMissionConnectionStore.getState();
  const ids = new Set(sequence.requests.map(request => request.id));
  let pending = checking;
  const reconcile = (list: readonly Mission[], fromCheck: boolean) => {
    const byId = new Map<string, Mission>();
    for (const mission of list) if (ids.has(mission.id)) byId.set(mission.id, mission);
    const rows = sequence.requests.map(({ id, revision }) => {
      const mission = byId.get(id);
      const confirmed = !!mission && !mission.archived_at && hasStarted(mission, revision);
      return { id, mission, confirmed };
    });
    const confirmed = rows.flatMap(row => row.confirmed && row.mission ? [row.mission] : []);
    // 후속 목록은 이미 요약에 반영됐다. 최초 복구 때만 확인된 항목을 넣는다.
    if (fromCheck) upsertMissionSummaries(confirmed);
    const summaries = useMissionStore.getState().missions;
    const mismatch = confirmed.some(m => summaries[m.id]?.state !== m.state || summaries[m.id]?.archived_at !== m.archived_at);
    // 실패 후 첫 정상 목록은 내용이 같아도 이전 결과 표시와 오류를 해제한다.
    const previous = pending.reason === "checking" || pending.reason === "unavailable" ? undefined : pending.lastCheck;
    if (previous && previous.mismatch === mismatch && previous.rows?.every((row, i) => {
      const next = rows[i];
      return row.confirmed === next.confirmed && sameReviewMission(row.mission, next.mission);
    })) return;
    if (mismatch || confirmed.length !== rows.length) {
      pending = {
        reason: mismatch ? "parallelMismatch" : "parallelUnknown", raw, parallel: true,
        lastCheck: { clientVersion, reconnects, rows, mismatch },
      };
      useMissionBatch.setState({ recovery: pending });
      return;
    }
    useMissionBatch.setState({ recovery: null });
    runBatch(confirmed, sequence, raw, { keepResults: keepResults || !fromCheck });
  };

  // 직접 조회가 지연되거나 실패해도 같은 연결의 이후 전체 목록으로 대조한다.
  const release = observeMissionConnection();
  const onList = (list: readonly Mission[]) => {
    if (pending.reviewQueue || useMissionBatch.getState().recovery !== pending) return;
    if (pending === checking) stopCheck();
    if (readBatchRecord(pending) !== null) reconcile(list, false);
  };
  let stopLists = subscribeActiveMissionLists(client, onList);
  const stop = () => {
    unsubscribe();
    unwatch();
    disconnect();
    stopLists();
    release();
  };
  const disconnect = subscribeMissionClient(() => {
    stop();
    if (pending.reason === "nextList" && useMissionBatch.getState().recovery === pending) {
      useMissionBatch.setState({ recovery: { ...pending, reason: "unavailable" } });
    }
  });
  const unwatch = useMissionConnectionStore.subscribe(state => {
    // 직접 조회 중의 재접속은 restoreMissionBatch에서 처리한다.
    if (pending === checking || useMissionBatch.getState().recovery !== pending) return;
    if (state.status === "disconnected") return stopLists();
    if (state.status !== "connected" || state.reconnects === reconnects) return;
    stopLists();
    if (readBatchRecord(pending) === null) return;
    // 새 구독은 재접속 전에 시작한 목록을 받지 않는다. 관제의 정상 갱신을 그대로 쓴다.
    reconnects = state.reconnects;
    stopLists = subscribeActiveMissionLists(client, onList);
    pending = { reason: "nextList", raw, parallel: true };
    useMissionBatch.setState({ recovery: pending });
  });
  const unsubscribe = useMissionBatch.subscribe(({ recovery }) => {
    if (recovery !== pending) stop();
  });
  return {
    received: (list: readonly Mission[]) => reconcile(list, true),
    failed: () => {
      pending = { ...checking, reason: "unavailable", lastCheck: checking.lastCheck ?? { clientVersion, reconnects } };
      useMissionBatch.setState({ recovery: pending });
    },
  };
}

export function startMissionBatch(missions: Mission[], mode: BatchMode): void {
  const { batch, recovery } = useMissionBatch.getState();
  if (batch || recovery || new Set(missions.map(m => m.id)).size !== missions.length || !missions.length) return;
  runBatch(missions, newBatch(missions, mode), null);
}

export function matchesQueuedDraft(queued: Pick<Mission, "revision">, latest: Mission | undefined, missing = false): boolean {
  return !missing && latest?.state === "draft" && !latest.archived_at && latest.revision === queued.revision;
}

// 데몬은 한 연결의 작업 요청을 차례로 처리하고, 시작 한 건은 Git을 여러 번 부른다(변경이 많은 저장소에서 건당
// 0.35초쯤). 병렬 시작을 한꺼번에 보내면 그 연결의 다른 작업 요청이(0.1.50까지의 데몬에서는 터미널 입력도) 전부 끝날
// 때까지 밀리고, 16건쯤부터는 뒤의 응답이 요청 제한 5초를 넘긴다. 데몬이 차례로 처리하므로 나눠 보내도 전체 시간은 같다.
const PARALLEL_STARTS_IN_FLIGHT = 3;

function runBatch(
  missions: Mission[], sequence: Sequence | Parallel, raw: string | null,
  { keepResults = false, afterOrder = 0 }: { keepResults?: boolean; afterOrder?: number } = {},
): void {
  const client = getMissionClient();
  if (!client) return;
  const mode = sequence.mode ?? "sequential";
  // 첫 요청은 대기 제외 대상이 아니다. 같은 초안들을 다시 실행해도 이전 묶음과 구분한다.
  const runId = sequence.requests[0].requestId;
  const through = sequence.through ?? (raw === null ? -1 : missions.length - 1);
  let entries: Entry[] = missions.map((mission, i) => ({ mission, status: i <= through ? "sent" : "waiting" }));
  let active = true;
  let interrupted = false;
  let unsubscribe: (() => void) | undefined;
  let stopObserving: (() => void) | undefined;
  const detach = (recovery: Recovery | null = null) => {
    if (!active) return;
    active = false;
    unsubscribe?.();
    stopObserving?.();
    disconnect();
    useMissionBatch.setState({ batch: null, recovery });
  };
  const disconnect = subscribeMissionClient(detach);
  const checkQueueRecord = () => {
    if (!active || raw === null) return;
    const record = inspectBatchRecord({ raw });
    if (typeof record === "string") return;
    if (record !== null) return detach(record);
    // 다른 창에서 이미 취소했다. 저장소를 다시 쓰지 않고 전송한 요청의 결과는 계속 받는다.
    raw = null;
    stopObserving?.();
    skipWaiting();
  };
  const save = (next: string | null, { finishingParallel = false } = {}) => {
    if (!replaceSequence(raw, next)) {
      // 초안을 선택하는 동안 다른 창이 먼저 시작했을 수 있다.
      if (raw === null) {
        detach(unexpectedBatchRecord() ?? { reason: "storage", raw, parallel: mode === "parallel" });
        return false;
      }
      // 다른 창이 먼저 기록을 정리해도 이 창에서 확인한 병렬 실행 결과와 늦은 응답은 유지한다.
      if (finishingParallel) {
        const record = inspectBatchRecord({ raw });
        if (typeof record !== "string" && record?.reason !== "storage") {
          raw = null;
          stopObserving?.();
          return true;
        }
      }
      // 저장소 알림이 도착하기 전에 다음 순서로 넘어가도 같은 취소·교체 처리를 적용한다.
      if (mode === "sequential") {
        checkQueueRecord();
        if (!active || raw === null) return false;
      }
      detach();
      reportWriteFailure({ reason: "storage", raw, parallel: mode === "parallel" });
      return false;
    }
    raw = next;
    if (raw === null) stopObserving?.();
    return true;
  };
  const dismiss = () => {
    if (!active) return;
    // 결과를 읽는 동안 바뀐 기록은 닫는 시점에 다시 확인만 한다.
    if (raw === null) return detach(unexpectedBatchRecord());
    if (save(null)) detach();
  };
  let failure: Batch["failure"];
  const publish = () => useMissionBatch.setState({ batch: { runId, mode, entries, failure, removeWaiting, stopWaiting, dismiss } });
  function removeWaiting(missionId: string) {
    if (!active || sequence.mode === "parallel") return;
    const index = entries.findIndex(entry => entry.mission.id === missionId && entry.status === "waiting");
    if (index <= sequence.through) return;
    // 제출된 구간은 그대로 두고 남은 요청의 ID와 순서를 보존한다.
    const requests = sequence.requests.filter((_, i) => i !== index);
    const hasWaiting = requests.length > sequence.through + 1;
    if (!save(hasWaiting ? JSON.stringify({ ...sequence, requests }) : null)) return;
    sequence.requests = requests;
    entries = entries.filter((_, i) => i !== index);
    if (!hasWaiting) {
      unsubscribe?.();
      failure = undefined;
    }
    publish();
  }
  function stopWaiting() {
    if (!active || (raw && !save(null))) return;
    skipWaiting();
  }
  function skipWaiting() {
    failure = undefined;
    unsubscribe?.();
    entries = entries.map(entry => entry.status === "waiting" ? { ...entry, status: "skipped" } : entry);
    publish();
  }

  const sendStart = inFlightLimit(PARALLEL_STARTS_IN_FLIGHT);
  const start = async (index: number) => {
    if (!active || interrupted || entries[index].status !== "waiting") return;
    const { mission, missing } = entries[index];
    const set = (status: Entry["status"], error?: unknown) => {
      entries = entries.map((entry, i) => i === index ? { mission, status, error } : entry);
      publish();
    };
    try {
      // 누락되거나 변경된 초안은 전송 중으로 표시하지 않고 기존 오류 처리로 넘긴다.
      const latest = useMissionStore.getState().missions[mission.id];
      if (!matchesQueuedDraft(mission, latest, missing)) {
        throw new StaleActionError();
      }
      if (sequence.mode !== "parallel") {
        sequence.through = index;
        if (!save(JSON.stringify(sequence))) return;
      }
      set("sending");
      const result = await sendStart(() => {
        // 차례를 기다리는 사이 연결이 끊기거나 묶음이 물러났으면 보내지 않는다(아래 catch가 조용히 끝낸다).
        if (!active || interrupted) throw new StaleActionError();
        return client.missionControl({
          request_id: sequence.requests[index].requestId, mission_id: mission.id, expected_revision: mission.revision, action: "start",
        });
      });
      if (!active || interrupted) return;
      set("sent");
      syncMissionFromHint(mission.id, result.event_seq);
      void useMissionStore.getState().refreshSummaries();
    } catch (error) {
      if (!active || interrupted) return;
      set("error", error);
      if (mode === "sequential") stopWaiting();
      return;
    }
    if (mode === "sequential") watch(index);
  };

  const watch = (index: number) => {
    if (entries[index + 1]?.status !== "waiting") {
      if (raw) save(null);
      return;
    }
    const { mission } = entries[index];
    // 시작 응답은 완료가 아니다. 구독 전에 도착한 상태 변경도 확인한다.
    let advancing = false;
    const advance = () => {
      if (!active || interrupted) return;
      const state = useMissionStore.getState().missions[mission.id]?.state;
      if (failure) {
        if (state === "failed") return;
        failure = undefined;
        publish();
      }
      if (state === "completed") {
        // 같은 응답의 요약 변경이 전체 목록보다 먼저 전달된다. 대기 초안 대조를 마친 뒤 한 번만 시작한다.
        if (advancing) return;
        advancing = true;
        queueMicrotask(() => {
          advancing = false;
          if (!active || interrupted || entries[index + 1]?.status !== "waiting" ||
              useMissionStore.getState().missions[mission.id]?.state !== "completed") return;
          unsubscribe?.();
          void start(index + 1);
        });
      } else if (state === "failed") {
        const resume = (nextId: string) => {
          if (!active || failure?.resume !== resume) return;
          // 화면 갱신 전에 누른 계속 버튼으로 다른 초안을 시작하거나 남은 대기를 취소하지 않는다.
          const next = entries[index + 1];
          if (next?.status !== "waiting" || next.mission.id !== nextId ||
              !matchesQueuedDraft(next.mission, useMissionStore.getState().missions[nextId], next.missing)) return;
          unsubscribe?.();
          failure = undefined;
          sequence.requests[index].skippedFailure = true;
          void start(index + 1);
        };
        failure = { mission, resume };
        publish();
      } else if (state === "cancelled") {
        stopWaiting();
      }
    };
    unsubscribe = useMissionStore.subscribe(advance);
    advance();
  };

  if (mode === "parallel") {
    const clearFinished = () => {
      const current = useMissionStore.getState().missions;
      if (!entries.every(entry => {
        const latest = current[entry.mission.id];
        const state = latest && batchExecutionState(entry, latest);
        return state && isFinishedMissionState(state);
      })) return false;
      unsubscribe?.();
      save(null, { finishingParallel: true });
      return true;
    };
    unsubscribe = useMissionStore.subscribe(clearFinished);
    if (raw !== null) {
      // 앱 시작 시 끝난 기록은 정리하되 재접속 직후에는 확인한 결과를 보여 준다.
      if (clearFinished() && !keepResults) dismiss();
      else if (active) publish();
      return;
    }
  }

  // 창이 닫혀 있어도 순차 대기열이나 병렬 시작 응답이 남아 있으면 연결을 관찰한다.
  const release = observeMissionConnection();
  const sameConnection = missionReadGuard(client);
  if (!sameConnection()) {
    release();
    detach(raw ? { reason: "unavailable", raw, parallel: mode === "parallel" } : null);
    return;
  }
  const unwatch = useMissionConnectionStore.subscribe(({ status }) => {
    if (!active || !raw || sameConnection()) return;
    if (status === "disconnected") {
      if (interrupted) return;
      interrupted = true;
      unsubscribe?.();
      failure = undefined;
      entries = entries.map(entry => entry.status === "sending" ? { ...entry, status: "unconfirmed" } : entry);
      publish();
      return;
    }
    if (status !== "connected") return;
    // 전송 여부가 모호하면 재전송하지 않는다. 다른 창에서 교체한 기록도 자동으로 이어가지 않는다.
    const saved: Recovery = { reason: "unavailable", raw, parallel: mode === "parallel" };
    detach(saved);
    void restoreMissionBatch(saved);
  });
  // 요약 캐시에 삭제된 초안이 남아도 관제 창과 무관하게 전체 활성 목록에서 대기 대상을 확인한다.
  const stopLists = mode === "sequential" ? subscribeActiveMissionLists(client, items => {
    if (!active || interrupted || !sameConnection()) return;
    const missing = new Set<string>();
    for (const entry of entries) if (entry.status === "waiting") missing.add(entry.mission.id);
    if (!missing.size) return;
    for (const item of items) {
      if (missing.delete(item.id) && !missing.size) break;
    }
    let next: Entry[] | undefined;
    for (const [i, entry] of entries.entries()) {
      if (entry.status !== "waiting") continue;
      const absent = missing.has(entry.mission.id);
      if (!!entry.missing === absent) continue;
      next ??= entries.slice();
      next[i] = { ...entry, missing: absent };
    }
    if (next) {
      entries = next;
      publish();
    }
  }, afterOrder) : undefined;
  const onQueueStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === BATCH_KEY) checkQueueRecord();
  };
  const watchStorage = mode === "sequential" && typeof window !== "undefined";
  if (watchStorage) window.addEventListener("storage", onQueueStorage);
  stopObserving = () => {
    if (watchStorage) window.removeEventListener("storage", onQueueStorage);
    stopLists?.();
    unwatch();
    release();
  };
  if (mode === "parallel") {
    // 병렬 요청은 첫 전송 전에 한 번에 기록한다. 복원 시에는 위에서 조회만 하고 반환한다.
    if (!save(JSON.stringify(sequence))) return;
    void Promise.all(missions.map((_, i) => start(i))).then(() => {
      // 끊긴 뒤 도착한 응답으로 재접속 관찰을 끝내지 않는다.
      if (!interrupted) stopObserving?.();
    });
  } else if (through >= 0) {
    publish();
    watch(through);
  } else void start(0);
}
