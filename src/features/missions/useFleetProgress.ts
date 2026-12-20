import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import { RpcClientError, type MissionProgress } from "../daemon/client";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { missionReadGuard, syncRetryDelayMs, useMissionConnectionStore } from "./missionConnection";

type Request = { mission: Mission; failures: number; due: number; awaitingSummary?: boolean };
type InFlight = { job: Request; latest: Mission };
type SummaryWait = { revision: bigint; due: number; expired?: boolean };
// Allow the debounced list refresh and its retry to finish before offering a manual check.
const summaryWaitMs = 3000;
type ProgressSource = ReturnType<typeof createProgressSource>;
type ProgressChange = "none" | "cached" | "visible";

// mission.progress는 할 일과 실행 모델만 집계한다. 시간·활동만 전진한 경우에만
// 이전 집계와 재시도를 이어가고, 같은 버전의 교체 객체와 구버전 서버는 구분한다.
function sameProgress(before: Mission, after: Mission) {
  return before === after || (after.semantic_revision != null &&
    after.semantic_revision === (before.semantic_revision ?? before.revision) &&
    /^\d+$/.test(before.revision) && /^\d+$/.test(after.revision) && BigInt(after.revision) > BigInt(before.revision));
}

export const FleetProgressContext = createContext<ProgressSource | null>(null);

export function useFleetProgressSource(refresh: string): ProgressSource {
  const shared = useContext(FleetProgressContext);
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient, getMissionClient);
  return useMemo(() => {
    if (shared && shared.client === client && shared.refresh === refresh) return shared;
    return createProgressSource(client, refresh);
  }, [shared, client, refresh]);
}

// 정렬이 바뀌어도 키보드 탐색 위치와 상세로 연 작업, 일괄 선택을 각각 유지한다.
export function useFleetWindow(missions: Mission[], limit: number, cursor?: string,
  checked?: ReadonlySet<string> | null, inspected?: string) {
  // Moving within the page must not rebuild room groups or rescan the RPC queue.
  const page = useMemo(() => {
    const visible = missions.slice(0, limit);
    const ids = missions.length > limit ? new Set(visible.map(m => m.id)) : null;
    return { window: { visible, next: missions[limit] }, ids };
  }, [missions, limit]);
  const outsideCursor = page.ids && cursor && !page.ids.has(cursor) ? cursor : undefined;
  const outsideInspector = page.ids && inspected && !page.ids.has(inspected) ? inspected : undefined;
  return useMemo(() => {
    if (!page.ids || (!outsideCursor && !outsideInspector && !checked?.size)) return page.window;
    const retained = new Set<string>();
    if (outsideCursor) retained.add(outsideCursor);
    if (outsideInspector) retained.add(outsideInspector);
    if (checked) {
      for (const id of checked) if (!page.ids.has(id)) retained.add(id);
    }
    if (!retained.size) return page.window;
    const visible = page.window.visible.slice();
    let next: Mission | undefined;
    for (let i = limit; i < missions.length; i++) {
      const m = missions[i];
      if (retained.delete(m.id)) visible.push(m);
      else next ??= m;
      if (!retained.size && next) break;
    }
    return { visible, next };
  }, [page, missions, limit, outsideCursor, outsideInspector, checked]);
}

// Cards and rooms alternate in the same dashboard. Keep the current RPC alive
// across that handoff, but schedule work only for the mounted view.
function createProgressSource(client: ReturnType<typeof getMissionClient>, refresh: string) {
  const canRead = missionReadGuard(client);
  const cache = new Map<string, { mission: Mission; row: MissionProgress }>();
  // Keep retry deadlines across searches and view changes without scheduling hidden work.
  const deferred = new Map<string, Request>();
  // 목록이 중간 버전으로 교체되거나 검색에서 잠시 빠져도 최초 대기 시한을 유지한다.
  const summaryWaits = new Map<string, SummaryWait>();
  const queue = new Map<string, Request>();
  // 마지막 수동 재확인의 대상만 추적한다. 같은 묶음의 최초 조회나 자동 재시도는 제외한다.
  const rechecked = new Map<string, Request>();
  let visible: Mission[] = [];
  let invalidated = false;
  const listeners = new Set<() => void>();
  let snapshot = { failed: 0, retrying: 0, recovered: 0 };
  let pending: Map<string, InFlight> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt = Infinity;

  function pendingSummary(mission: Mission) {
    const wait = summaryWaits.get(mission.id);
    return wait && /^\d+$/.test(mission.revision) && BigInt(mission.revision) < wait.revision ? wait : undefined;
  }

  function awaitSummary(job: Request, wait: SummaryWait) {
    job.awaitingSummary = !wait.expired;
    job.due = wait.expired ? Infinity : wait.due;
    // 버전 대기는 작업 ID로만 관리한다. 이전 객체의 일반 재시도 상태는 남기지 않는다.
    deferred.delete(job.mission.id);
  }

  // 여러 전체 목록이 한 번에 렌더링돼도 중간에 빠진 작업은 같은 버전의 이전 응답을 쓰지 않는다.
  function checkList(items: readonly Mission[]) {
    if (!client?.missionProgress) return;
    const missing = new Set(cache.keys());
    for (const id of queue.keys()) missing.add(id);
    for (const id of rechecked.keys()) missing.add(id);
    for (const id of deferred.keys()) missing.add(id);
    for (const id of summaryWaits.keys()) missing.add(id);
    if (pending) for (const id of pending.keys()) missing.add(id);
    if (!missing.size) return;
    for (const mission of items) {
      if (mission.archived_at === null && missing.delete(mission.id) && !missing.size) return;
    }
    for (const id of missing) {
      cache.delete(id);
      queue.delete(id);
      rechecked.delete(id);
      deferred.delete(id);
      summaryWaits.delete(id);
      pending?.delete(id);
    }
    if (visible.some(m => missing.has(m.id))) invalidated = true;
  }

  function reconcileSummaries(listed: ReadonlyMap<string, Mission>) {
    if (!client?.missionProgress) return;
    // 검색으로 숨긴 작업은 유지하되 실제 목록에서 제외·보관된 작업은 즉시 비운다.
    for (const [id, entry] of cache) {
      const mission = listed.get(id);
      if (mission === entry.mission) continue;
      if (!mission || mission.archived_at !== null || !sameProgress(entry.mission, mission)) cache.delete(id);
      else entry.mission = mission;
    }
    for (const [id, job] of deferred) {
      const mission = listed.get(id);
      if (!mission || mission.archived_at !== null || !sameProgress(job.mission, mission)) {
        deferred.delete(id);
        // 다른 보기를 연 동안 새 버전의 응답을 받아도 이전 버전의 재확인으로 집계하지 않는다.
        rechecked.delete(id);
      } else if (pending?.get(id)?.job !== job) job.mission = mission;
    }
    for (const id of summaryWaits.keys()) {
      const mission = listed.get(id);
      if (mission?.archived_at !== null || !pendingSummary(mission)) summaryWaits.delete(id);
    }
    // 조회 도중 검색에서 빠진 작업도 최신 요약과 비교한다. 목록에서 삭제되면 응답을 무시한다.
    if (pending) {
      for (const [id, request] of pending) {
        const mission = listed.get(id);
        if (mission?.archived_at === null) request.latest = mission;
        else pending.delete(id);
      }
    }
    // 최종 목록이 이전과 같으면 카드·3D가 표시 배열을 재사용해 show가 호출되지 않는다.
    if (invalidated) show(visible.filter(m => listed.get(m.id)?.archived_at === null), true);
  }

  function schedule() {
    if (!canRead()) {
      clearTimeout(timer);
      wakeAt = Infinity;
      return;
    }
    if (!listeners.size || document.hidden) return;
    // A slow RPC blocks the next batch, but not local summary deadlines.
    if (pending && !snapshot.retrying && wakeAt === Infinity) return;
    let next = Infinity;
    for (const job of queue.values()) {
      if (!pending || job.awaitingSummary) next = Math.min(next, job.due);
    }
    if (next === wakeAt) return;
    clearTimeout(timer);
    wakeAt = next;
    if (next === Infinity) return;
    timer = setTimeout(read, Math.max(0, next - Date.now()));
  }

  function countRecovered() {
    // 카드와 3D 사이에 구독이 비면 응답은 캐시에만 반영하고, 다음 보기의 표시 대상이 정해진 뒤 집계한다.
    if (!listeners.size) return 0;
    let recovered = 0;
    for (const [id, job] of rechecked) {
      if (queue.get(id) === job) continue;
      // 목록에서 제외되거나 새 버전으로 교체된 작업은 재확인 성공으로 세지 않는다.
      if (!queue.has(id) && cache.has(id)) recovered++;
      else rechecked.delete(id);
    }
    if (recovered && recovered === rechecked.size) rechecked.clear();
    return recovered;
  }

  function report(progress: ProgressChange = "none") {
    let failed = 0, retrying = 0;
    for (const job of queue.values()) {
      if (job.due === Infinity) failed++;
      else if (job.awaitingSummary || deferred.get(job.mission.id) === job) retrying++;
    }
    const recovered = countRecovered();
    const notifyView = progress === "visible" || failed !== snapshot.failed || retrying !== snapshot.retrying
      || recovered !== snapshot.recovered;
    if (!notifyView && progress === "none") return;
    // A render switching back to a cached mission must still see a new snapshot
    // if the response landed between render and subscription.
    snapshot = { failed, retrying, recovered };
    if (!notifyView) return;
    for (const notify of listeners) notify();
  }

  async function read() {
    wakeAt = Infinity;
    if (!listeners.size || document.hidden || !client?.missionProgress || !canRead()) return;
    const batch = new Map<string, InFlight>();
    const now = Date.now();
    let expired = false;
    for (const [id, job] of queue) {
      if (job.due > now) continue;
      if (job.awaitingSummary) {
        // 시한이 지난 뒤에도 중간 버전이 재확인 버튼을 자동 조회로 바꾸지 않게 한다.
        const wait = summaryWaits.get(id);
        if (wait) wait.expired = true;
        job.awaitingSummary = false;
        job.due = Infinity;
        expired = true;
        continue;
      }
      if (pending) continue;
      batch.set(id, { job, latest: job.mission });
      if (batch.size === 50) break;
    }
    if (expired) report();
    if (!batch.size) return schedule();
    pending = batch;
    schedule();
    let retryable = false;
    let change: ProgressChange = "none";
    try {
      const { items } = await client.missionProgress({ mission_ids: [...batch.keys()] });
      if (!canRead()) return;
      for (const row of items) {
        const request = batch.get(row.mission_id);
        if (!request) continue;
        const { job, latest } = request;
        const id = row.mission_id;
        if (row.revision === job.mission.revision) {
          if (!sameProgress(job.mission, latest)) continue;
        } else {
          const revision = /^\d+$/.test(row.revision) ? BigInt(row.revision) : undefined;
          if (revision === undefined || !/^\d+$/.test(job.mission.revision) || revision <= BigInt(job.mission.revision)) continue;
          if (!/^\d+$/.test(latest.revision)) continue;
          if (revision > BigInt(latest.revision)) {
            batch.delete(id);
            deferred.delete(id);
            const wait = { revision, due: Date.now() + summaryWaitMs };
            summaryWaits.set(id, wait);
            const current = queue.get(id);
            if (current) awaitSummary(current, wait);
            if (change === "none") change = "cached";
            continue;
          }
          // 요청 뒤 상태가 바뀌어도 그 변경부터 현재까지는 시간·활동만 다르다.
          // 구버전 데몬은 마지막 상태 변경을 알 수 없어 최신 버전만 사용한다.
          if (row.revision !== latest.revision) {
            const semantic = latest.semantic_revision;
            if (semantic == null || !/^\d+$/.test(semantic) || revision < BigInt(semantic)) continue;
          }
        }
        cache.set(id, { mission: latest, row });
        batch.delete(id);
        deferred.delete(id);
        if (queue.get(id) === job || queue.get(id)?.mission === latest) {
          queue.delete(id);
          change = "visible";
        } else if (change === "none") change = "cached";
      }
    } catch (error) {
      retryable = error instanceof RpcClientError && error.retryable;
    } finally {
      pending = null;
      if (canRead()) {
        // Only unanswered jobs remain. Hidden jobs never contribute to the notice or timer.
        for (const { job, latest } of batch.values()) {
          if (!sameProgress(job.mission, latest)) continue;
          job.mission = latest;
          job.due = retryable && job.failures < 2 ? Date.now() + syncRetryDelayMs(job.failures++) : Infinity;
          deferred.set(latest.id, job);
        }
        report(change);
        schedule();
      }
    }
  }

  function show(missions: Mission[], redraw = false) {
    if (!client?.missionProgress) return;
    visible = missions;
    invalidated = false;
    const wanted = new Set(missions.map(m => m.id));
    for (const id of queue.keys()) if (!wanted.has(id)) queue.delete(id);
    for (const id of rechecked.keys()) if (!wanted.has(id)) rechecked.delete(id);
    const due = Date.now() + 100;
    for (const mission of missions) {
      const { id } = mission;
      if (progress(mission)) {
        queue.delete(id);
        continue;
      }
      const previous = queue.get(id);
      if (previous?.mission === mission) continue;
      const active = pending?.get(id)?.job;
      if (active && sameProgress(active.mission, mission)) {
        queue.set(id, active);
        continue;
      }
      const waiting = deferred.get(id);
      if (waiting && sameProgress(waiting.mission, mission)) {
        waiting.mission = mission;
        queue.set(id, waiting);
        continue;
      }
      // Keep the first deadline but let other cards get their first result.
      const job = { mission, failures: 0, due: Math.min(previous?.due ?? Infinity, due) };
      const wait = pendingSummary(mission);
      if (wait) awaitSummary(job, wait);
      else summaryWaits.delete(id);
      queue.delete(id);
      queue.set(id, job);
    }
    report(redraw ? "visible" : "none");
    schedule();
  }

  function retry() {
    if (!canRead()) return;
    rechecked.clear();
    for (const job of queue.values()) {
      if (job.due !== Infinity) continue;
      rechecked.set(job.mission.id, job);
      // Keep the retry visible through scheduling, view changes and the pending request.
      summaryWaits.delete(job.mission.id);
      job.due = Date.now();
      job.failures = 0;
      deferred.set(job.mission.id, job);
    }
    report();
    schedule();
  }

  function visibility() {
    clearTimeout(timer);
    wakeAt = Infinity;
    schedule();
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);
    if (listeners.size === 1) document.addEventListener("visibilitychange", visibility);
    return () => {
      listeners.delete(notify);
      if (listeners.size) return;
      document.removeEventListener("visibilitychange", visibility);
      clearTimeout(timer);
      wakeAt = Infinity;
      visible = [];
      invalidated = false;
      queue.clear();
      report();
    };
  }

  function progress(mission: Mission) {
    const entry = cache.get(mission.id);
    return entry && sameProgress(entry.mission, mission) ? entry.row : undefined;
  }

  function retryState(mission: Mission) {
    const job = deferred.get(mission.id);
    if (job && sameProgress(job.mission, mission)) return job.due === Infinity ? "unavailable" : "retrying";
    const wait = pendingSummary(mission);
    if (wait) return wait.expired ? "unavailable" : "retrying";
  }

  return { client, refresh, subscribe, getSnapshot: () => snapshot, show, checkList, reconcileSummaries, retry, progress, retryState };
}

export function useFleetProgress(visible: Mission[], refresh: string) {
  const source = useFleetProgressSource(refresh);
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  // 연결이 끊기면 표시 목록이 같아도 예약을 취소한다. 복구 시 새 refresh 키로 다시 읽는다.
  useEffect(() => { source.show(visible); }, [source, visible, disconnected]);
  // 실패 건수가 같아도 새 진행률이 도착하면 카드의 표시 내용을 다시 계산해야 한다.
  return useMemo(() => ({
    disconnected, failed: snapshot.failed, retrying: disconnected ? 0 : snapshot.retrying, recovered: disconnected ? 0 : snapshot.recovered,
    retry: disconnected ? undefined : source.retry, progress: source.progress, retryState: source.retryState,
  }), [source, snapshot, disconnected]);
}
