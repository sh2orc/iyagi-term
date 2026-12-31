/**
 * missionUiStore(05-ui §2): mission별 화면 상태.
 *
 * 미션별 보드 검색어와 상태 필터만 localStorage에 저장한다.
 * 선택·편집 등 나머지 화면 상태는 메모리에만 유지한다.
 */

import { create } from "zustand";
import type { Role } from "../../generated/Role";
import type { Mission } from "../../generated/Mission";
import type { UnstartedAssignment } from "../../generated/UnstartedAssignment";
import type { UnknownCostPolicy } from "../../generated/UnknownCostPolicy";
import type { TaskActionGuard } from "./selectors";
import type { MissionUiError } from "./errors";
import type { FleetChatPosition, NoteOrigin } from "./fleetInbox";
import type { TaskStatusDisplay } from "./labels";
import type { Phase } from "../../generated/Phase";
import type { ModelChoiceTarget } from "./orchestrationLanes";

export type TeamFilter = "all" | "running" | "awaiting" | "waiting" | "done";
// Keep only IDs across board remounts. Resolve the overlap and focus target from the current board.
export type EditChatLink = {
  waitingId: string;
  fromChat?: boolean;
  board?: { source: "card" | "crew" | "flow"; taskId: string; runId?: string };
};
export type BoardFilter = "all" | "missions.board.hideCompleted" | "missions.team.editWait" | TaskStatusDisplay["labelKey"];
export type BoardJumpSource = { kind: "card"; taskId: string }
  | { kind: "crew"; taskId: string; waitingId?: string }
  | { kind: "flow"; anchor: string; parentId?: string }
  | { kind: "chat"; anchor: string };
export type DetailTab = "activity" | "exec" | "changes" | "verification";
export type SeatTab = Extract<DetailTab, "activity" | "changes" | "verification">;
// A pinned attempt is read-only. A live terminal always needs an explicit selection.
export type OfficeSeat = {
  taskId: string;
  recordId?: string;
  trackedRunId?: string;
  detailTab?: "changes" | "verification";
};
export function officeDetailTab(tab: DetailTab): OfficeSeat["detailTab"] {
  return tab === "changes" || tab === "verification" ? tab : undefined;
}
/** <760px 단일 영역 탐색(05 §7): 현재 보여 주는 영역. */
export type NarrowView = "lead" | "team" | "result";
export type RightPane = "lead" | "detail" | "result" | "board";

export type TeamEdits = Partial<Record<Role, {
  previous: string | null; value: string | null;
  fallback?: { previous: string[]; value: string[] };
}>>;

export interface MissionUiState {
  limitsDraft?: {
    fullAccess?: boolean;
    repair?: string;
    parallel?: string;
    cost?: string;
    unknown?: UnknownCostPolicy;
  };
  /** 저장소 검사 결과는 복원하지 않고 직접 입력한 경로만 보관한다. */
  repositoryDraft?: { base: string; path: string };
  /** 편집기를 닫거나 다른 미션으로 이동해도 저장 전 배정을 메모리에 보관한다. */
  teamEdits?: TeamEdits;
  teamMoves?: UnstartedAssignment[];
  /** 편집기를 다시 열어도 같은 배정을 중복 전송하지 않고 저장 결과를 이어받는다. */
  teamSave?: {
    status: "editing" | "pending" | "saved" | "failed" | "unconfirmed" | "matched";
    expectedTeam?: Pick<Mission, "revision" | "role_bindings">;
    changedBackupIds?: string[];
    reassigned?: string[];
    confirmed?: Pick<Mission, "id" | "revision" | "policy" | "role_bindings">;
    error?: MissionUiError;
  };
  /** Consumed once by the mounted mission header after creation. */
  startRequested: boolean;
  selectedTaskId: string | null;
  /** 설정에서 확인한 대체 연결을 표시할 때만 사용한다. 선택·허용은 사용자가 직접 한다. */
  retryBindingHint?: { id: string; revision: string; guard: TaskActionGuard; openPicker?: boolean };
  selectedRunId: string | null;
  decisionPanelId: string | null;
  /**
   * 선택을 사용자가 직접 했는가. 자동 선택(실행 중인 Lead·첫 실행 중 할 일)은
   * 사용자 선택을 덮지 않고, 사용자가 고른 뒤에는 자동 선택이 끼어들지 않는다.
   */
  selectedByUser: boolean;
  detailTab: DetailTab;
  /** 별도 실행 보기의 선택은 미션 본문과 분리해 할 일별로 기억한다. */
  agentDetailTabs: Record<string, DetailTab>;
  filter: TeamFilter;
  search: string;
  boardFilter: BoardFilter;
  boardQuery: string;
  /** 팀 관제에서 다른 화면을 다녀와도 같은 입력 대상을 유지한다. */
  teamChat?: {
    expanded: boolean; target: string; lastPeer: string | null; replyRunId?: string;
    /** 다른 수신자를 보는 동안에도 작성 중이던 실행을 기억한다. */
    draftRuns?: ReadonlyMap<string, string>;
    editLink?: EditChatLink;
    returnNote?: NoteOrigin;
    /** 다른 담당자의 받은 메모를 보느라 가려진 새 메모 ID. */
    pendingPeers?: readonly string[];
  };
  /** 복귀 시 한 번 찾아갈 카드나 대화. 대화는 열었던 실행에서만 이어 간다. */
  boardOrigin?: { taskId: string; seatTab?: SeatTab; crewRole?: string; chatRunId?: string; chatNote?: NoteOrigin; modelChoice?: ModelChoiceTarget; processRunId?: string; replyMessageId?: string };
  /** One-shot board focus can be consumed while the office still needs its original seat. */
  officeReturn?: (OfficeSeat & { chat?: FleetChatPosition; source?: "decision" | "stage" })
    | { source: "stage" | "decision"; taskId?: never; chat?: never };
  /** 필터 밖의 작업을 잠시 열어도 저장된 검색 조건은 유지한다. */
  boardJump?: {
    taskId: string;
    showAll: boolean;
    collapseOnReturn?: boolean;
    source?: BoardJumpSource;
    returnSeat?: { taskId: string; chat?: FleetChatPosition };
  };
  boardCompact: boolean;
  boardListOpen?: boolean;
  boardOverview?: boolean;
  /** 단계·결정으로 들어온 경우 오피스로 돌아갈 좌석과 별도로 기억한다. */
  boardOverviewSeat?: string;
  /** current는 현재 단계를 따라가고, 단계 이름은 사용자가 펼쳐 둔 기록을 유지한다. */
  boardStage?: "current" | Exclude<Phase, "done">;
  /** 오피스에서 명시적으로 연 단계로 한 번만 이동한다. */
  focusBoardStage?: Exclude<Phase, "done">;
  /** Lead pane 비율(0.45..0.7, 기본 0.6 — 05 §1/§7). */
  leadWidthRatio: number;
  /** 오른쪽 목록:상세 높이 비율(기본 0.4 — 05 §7). */
  teamListHeightRatio: number;
  /** <760px에서 현재 영역. */
  narrowView: NarrowView;
  /** 760..1099 side sheet가 열려 있는가(선택 시에만 연다 — 05 §7). */
  sheetOpen: boolean;
  /**
   * 사용자가 직접 고른 오른쪽 아래 영역(실행 상세 / 결과 검토). null이면 고른 적이
   * 없다 — 화면은 단계 기본값(인수 대기·완료면 결과, 아니면 상세)을 쓴다.
   * 인수 대기로 바뀌는 순간 한 번 결과 화면을 보인다(05 §9). 팀 관제에서는
   * 보던 기록과 실행 제어를 유지하고 관제 안에서 확정 조건을 보여 준다.
   */
  rightPane: RightPane | null;
  /** 이 화면이 마지막으로 관찰한 phase — 인수 대기로 "바뀌는 순간"을 한 번만 잡는다. */
  observedPhase: Phase | null;
  /**
   * 결과 화면의 직접 확인 체크와 그 후보. 결과 화면이 닫혔다 다시 그려져도(팀 작업 ↔ 결과, 앱 탭 전환)
   * 남게 여기 둔다 — 다른 후보의 체크는 쓰지 않는다. persist하지 않으므로 앱을 끄면 사라진다.
   */
  resultAcks: ResultAcks | null;
  /** 대화에서 한 번 가운데로 가져올 메시지(알림에서 온 이동) — 대화가 처리하면 null로 되돌린다. */
  focusMessageId: string | null;
}

export interface ResultAcks {
  candidateId: string;
  verificationIds: string[];
  humanRequirementIds: string[];
  /** `${run.id}:${reconciliation_ref.sha256}` — 증거가 바뀌면 확인이 풀린다. */
  runKeys: string[];
}

export const LEAD_RATIO_MIN = 0.45;
export const LEAD_RATIO_MAX = 0.7;
export const LEAD_RATIO_DEFAULT = 0.6;
export const LIST_RATIO_MIN = 160;
export const DETAIL_RATIO_MIN = 200;

export interface MissionUiStoreState {
  perMission: Record<string, MissionUiState>;
  showFleetOutput: boolean;

  getUi(missionId: string): MissionUiState;
  patchUi(missionId: string, patch: Partial<MissionUiState>): void;
  /** 사용자의 task 선택(같은 행 재클릭은 유지 — 목록 흔들기 없음). */
  selectTask(missionId: string, taskId: string | null, origin?: { from: "board"; seatTab?: SeatTab; crewRole?: string; runId?: string; process?: boolean; replyMessageId?: string }): void;
  /**
   * 자동 선택 — 선택이 비어 있을 때만 채운다. side sheet는 열지 않는다(중간 폭에서
   * 사용자가 고르기 전에는 상세가 목록을 가리지 않는다 — 05 §7).
   */
  autoSelectTask(missionId: string, taskId: string): void;
  /** 할 일 하나를 골라 상세를 연다(결정·링크에서 이동). */
  openTaskDetail(missionId: string, taskId: string, runId?: string, retryBindingHint?: MissionUiState["retryBindingHint"]): void;
  /** 사용자가 오른쪽 아래 영역을 직접 고른다. */
  chooseRightPane(missionId: string, pane: RightPane): void;
  /** 확정 대기로 바뀌면 팀 관제와 관제에서 연 실행 상세는 유지하고 그 외에는 결과 화면으로 전환한다. */
  observePhase(missionId: string, phase: Phase): void;
  closeSheet(missionId: string): void;
}

export function defaultMissionUi(): MissionUiState {
  return {
    startRequested: false,
    selectedTaskId: null,
    selectedRunId: null,
    decisionPanelId: null,
    selectedByUser: false,
    detailTab: "activity",
    agentDetailTabs: {},
    filter: "all",
    search: "",
    boardFilter: "all",
    boardQuery: "",
    boardCompact: false,
    leadWidthRatio: LEAD_RATIO_DEFAULT,
    teamListHeightRatio: 0.4,
    narrowView: "lead",
    sheetOpen: false,
    rightPane: null,
    observedPhase: null,
    resultAcks: null,
    focusMessageId: null,
  };
}

const boardFilters: readonly BoardFilter[] = [
  "all", "missions.board.hideCompleted", "missions.team.editWait", "missions.runState.stopping", "missions.blocked.awaitingDependency",
  "missions.blocked.providerRateLimited", "missions.blocked.transientRetry", "missions.blocked.exitRetry", "missions.blocked.planFormatRepair",
  "missions.requiredRepair.assigned", "missions.requiredRepair.applyPending",
  "missions.taskStatus.planned", "missions.taskStatus.ready", "missions.taskStatus.starting",
  "missions.taskStatus.running", "missions.taskStatus.awaitingInput", "missions.taskStatus.awaitingReview",
  "missions.taskStatus.blocked", "missions.taskStatus.succeeded", "missions.taskStatus.failed",
  "missions.taskStatus.cancelled", "missions.taskStatus.superseded",
];

const boardKey = (missionId: string) => `iyagi.mission-board.v1.${missionId}`;

function initialMissionUi(missionId: string): MissionUiState {
  const ui = defaultMissionUi();
  try {
    const raw = localStorage.getItem(boardKey(missionId));
    if (raw) {
      const saved = JSON.parse(raw);
      ui.boardCompact = saved?.boardCompact === true;
      if (typeof saved?.boardQuery === "string") ui.boardQuery = saved.boardQuery;
      ui.boardFilter = boardFilters.find(filter => filter === saved?.boardFilter) ?? "all";
    }
  } catch { /* 저장소 접근 제한 또는 손상된 값은 기본값으로 처리한다. */ }
  return ui;
}

function saveBoardView(missionId: string, { boardQuery, boardFilter, boardCompact }: MissionUiState) {
  try {
    const key = boardKey(missionId);
    if (!boardQuery && boardFilter === "all" && !boardCompact) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ boardQuery, boardFilter, boardCompact: boardCompact || undefined }));
  } catch { /* 저장할 수 없어도 현재 화면의 검색과 필터는 유지한다. */ }
}

export function clampLeadRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return LEAD_RATIO_DEFAULT;
  return Math.min(LEAD_RATIO_MAX, Math.max(LEAD_RATIO_MIN, ratio));
}

/** 사용자 선택이 없을 때 오른쪽 아래 영역의 단계 기본값. */
export function defaultRightPane(phase: Phase, missionState: string): RightPane {
  return phase === "awaiting_acceptance" || missionState === "completed" ? "result" : "detail";
}

export const useMissionUiStore = create<MissionUiStoreState>((set, get) => ({
  showFleetOutput: true,
  perMission: {},

  getUi: (missionId) => get().perMission[missionId] ?? initialMissionUi(missionId),

  patchUi: (missionId, patch) =>
    set((s) => {
      const current = s.getUi(missionId);
      const next = { ...current, ...patch };
      if (next.boardQuery !== current.boardQuery || next.boardFilter !== current.boardFilter || next.boardCompact !== current.boardCompact) {
        saveBoardView(missionId, next);
      }
      return { perMission: { ...s.perMission, [missionId]: next } };
    }),

  selectTask: (missionId, taskId, origin) => {
    const current = get().getUi(missionId);
    // 이미 같은 task가 선택돼 있으면 상태를 그대로 둔다(불필요한 리렌더·
    // 스크럽 방지). 다른 작업을 고르면 실행 기록부터 보여 준다.
    if (current.selectedTaskId === taskId && current.selectedByUser && current.rightPane === "detail" &&
        !current.selectedRunId && !origin?.runId) {
      // 좁은 화면에서 목록을 거쳐 같은 작업으로 돌아오면 보던 상세 탭을 유지한다.
      if (!current.sheetOpen) get().patchUi(missionId, { sheetOpen: true });
      return;
    }
    set({
      perMission: {
        ...get().perMission,
        [missionId]: {
          ...current,
          selectedTaskId: taskId,
          retryBindingHint: undefined,
          boardOrigin: taskId && origin ? { taskId, crewRole: origin.crewRole,
            ...(origin.seatTab && { seatTab: origin.seatTab }),
            ...(origin.replyMessageId && { replyMessageId: origin.replyMessageId }),
            ...(origin.process && { processRunId: origin.runId }) } : undefined,
          selectedRunId: origin?.runId ?? null,
          rightPane: "detail",
          detailTab: origin?.seatTab ?? "activity",
          narrowView: "team",
          selectedByUser: taskId !== null,
          sheetOpen: taskId !== null,
        },
      },
    });
  },

  autoSelectTask: (missionId, taskId) => {
    const current = get().getUi(missionId);
    if (current.selectedTaskId !== null) return;
    set({
      perMission: {
        ...get().perMission,
        [missionId]: { ...current, selectedTaskId: taskId, selectedRunId: null, selectedByUser: false },
      },
    });
  },

  openTaskDetail: (missionId, taskId, runId, retryBindingHint) => {
    const current = get().getUi(missionId);
    set({
      perMission: {
        ...get().perMission,
        [missionId]: {
          ...current,
          selectedTaskId: taskId,
          boardOrigin: undefined,
          selectedRunId: runId ?? null,
          retryBindingHint,
          selectedByUser: true,
          sheetOpen: true,
          rightPane: "detail",
          detailTab: "activity",
          narrowView: "team",
        },
      },
    });
  },

  chooseRightPane: (missionId, pane) => {
    const current = get().getUi(missionId);
    if (current.rightPane === pane) return;
    get().patchUi(missionId, {
      rightPane: pane,
      selectedRunId: null,
      boardOrigin: pane === "board" ? current.boardOrigin : undefined,
    });
  },

  observePhase: (missionId, phase) => {
    const current = get().getUi(missionId);
    if (current.observedPhase === phase) return;
    const next: MissionUiState = { ...current, observedPhase: phase };
    const inBoardDetail = current.rightPane === "detail" && current.sheetOpen && current.boardOrigin?.taskId === current.selectedTaskId;
    if (phase === "awaiting_acceptance" && current.rightPane !== "board" && !inBoardDetail) {
      // 바뀌는 순간 한 번만: 사용자 선택을 비워 결과를 보이고, 좁은 폭은 결과 탭으로.
      next.rightPane = null;
      next.narrowView = "result";
    }
    set({ perMission: { ...get().perMission, [missionId]: next } });
  },

  closeSheet: (missionId) => {
    const current = get().perMission[missionId];
    if (!current || !current.sheetOpen) return;
    get().patchUi(missionId, { sheetOpen: false, boardOrigin: undefined, selectedRunId: null });
  },
}));

// 확정 대기 중인 작업도 외부에서 팀 관제를 명시적으로 열면 결과 탭으로 전환하지 않는다.
export function showMissionBoard(mission: Pick<Mission, "id" | "phase">, { expandCurrentStage = false, stage, focusTaskId, chat, officeReturn, modelChoice, overview = false }: {
  overview?: boolean;
  expandCurrentStage?: boolean; stage?: Exclude<Phase, "done">; focusTaskId?: string; chat?: FleetChatPosition;
  officeReturn?: MissionUiState["officeReturn"];
  modelChoice?: ModelChoiceTarget;
} = {}) {
  // 답장을 작성하는 좌석과 원문을 받은 좌석은 다를 수 있다. 본문과 열람 설정은 넘기지 않는다.
  const chatNote = chat?.returnNote ?? (chat?.noteCursor && {
    taskId: chat.taskId, runId: chat.runId, cursor: chat.noteCursor,
  });
  const boardOverview = overview && !stage && !chat && !modelChoice && !officeReturn?.source;
  useMissionUiStore.getState().patchUi(mission.id, {
    rightPane: "board", sheetOpen: false, selectedRunId: null,
    boardOverview, boardOverviewSeat: undefined,
    ...(boardOverview && { decisionPanelId: null }),
    officeReturn: officeReturn ?? (chat ? { taskId: chat.taskId, chat } : focusTaskId ? { taskId: focusTaskId } : undefined),
    boardOrigin: chat ? { taskId: chat.taskId, chatRunId: chat.runId, ...(chatNote && { chatNote }) }
      : focusTaskId ? { taskId: focusTaskId, ...(modelChoice && { modelChoice }) } : undefined,
    boardJump: undefined, observedPhase: mission.phase, focusBoardStage: stage,
    ...(stage ? { boardStage: stage, decisionPanelId: null } : expandCurrentStage ? { boardStage: "current" as const } : {}),
  });
}

// 좌석 탐색으로 대화 수신자나 작성 중인 답장을 바꾸지 않는다.
export function rememberBoardSeat(missionId: string, taskId: string) {
  const ui = useMissionUiStore.getState();
  const saved = ui.getUi(missionId).officeReturn;
  if (saved?.source || saved?.taskId === taskId) return;
  ui.patchUi(missionId, { officeReturn: { taskId } });
}

/** 시험 전용 초기화. */
export function resetMissionUiStoreForTests(): void {
  useMissionUiStore.setState({ perMission: {}, showFleetOutput: true });
}
