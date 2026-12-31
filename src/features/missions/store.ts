/**
 * missionStore (05-ui §2): daemon mission snapshot의 normalized map과
 * mission별 atSeq/revision/loading/error/dirty를 관리한다.
 *
 * 정본은 daemon의 불변 snapshot이다 — 이 store는 참조만 담는다. 대화 본문
 * (Message.body_ref의 bytes)과 artifact bytes는 절대 저장하지 않고, 필요한
 * 화면이 ref로 다시 읽는다. snapshot 적용은 pagination 전체를 모은 뒤
 * 한 번의 setState로 원자 교체한다(05 §10) — 중간 상태를 그리지 않는다.
 */

import { create } from "zustand";
import type { DaemonEventStream } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import type { MissionListParams } from "../../generated/MissionListParams";
import type { MissionListResult } from "../../generated/MissionListResult";
import type { MissionSnapshotParams } from "../../generated/MissionSnapshotParams";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { Candidate } from "../../generated/Candidate";
import type { Decision } from "../../generated/Decision";
import type { Finding } from "../../generated/Finding";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Task } from "../../generated/Task";
import type { Verification } from "../../generated/Verification";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { missionsAvailable } from "./capability";
import { observeMissionConnection, useMissionConnectionStore } from "./missionConnection";
import { getMissionClientVersion } from "./clientAccess";
import { newerMission } from "./missionStatus";
import { forgetListReads, trackListRead } from "./slowListRead";
import { startMissionNotifications } from "../notifications/missionNotifications";
import { startDecisionAutopilot } from "./decisionAutopilot";

/** mission 동기화에 필요한 최소 client 표면(시험 seam). */
export interface MissionSyncClient {
  readonly events: DaemonEventStream;
  missionList(params: MissionListParams): Promise<MissionListResult>;
  missionSnapshot(params: MissionSnapshotParams): Promise<SnapshotPage>;
}

export interface MissionSyncStatus {
  /** 실제 상세 조회 전에는 미정, 첫 스냅샷을 적용한 뒤에는 갱신 중에도 true. */
  hasSnapshot?: boolean;
  /** 완료된 상세 조회를 시작한 연결. 응답 도착 시점의 연결과 다를 수 있다. */
  snapshotConnection?: { clientVersion: number; reconnects: number };
  /** 적용 완료된 snapshot의 watermark(U64 wire string). */
  atSeq: string;
  revision: string;
  loading: boolean;
  error: string | null;
  /** mission.changed hint가 atSeq보다 새 도착했음 — 재동기화 대상(05 §10). */
  dirty: boolean;
  /** 본 적 있는 hint 중 최대값(atSeq 이하면 null로 정규화). */
  hintSeq: string | null;
}

export interface MissionStoreState {
  missions: Record<string, Mission>;
  tasks: Record<string, Task>;
  runs: Record<string, Run>;
  execs: Record<string, ExecRecord>;
  decisions: Record<string, Decision>;
  messages: Record<string, Message>;
  candidates: Record<string, Candidate>;
  verifications: Record<string, Verification>;
  /** 결과 화면(05 §9 findings 섹션)용 snapshot Finding 투영. */
  findings: Record<string, Finding>;
  /** mission별 동기화 상태. 목록에만 있고 snapshot을 안 뽑은 mission은 없다. */
  sync: Record<string, MissionSyncStatus>;
  listLoading: boolean;
  listError: string | null;

  /** mission.snapshot pagination을 모두 모아 원자 적용한다. 만료되면 처음부터 다시. */
  syncMission(missionId: string, reason?: "reconnect"): Promise<void>;
  /** mission.changed hint — atSeq보다 새로울 때만 dirty를 켠다. */
  applyEventHint(missionId: string, latestSeq: string): void;
  /** mission.list pagination(보관 제외) — missions map에 upsert. */
  loadList(): Promise<Mission[]>;
  /**
   * 백그라운드 요약 갱신: mission.list 요약(보관 제외)으로 missions map만 고친다.
   * snapshot을 뽑지 않고, 목록 화면의 loading/error도 건드리지 않는다. 이미 더
   * 새로운(revision) mission은 되돌리지 않는다. 같은 연결에서 진행 중이면 "한 번 더" 표시를 남기고
   * 같은 약속을 돌려준다 — 진행 중인 조회는 그 뒤의 변경을 담지 못했을 수 있으므로,
   * 끝나면 한 번 더 읽고 나서 약속을 푼다. 연결이 바뀐 응답은 버리고 false를 반환한다.
   */
  refreshSummaries(): Promise<boolean>;
  /**
   * 탭 없는 작업을 한 번만 읽는다(후속 작업의 이전 결과 확인 등): snapshot을 한 번 모아 그 작업의
   * Mission(더 새로운 것은 지킨다)과 Candidate만 넣는다. 동기화 기록(sync)을 만들지 않으므로
   * 이후 mission.changed 힌트가 이 작업을 전체 재동기화 대상으로 삼지 않는다. 성공하면 true.
   */
  peekMission(missionId: string): Promise<boolean>;
}

/** 요약 갱신(mission.list) 한 번에 읽는 페이지 크기. */
const SUMMARY_PAGE_LIMIT = 50;
/**
 * 동기화 기록이 없는 작업의 mission.changed 힌트를 모으는 창. 실행 중인 작업은
 * 이벤트마다 힌트를 보내므로, 창 안의 힌트들은 목록 요약 한 번으로 합친다.
 */
export const SUMMARY_REFRESH_DELAY_MS = 1000;

/** snapshot 만료(SNAPSHOT_EXPIRED) 시 처음부터 다시 모을 수 있는 최대 시도. */
const SNAPSHOT_MAX_ATTEMPTS = 3;

/**
 * startMissionSync가 연결한 client. store 동작은 이것만 쓴다 — 컴포넌트가
 * client를 갖고 다니지 않게 한다(Workbench 마운트가 한 번만 연결).
 */
let syncClient: MissionSyncClient | null = null;
/** 연결마다 세대가 다르다 — 같은 client로 다시 연결해도 이전 응답은 적용하지 않는다. */
let syncGeneration = 0;
/** 개발 화면에서 데이터를 초기화해도 현재 연결의 변경 알림은 계속 받는다. */
let snapshotReset = 0;
/** mission별 진행 중 sync — 중복 호출은 같은 약속으로 합친다. */
const inFlight = new Map<string, { generation: number; task: Promise<void>; invalidate: () => void }>();
/** 연결 해제로 중단된 조회는 다음 연결에서 다시 읽는다. */
const retryOnConnect = new Set<string>();
/** 진행 중인 요약 갱신(하나만). */
let summaryInFlight: Promise<boolean> | null = null;
/** 요약 갱신이 진행 중일 때 새 요청이 왔다 — 끝나면 한 번 더 읽는다. */
let summaryAgain = false;
let summaryGeneration = 0;

// 끊긴 연결의 조회가 끝나지 않아도 새 연결은 즉시 목록을 읽을 수 있다.
function invalidateSummaryRefresh(): void {
  summaryGeneration++;
  summaryInFlight = null;
  summaryAgain = false;
  forgetListReads();
}

// 관제 목록과 백그라운드 요약은 별도로 조회한다. 같은 버전의 응답은 조회 시작 순서로 구분한다.
let listSequence = 0;
type ListRequest = { order: number; archived: boolean; client: Pick<MissionSyncClient, "missionList"> };
const listRequests = new WeakMap<readonly Mission[], ListRequest>();
const appliedOrder = new WeakMap<Mission, number>();
const activeListOrder = new WeakMap<ListRequest["client"], number>();
const activeListListeners = new Set<(items: readonly Mission[], request: ListRequest) => void>();

export function currentMissionListOrder(): number {
  return listSequence;
}

// 기본은 구독 이후 시작한 전체 활성 목록만 전달한다. 대기열은 이미 반영한 목록 이후부터 이어 받는다.
export function subscribeActiveMissionLists(
  client: ListRequest["client"], receive: (items: readonly Mission[], order: number) => void, afterOrder = listSequence,
) {
  let latest = Math.max(afterOrder, activeListOrder.get(client) ?? 0);
  const listener = (items: readonly Mission[], request: ListRequest) => {
    if (request.client !== client || request.order <= latest) return;
    latest = request.order;
    receive(items, request.order);
  };
  activeListListeners.add(listener);
  return () => { activeListListeners.delete(listener); };
}

function publishActiveList(items: readonly Mission[]) {
  const request = listRequests.get(items);
  if (!request || request.archived || request.order <= (activeListOrder.get(request.client) ?? 0)) return;
  activeListOrder.set(request.client, request.order);
  for (const listener of activeListListeners) listener(items, request);
}

async function collectListPages(
  client: Pick<MissionSyncClient, "missionList">, archived: boolean, current?: () => boolean,
): Promise<Mission[]> {
  const items: Mission[] = [];
  listRequests.set(items, { order: ++listSequence, archived, client });
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    // 화면이 닫히거나 연결이 바뀌면 다음 페이지를 요청하거나 부분 목록을 반환하지 않는다.
    if (current && !current()) throw new DOMException("Mission list request superseded", "AbortError");
    const page = await client.missionList({ cursor, limit: SUMMARY_PAGE_LIMIT, archived });
    items.push(...page.items);
    cursor = page.next_cursor;
    if (cursor !== null) {
      if (seenCursors.has(cursor)) throw new Error("Mission list cursor repeated");
      seenCursors.add(cursor);
    }
  } while (cursor !== null);
  return items;
}

/** 목록 요약을 missions map에 넣는다 — 더 새로운 snapshot mission은 지킨다. 바뀐 것이 없으면 상태도 그대로. */
function upsertSummaries(state: MissionStoreState, items: readonly Mission[]): Record<string, Mission> {
  let missions = state.missions;
  const order = listRequests.get(items)?.order ?? ++listSequence;
  for (const mission of items) {
    const current = missions[mission.id];
    if (current?.revision === mission.revision && (appliedOrder.get(current) ?? 0) > order) continue;
    const next = newerMission(current, mission);
    // 전체 목록을 다시 받으면 모든 요약이 새 객체다. 같은 버전도 내용이 달라질 수 있다.
    if (current && current.revision === mission.revision && sameSnapshotValue(current, mission)) {
      appliedOrder.set(current, order);
      continue;
    }
    if (next === current) continue;
    appliedOrder.set(next, order);
    if (missions === state.missions) missions = { ...state.missions };
    missions[mission.id] = next;
  }
  return missions;
}

export const useMissionStore = create<MissionStoreState>((set, get) => ({
  missions: {},
  tasks: {},
  runs: {},
  execs: {},
  decisions: {},
  messages: {},
  candidates: {},
  verifications: {},
  findings: {},
  sync: {},
  listLoading: false,
  listError: null,

  syncMission: (missionId, reason) => {
    const generation = syncGeneration;
    const running = inFlight.get(missionId);
    if (running?.generation === generation) {
      if (reason !== "reconnect") return running.task;
      // 같은 client의 전송 연결만 교체되면 이전 응답도 뒤늦게 성공할 수 있다.
      running.invalidate();
    }
    let valid = true;
    const client = syncClient;
    const snapshotConnection = {
      clientVersion: getMissionClientVersion(),
      reconnects: useMissionConnectionStore.getState().reconnects,
    };
    const resetAtStart = snapshotReset;
    const current = () => valid && syncGeneration === generation && syncClient === client && snapshotReset === resetAtStart;
    const hintAtStart = get().sync[missionId]?.hintSeq ?? null;
    const task = (async (): Promise<void> => {
      if (!client) {
        set((s) => ({ sync: { ...s.sync, [missionId]: syncErrorStatus(s.sync[missionId], t("missions.sync.noClient")) } }));
        return;
      }
      set((s) => ({
        sync: {
          ...s.sync,
          [missionId]: {
            atSeq: s.sync[missionId]?.atSeq ?? "0",
            revision: s.sync[missionId]?.revision ?? "0",
            hasSnapshot: s.sync[missionId]?.hasSnapshot ?? false,
            snapshotConnection: s.sync[missionId]?.snapshotConnection,
            loading: true,
            error: null,
            dirty: s.sync[missionId]?.dirty ?? false,
            hintSeq: s.sync[missionId]?.hintSeq ?? null,
          },
        },
      }));
      try {
        // 조회 중 목록이 앞서면 이전 결정·실행까지 섞이지 않도록 상세 전체를 한 번만 다시 읽는다.
        for (let attempt = 0; attempt < 2; attempt++) {
          const pages = await collectSnapshotPages(client, missionId, current);
          if (!current()) return;
          const latest = get().missions[missionId];
          if (latest && BigInt(pages[0].revision) < BigInt(latest.revision)) continue;
          applySnapshotPages(set, get, missionId, pages, snapshotConnection);
          return;
        }
        throw new Error(t("missions.error.code.snapshotExpired"));
      } catch (error) {
        if (!current()) return;
        const message =
          error instanceof RpcClientError
            ? `${error.code}: ${error.message}`
            : error instanceof Error && error.message
              ? error.message
              : t("missions.sync.failed");
        set((s) => ({
          sync: {
            ...s.sync,
            [missionId]: syncErrorStatus(s.sync[missionId], message),
          },
        }));
      }
    })().finally(() => {
      if (inFlight.get(missionId)?.task !== task) return;
      inFlight.delete(missionId);
      // 조회가 실패해도 그 사이 도착한 더 새 알림은 한 번 모아 다시 읽는다.
      // 응답이 같은 힌트에 계속 못 미쳐도 새 이벤트 없이 반복하지 않는다.
      const status = get().sync[missionId];
      if (client && current() && status?.dirty && status.hintSeq !== hintAtStart) {
        void get().syncMission(missionId);
      }
    });
    inFlight.set(missionId, { generation, task, invalidate: () => { valid = false; } });
    return task;
  },

  applyEventHint: (missionId, latestSeq) =>
    set((s) => {
      const status = s.sync[missionId];
      // 아직 snapshot을 뽑지 않은 mission: dirty의 기준인 atSeq가 없다 —
      // loadList/syncMission이 항상 최신을 가져오므로 여기선 무시한다.
      if (!status) return s;
      const at = BigInt(status.atSeq);
      const hint = BigInt(latestSeq);
      const prevHint = status.hintSeq !== null ? BigInt(status.hintSeq) : at;
      // dirty는 "본 적 있는 hint의 최대값이 atSeq보다 새로운가"로 판정한다 —
      // 새 힌트 뒤에 늦게 도착한 오래된 힌트가 dirty를 꺼버리지 않게.
      const maxHint = hint > prevHint ? hint : prevHint;
      const nextHintSeq = maxHint > at ? maxHint.toString() : null;
      const nextDirty = maxHint > at;
      if (status.dirty === nextDirty && status.hintSeq === nextHintSeq) return s;
      return { sync: { ...s.sync, [missionId]: { ...status, dirty: nextDirty, hintSeq: nextHintSeq } } };
    }),

  loadList: async () => {
    const client = syncClient;
    if (!client) {
      set({ listError: t("missions.sync.noClient") });
      return [];
    }
    set({ listLoading: true, listError: null });
    try {
      const items = await collectListPages(client, false);
      set((s) => ({ missions: upsertSummaries(s, items), listLoading: false }));
      publishActiveList(items);
      return items;
    } catch (error) {
      const message =
        error instanceof RpcClientError
          ? `${error.code}: ${error.message}`
          : error instanceof Error && error.message
            ? error.message
            : t("missions.sync.failed");
      set({ listLoading: false, listError: message });
      return [];
    }
  },

  peekMission: async (missionId) => {
    const client = syncClient;
    if (!client) return false;
    try {
      const pages = await collectSnapshotPages(client, missionId);
      // 기다리는 사이 연결이 바뀌었으면 이전 데몬의 내용을 쓰지 않는다.
      if (syncClient !== client) return false;
      let mission: Mission | null = null;
      const candidates: Candidate[] = [];
      for (const page of pages) {
        for (const entity of page.entities) {
          // applySnapshotPages와 같은 인접 태깅 판정을 쓴다.
          if (entity.kind === "mission") {
            if (entity.value.id === missionId) mission = entity.value;
          } else if (entity.kind === "candidate" && entity.value.mission_id === missionId) {
            candidates.push(entity.value);
          }
        }
      }
      set((s) => {
        const missions = mission ? upsertSummaries(s, [mission]) : s.missions;
        // 동기화 기록이 있는 작업(탭이 열림)은 snapshot 적용이 entity를 맡는다 — 한 번 읽은 값으로 덮지 않는다.
        let nextCandidates = s.candidates;
        if (!s.sync[missionId]) {
          for (const candidate of candidates) {
            if (nextCandidates[candidate.id] === candidate) continue;
            if (nextCandidates === s.candidates) nextCandidates = { ...s.candidates };
            nextCandidates[candidate.id] = candidate;
          }
        }
        return missions === s.missions && nextCandidates === s.candidates ? s : { missions, candidates: nextCandidates };
      });
      return true;
    } catch {
      return false;
    }
  },

  refreshSummaries: () => {
    if (summaryInFlight) {
      // 진행 중인 조회가 이 요청의 원인(새 힌트)보다 먼저 읽었을 수 있다 — 끝나면 한 번 더.
      summaryAgain = true;
      return summaryInFlight;
    }
    const client = syncClient;
    if (!client) return Promise.resolve(false);
    const generation = summaryGeneration;
    const current = () => summaryGeneration === generation && syncClient === client;
    const task = (async (): Promise<boolean> => {
      let ok = false;
      try {
        do {
          summaryAgain = false;
          const readEnded = trackListRead();
          try {
            const items = await collectListPages(client, false, current);
            if (!current()) return false;
            upsertMissionSummaries(items);
            ok = true;
          } catch {
            // 조회 중 도착한 후속 알림은 처리하되, 새 요청 없이 실패만으로 재시도하지 않는다.
            if (!current()) return false;
            ok = false;
          } finally {
            readEnded();
          }
        } while (current() && summaryAgain);
        return current() && ok;
      } finally {
        // await 없이 곧바로 비운다 — 루프 판정과 해제 사이에 끼어든 요청이 사라지지 않게.
        if (current()) {
          summaryInFlight = null;
          summaryAgain = false;
        }
      }
    })();
    if (current()) summaryInFlight = task;
    return task;
  },
}));

function syncErrorStatus(previous: MissionSyncStatus | undefined, message: string): MissionSyncStatus {
  return {
    atSeq: previous?.atSeq ?? "0",
    revision: previous?.revision ?? "0",
    hasSnapshot: previous?.hasSnapshot,
    snapshotConnection: previous?.snapshotConnection,
    loading: false,
    error: message,
    dirty: previous?.dirty ?? false,
    hintSeq: previous?.hintSeq ?? null,
  };
}

/**
 * mission.snapshot pagination 수집(§4). 페이지 사이에 snapshot이 만료되면
 * SNAPSHOT_EXPIRED로 실패하는데, 그때는 커서를 버리고 새 materialize부터
 * 처음부터 다시 모은다 — 부분 페이지를 적용하지 않는다.
 */
export async function collectSnapshotPages(
  client: MissionSyncClient,
  missionId: string,
  current: () => boolean = () => true,
): Promise<SnapshotPage[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const pages: SnapshotPage[] = [];
      const seenCursors = new Set<string>();
      let snapshotId: string | null = null;
      let cursor: string | null = null;
      do {
        if (!current()) return [];
        const page = await client.missionSnapshot({ mission_id: missionId, snapshot_id: snapshotId, cursor });
        if (!current()) return [];
        pages.push(page);
        snapshotId = page.snapshot_id;
        cursor = page.next_cursor;
        if (cursor !== null) {
          if (seenCursors.has(cursor)) throw new Error("Mission snapshot cursor repeated");
          seenCursors.add(cursor);
        }
      } while (cursor !== null);
      return pages;
    } catch (error) {
      if (
        error instanceof RpcClientError &&
        error.code === "SNAPSHOT_EXPIRED" &&
        attempt < SNAPSHOT_MAX_ATTEMPTS
      ) {
        continue; // 처음부터(새 snapshot_id) 다시
      }
      throw error;
    }
  }
}

/** 불변 JSON 스냅샷의 중첩 필드까지 비교한다. 필드 순서는 무관하다. */
function sameSnapshotValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !sameSnapshotValue(left[key], right[key])) return false;
  }
  return true;
}

// IPC가 매번 새 객체를 보내도 내용이 같은 작업 행과 대화 카드는 다시 그리지 않는다.
function reuseUnchanged<T extends Message | Run | Task>(previous: Record<string, T>, incoming: T): T {
  const current = previous[incoming.id];
  return sameSnapshotValue(current, incoming) ? current : incoming;
}

/** 모은 페이지를 한 번의 setState로 원자 적용한다 — mission의 entity 전체 교체. */
function applySnapshotPages(
  set: (partial: Partial<MissionStoreState>) => void,
  get: () => MissionStoreState,
  missionId: string,
  pages: SnapshotPage[],
  snapshotConnection: NonNullable<MissionSyncStatus["snapshotConnection"]>,
): void {
  const state = get();
  let mission: Mission | undefined;
  const tasks: Record<string, Task> = {};
  const runs: Record<string, Run> = {};
  const execs: Record<string, ExecRecord> = {};
  const decisions: Record<string, Decision> = {};
  const messages: Record<string, Message> = {};
  const candidates: Record<string, Candidate> = {};
  const verifications: Record<string, Verification> = {};
  const findings: Record<string, Finding> = {};
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task.mission_id !== missionId) tasks[id] = task;
  }
  for (const [id, run] of Object.entries(state.runs)) {
    if (run.mission_id !== missionId) runs[id] = run;
  }
  for (const [id, exec] of Object.entries(state.execs)) {
    if (exec.mission_id !== missionId) execs[id] = exec;
  }
  for (const [id, decision] of Object.entries(state.decisions)) {
    if (decision.mission_id !== missionId) decisions[id] = decision;
  }
  for (const [id, message] of Object.entries(state.messages)) {
    if (message.mission_id !== missionId) messages[id] = message;
  }
  for (const [id, candidate] of Object.entries(state.candidates)) {
    if (candidate.mission_id !== missionId) candidates[id] = candidate;
  }
  for (const [id, verification] of Object.entries(state.verifications)) {
    if (verification.mission_id !== missionId) verifications[id] = verification;
  }
  for (const [id, finding] of Object.entries(state.findings)) {
    if (finding.mission_id !== missionId) findings[id] = finding;
  }
  for (const page of pages) {
    for (const entity of page.entities) {
      // entity는 인접 태깅(`{kind, value}`)으로 온다 — 데몬의 Serialize 구현이 계약이다.
      // 이 판정이 어긋나면 한 건도 남지 않고 조용히 버려져, 데몬이 정상으로 일하는 동안
      // 화면만 빈 채로 굳는다(할 일 0·실행 0·결정 0). 태그 문자열은 EntityKind와 같다.
      switch (entity.kind) {
        case "mission":
          if (entity.value.id === missionId) mission = entity.value;
          break;
        case "task": tasks[entity.value.id] = reuseUnchanged(state.tasks, entity.value); break;
        case "run": runs[entity.value.id] = reuseUnchanged(state.runs, entity.value); break;
        case "exec": execs[entity.value.id] = entity.value; break;
        case "decision": decisions[entity.value.id] = entity.value; break;
        case "message": messages[entity.value.id] = reuseUnchanged(state.messages, entity.value); break;
        case "candidate": candidates[entity.value.id] = entity.value; break;
        case "verification": verifications[entity.value.id] = entity.value; break;
        case "finding": findings[entity.value.id] = entity.value; break;
        // Workspace/Knowledge는 상세 화면이 필요할 때 같은 방식으로 늘린다.
      }
    }
  }
  if (!mission) throw new Error("Mission snapshot missing requested mission");
  const last = pages[pages.length - 1];
  const previous = state.sync[missionId];
  const at = BigInt(last.at_seq);
  const hintSeq = previous?.hintSeq !== null && previous?.hintSeq !== undefined ? BigInt(previous.hintSeq) : at;
  set({
    missions: { ...state.missions, [missionId]: mission },
    tasks,
    runs,
    execs,
    decisions,
    messages,
    candidates,
    verifications,
    findings,
    sync: {
      ...state.sync,
      [missionId]: {
        atSeq: last.at_seq,
        revision: last.revision,
        hasSnapshot: true,
        snapshotConnection,
        loading: false,
        error: null,
        dirty: hintSeq > at,
        hintSeq: hintSeq > at ? hintSeq.toString() : null,
      },
    },
  });
}

/** 제어 응답과 변경 알림이 같은 순번이면 한 번만 읽는다. 탭이 닫혀도 관제에 반영한다. */
export function syncMissionFromHint(missionId: string, latestSeq: string): Promise<void> | undefined {
  useMissionStore.getState().applyEventHint(missionId, latestSeq);
  const { sync, syncMission } = useMissionStore.getState();
  const status = sync[missionId];
  if (!status?.dirty) return;
  if (!status.loading) return syncMission(missionId);
  // 먼저 시작한 조회가 힌트에 못 미치면 finally에서 시작한 후속 조회까지 기다린다.
  return inFlight.get(missionId)?.task.then(() => inFlight.get(missionId)?.task);
}

/**
 * client 이벤트의 mission.changed hint를 store에 연결한다(05 §10 hint).
 * Workbench가 마운트될 때 한 번 호출하고, 언마운트 시 반환된 해제 함수를
 * 부른다. 다른 탭에서 badge만 갱신한다 — 강제 전환/모달은 없다(05 §8).
 * hint가 at_seq보다 새면 곧바로 재동기화한다: 활성 탭이 아닌 mission의
 * 배지(결정 N)도 갱신되어야 하기 때문이다(MissionPage는 마운트된
 * mission만 스스로 다시 뽑는다).
 */
export function startMissionSync(client: MissionSyncClient): () => void {
  const pending = new Set([...retryOnConnect, ...inFlight.keys()]);
  retryOnConnect.clear();
  inFlight.clear();
  const generation = ++syncGeneration;
  syncClient = client;
  invalidateSummaryRefresh();
  let reconnected = false;
  const stopConnection = useMissionConnectionStore.subscribe((state, previous) => {
    if (syncGeneration !== generation) return;
    if (state.status === "disconnected" || state.reconnects !== previous.reconnects) invalidateSummaryRefresh();
    if (state.reconnects === previous.reconnects) return;
    // 끊긴 사이의 변경 알림은 다시 오지 않는다. 열린 화면이 목록을 다시 읽지 않으면 여기서 읽어 탭 배지와 알림이 따라잡게 한다.
    reconnected = true;
    const read = listSequence;
    setTimeout(() => {
      if (useMissionConnectionStore.getState() === state && listSequence === read) refreshWhenConnected(true);
    }, SUMMARY_REFRESH_DELAY_MS);
  });
  const stopLists = subscribeActiveMissionLists(client, items => {
    if (!reconnected) return;
    reconnected = false;
    // 상세를 읽어 둔 작업의 배지와 알림은 목록이 아니라 상세의 결정·실행에서 나온다.
    const { sync, syncMission } = useMissionStore.getState();
    for (const { id, revision } of items) {
      if (sync[id] && BigInt(revision) > BigInt(sync[id].revision)) void syncMission(id);
    }
  });
  const stopNotifications = startMissionNotifications(useMissionStore);
  const stopAutopilot = startDecisionAutopilot();
  let stopped = false;
  let summaryTimer: ReturnType<typeof setTimeout> | null = null;
  // 요약 갱신 예약: 창 안의 여러 힌트는 한 번의 mission.list로 합친다.
  let hasChangeHint = false;
  const scheduleSummaryRefresh = (delay: number, changed = false): void => {
    if (stopped || syncGeneration !== generation) return;
    hasChangeHint ||= changed;
    if (summaryTimer !== null) return;
    summaryTimer = setTimeout(() => {
      summaryTimer = null;
      if (stopped || syncGeneration !== generation) return;
      const retryOnFailure = hasChangeHint;
      hasChangeHint = false;
      const requestGeneration = summaryGeneration;
      void useMissionStore.getState().refreshSummaries().then(ok => {
        // 종료 알림 뒤에는 다음 변경이 없을 수 있어 한 번만 다시 조회한다.
        if (!ok && retryOnFailure && requestGeneration === summaryGeneration) scheduleSummaryRefresh(SUMMARY_REFRESH_DELAY_MS);
      });
    }, delay);
  };
  // 앱 시작(데몬 연결 후): 저장된 mission 탭은 snapshot을 뽑기 전이라 제목·배지가 비어 있다 —
  // 데몬이 mission 프로토콜을 선언하면(= 첫 snapshot이 도착하면) 목록 요약으로 채운다.
  const refreshWhenConnected = (changed = false): void => {
    if (missionsAvailable({ mission_protocol: useWorkbenchStore.getState().missionProtocol })) {
      scheduleSummaryRefresh(0, changed);
    }
  };
  refreshWhenConnected();
  const stopWorkbench = useWorkbenchStore.subscribe((state, prev) => {
    if (state.missionProtocol !== prev.missionProtocol) refreshWhenConnected();
  });
  const subscription = client.events.subscribe((event) => {
    if (stopped || syncGeneration !== generation) return;
    if (event.kind === "mission.changed") {
      if (!useMissionStore.getState().sync[event.payload.mission_id]) {
        // 동기화 기록이 없는 작업(백그라운드 탭·탭 없는 작업): 전체 snapshot 대신 목록 요약만 갱신한다.
        scheduleSummaryRefresh(SUMMARY_REFRESH_DELAY_MS, true);
        return;
      }
      syncMissionFromHint(event.payload.mission_id, event.payload.latest_seq);
    }
  });
  // 교체된 연결에서 진행 중이던 조회는 새 연결로 다시 시작한다.
  for (const missionId of pending) void useMissionStore.getState().syncMission(missionId);
  const stopObserving = observeMissionConnection();
  return () => {
    stopped = true;
    stopObserving();
    stopLists();
    if (summaryTimer !== null) clearTimeout(summaryTimer);
    summaryTimer = null;
    subscription.dispose();
    stopConnection();
    stopWorkbench();
    stopNotifications();
    stopAutopilot();
    if (syncGeneration === generation && syncClient === client) {
      for (const missionId of inFlight.keys()) retryOnConnect.add(missionId);
      inFlight.clear();
      syncClient = null;
      syncGeneration += 1;
      invalidateSummaryRefresh();
      useMissionStore.setState((state) => {
        let sync = state.sync;
        for (const missionId of retryOnConnect) {
          const status = sync[missionId];
          if (!status?.loading) continue;
          if (sync === state.sync) sync = { ...state.sync };
          sync[missionId] = { ...status, loading: false };
        }
        return sync === state.sync ? state : { sync };
      });
    }
  };
}

/** mission.list 전체 페이지(보관 여부 지정) — 작업 목록 화면이 쓴다. */
export function listAllMissions(
  client: Pick<MissionSyncClient, "missionList">, archived: boolean, current?: () => boolean,
): Promise<Mission[]> {
  return collectListPages(client, archived, current);
}

/** 목록 요약을 missions map에 반영한다(더 새로운 snapshot mission은 지킨다). */
export function upsertMissionSummaries(items: readonly Mission[]): void {
  useMissionStore.setState((s) => {
    const missions = upsertSummaries(s, items);
    return missions === s.missions ? s : { missions };
  });
  publishActiveList(items);
}

/**
 * mission 탭을 열고(이미 열려 있으면 그 탭으로 이동) snapshot을 뽑는다. 작업 목록·
 * 알림 센터가 쓴다. 탭 상한에 걸리면 null — 호출자가 그 자리에 안내한다.
 */
export function openMissionTabAndSync(missionId: string, title: string): string | null {
  const tabId = useWorkbenchStore.getState().openMissionTab(missionId, title);
  if (tabId !== null) void useMissionStore.getState().syncMission(missionId);
  return tabId;
}

/**
 * `새 AI 작업` 진입의 하위 유틸(O15 계약, O16 이후에도 빈 목록 문구 시험이
 * 사용): 목록의 첫 mission 탭을 연다(없으면 05 §2의 빈 상태 문구). 실제
 * 진입점은 MissionCreate 대화상자다.
 */
export async function openFirstMissionTab(): Promise<void> {
  const list = await useMissionStore.getState().loadList();
  if (list.length === 0) {
    useWorkbenchStore.getState().setToast(t("missions.emptyList"));
    return;
  }
  const first = list[0];
  const tabId = useWorkbenchStore.getState().openMissionTab(first.id, first.title);
  if (tabId !== null) void useMissionStore.getState().syncMission(first.id);
}

/** 시험 전용: 상태와 진행 중 sync를 초기 상태로 되돌린다. */
export function resetMissionStoreForTests(): void {
  snapshotReset += 1;
  inFlight.clear();
  retryOnConnect.clear();
  invalidateSummaryRefresh();
  useMissionStore.setState({
    missions: {},
    tasks: {},
    runs: {},
    execs: {},
    decisions: {},
    messages: {},
    candidates: {},
    verifications: {},
    findings: {},
    sync: {},
    listLoading: false,
    listError: null,
  });
}
