/** Team navigation and a single, full-size execution workspace. */

import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { ignoreHeldEnter, ignoreSecondClick } from "../../app/confirmGestures";
import { cyclePanelTab, modalControls } from "../../app/dialogFocus";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { MissionControlAction } from "../../generated/MissionControlAction";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n, type MessageParams } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openBoardOffice, openMissionFleet } from "./entryPoints";
import { syncMissionFromHint, useMissionStore } from "./store";
import {
  LIVE_RUN_STATES,
  agentRequest,
  isTaskReply,
  matchesTaskInput,
  replyRecipientRun,
  requestOrder,
  selectAutoSelectTaskId,
  selectLiveRunCount,
  selectMissionRuns,
  selectOpenDecisions,
  selectTaskList,
} from "./selectors";
import {
  defaultMissionUi,
  defaultRightPane,
  rememberBoardSeat,
  useMissionUiStore,
  type MissionUiState,
  type RightPane,
  type SeatTab,
} from "./uiStore";
import { LeadConversation } from "./LeadConversation";
import { PendingMessages } from "./PendingMessages";
import { RoleInstructions } from "./RoleInstructions";
import { TeamList, type ReplyOwnerTarget } from "./TeamList";
import { savedReplyLabel } from "./ReplyIssues";
import { RequestLink } from "./ChatRequests";
import { hasReplyDraft, moreRequestsLabel, useReplyDrafts } from "./decisionAnswers";
import type { DeliveryTarget, OpenTaskInstructions } from "./TaskDeliveryLink";
import { OrchestrationBoard } from "./OrchestrationBoard";
import type { FlowResultTarget } from "./flowEvidence";
import { AttemptRecord, RunDetail } from "./RunDetail";
import {
  DecisionPanel,
  isTaskFailureDecision,
  isReconciledDecision,
  isReviewRepairDecision,
  isIntegrationConflictDecision,
} from "./DecisionPanel";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { DraftRepositoryEditor } from "./DraftRepositoryEditor";
import { MissionTeamEditor } from "./MissionTeamEditor";
import { getMissionClient } from "./clientAccess";
import { teamBindingId } from "./officeAssignment";
import { missionWaitKey } from "./orchestrationLanes";
import { useRepairLinks } from "./useRepairLinks";
import { useBindingCatalog } from "./usePendingBinding";
import { openNewMissionFrom } from "./followUp";
import { repositoryName } from "./missionStatus";
import { deliveryLabelKey, missionStateLabelKey, phaseLabelKey, runCliNames, taskMatchesFilter } from "./labels";
import { isCostDecision } from "./costs";
import { approvalText, fileChangeRequest } from "./FileChangeApproval";
import { MissionErrorNotice, missionError, type MissionErrorAction, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import {
  CONNECTION_POLL_MS,
  checkMissionConnection,
  classifySyncError,
  missionReadGuard,
  syncErrorCause,
  syncRetryDelayMs,
  useMissionConnection,
  useMissionConnectionStore,
} from "./missionConnection";
import { showArchiveUndoToast } from "./ArchiveUndoToast";
import { selectFirstRunAwaitingExit, selectSlotHoldingRunCount } from "./runReconciliation";
import { formatElapsedTime, newRequestId, useArtifactText } from "./viewUtils";
import "./missions.css";
import "./missionPage.css";
import "./boardRecord.css";

const ResultReview = lazy(() => import("./ResultReview").then(m => ({ default: m.ResultReview })));
const TERMINAL_MISSION_STATES = new Set(["completed", "failed", "cancelled"]);
const WIDE_MIN = 1100;
const MEDIUM_MIN = 760;
/** `답변을 저장했습니다`를 보여 주는 시간. */
export const DECISION_SAVED_NOTICE_MS = 4000;

type Translate = (key: string, params?: MessageParams) => string;

export function MissionPage(props: { missionId: string }): JSX.Element {
  // Workbench는 mission 탭을 바꿔도 같은 자리에 이 컴포넌트를 그린다. 결정 패널·
  // 확인창 같은 지역 상태가 다른 mission으로 새지 않게 mission마다 다시 마운트한다.
  return <MissionPageView key={props.missionId} missionId={props.missionId} />;
}

/** 모델 변경 행동의 대상 할 일: 막히거나 실패한 첫 할 일, 없으면 현재 선택. */
function modelChangeTaskId(missionId: string, selectedTaskId: string | null): string | null {
  const stuck = selectTaskList(useMissionStore.getState(), missionId).find(
    (task) => task.state === "blocked" || task.state === "failed",
  );
  return stuck?.id ?? selectedTaskId;
}

function closeMissionTab(missionId: string): void {
  const workbench = useWorkbenchStore.getState();
  const tab = workbench.tabs.find((candidate) => candidate.kind === "mission" && candidate.missionId === missionId);
  if (tab) workbench.closeTab(tab.id);
}

/** 배너의 짧은 제목 — 질문 원문(JSON일 수 있다) 대신 결정 종류별 문구. */
export function decisionBannerTitle(t: Translate, decision: Decision, isFileChange: boolean): string {
  if (isFileChange) return t("missions.decision.fileChange");
  if (isIntegrationConflictDecision(decision)) return t("missions.integration.summary");
  if (isReviewRepairDecision(decision)) return t("missions.requiredRepair.reviewSummary");
  if (isReconciledDecision(decision)) return t("missions.recovery.summary");
  if (isTaskFailureDecision(decision)) return t("missions.decision.failureSummary");
  if (isCostDecision(decision)) return t("missions.cost.summary");
  return t(`missions.banner.kind.${decision.kind}`);
}

function MissionPageView(props: { missionId: string }): JSX.Element {
  const { t } = useI18n();
  const missionId = props.missionId;
  const mission = useMissionStore((s) => s.missions[missionId] ?? null);
  const syncStatus = useMissionStore((s) => s.sync[missionId] ?? null);
  const syncMission = useMissionStore((s) => s.syncMission);

  // 첫 마운트에 snapshot을 뽑고, hint로 dirty가 되면 다시 뽑는다(05 §10).
  useEffect(() => {
    void syncMission(missionId);
  }, [missionId, syncMission]);
  const dirty = syncStatus?.dirty ?? false;
  const loading = syncStatus?.loading ?? false;
  const syncError = syncStatus?.error ?? null;
  // A list summary has no task or run to resume until the initial snapshot arrives.
  const summaryOnly = syncStatus?.hasSnapshot === false && (loading || syncError !== null);
  // 실패한 뒤 dirty가 그대로면 곧바로 다시 뽑지 않는다 — loading이 풀릴 때마다 즉시 재시도하면
  // 데몬이 거절하는 동안 요청이 끝없이 이어진다. 1s → 2s → 4s … 최대 30s로 늘리고, 성공하면 처음으로.
  const syncFailures = useRef(0);
  const [syncRetryTick, setSyncRetryTick] = useState(0);
  useEffect(() => {
    if (loading) return;
    if (syncError === null) syncFailures.current = 0;
    if (!dirty || classifySyncError(syncError) === "not_found") return;
    if (syncError === null) {
      void syncMission(missionId);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      syncFailures.current += 1;
      void syncMission(missionId).finally(() => {
        // 같은 오류로 곧바로 다시 실패하면(loading 변화가 한 번에 합쳐져) 관찰하는 값이 그대로라
        // 이 effect가 다시 돌지 않는다 — 그대로면 한 번 더 판단하게 한다.
        if (current) setSyncRetryTick((tick) => tick + 1);
      });
    }, syncRetryDelayMs(syncFailures.current));
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [dirty, loading, syncError, missionId, syncMission, syncRetryTick]);

  // 전송 계층 연결 상태 — 끊김과 동기화 지연을 구분하고, 재연결되면 강제 동기화.
  const connection = useMissionConnection();
  const disconnected = connection.status === "disconnected";
  const [retrying, setRetrying] = useState(false);
  const reconnectsSeen = useRef(connection.reconnects);
  useEffect(() => {
    if (connection.reconnects === reconnectsSeen.current) return;
    reconnectsSeen.current = connection.reconnects;
    // 재접속 직후에는 이전 작업 상태가 보이는 동안에도 새 조회를 알린다.
    setRetrying(true);
    // 이전 연결의 조회를 대체하고, 실패했을 때의 재시도는 현재 화면에서만 시작한다.
    let active = true;
    void useMissionStore.getState().syncMission(missionId, "reconnect").then(() => {
      const current = useMissionConnectionStore.getState();
      const error = useMissionStore.getState().sync[missionId]?.error;
      if (active && current.status === "connected" && current.reconnects === connection.reconnects &&
          error && classifySyncError(error) !== "not_found") {
        return useMissionStore.getState().syncMission(missionId);
      }
    });
    return () => { active = false; };
  }, [connection.reconnects, missionId]);
  const syncProblem = classifySyncError(syncError);
  const lastConnectionCheck = useRef<number | null>(null);
  useEffect(() => {
    // 지연처럼 보이는 실패는 실제 끊김일 수 있다 — 기다리지 않고 한 번 확인한다.
    // 실패가 반복돼도 주기 확인(CONNECTION_POLL_MS)보다 자주 부르지 않는다.
    if (classifySyncError(syncError) !== "transient") return;
    const now = Date.now();
    if (lastConnectionCheck.current !== null && now - lastConnectionCheck.current < CONNECTION_POLL_MS) return;
    lastConnectionCheck.current = now;
    void checkMissionConnection();
  }, [syncError]);

  // 반응형 폭 측정(05 §7). 로딩 화면 → 본 화면으로 요소가 바뀌어도 다시 관찰한다.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const officeBack = useRef<HTMLButtonElement>(null);
  const composerFocusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(composerFocusTimer.current), [missionId]);
  const retrySync = () => {
    // 재시도 버튼은 조회가 시작되면 사라진다. 상세 영역은 결과가 바뀌어도 유지된다.
    const page = containerRef.current;
    if (page?.contains(document.activeElement)) page.focus({ preventScroll: true });
    setRetrying(true);
    void syncMission(missionId);
  };
  useEffect(() => {
    if (retrying && !loading) setRetrying(false);
    const page = containerRef.current;
    if (!syncError || !page || document.activeElement !== page) return;
    page.querySelector<HTMLButtonElement>('.mission-sync-delayed button, .mission-sync-error [data-action="retry"]')?.focus();
  }, [syncError, loading, retrying]);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const attachContainer = useCallback((element: HTMLDivElement | null) => {
    containerRef.current = element;
    setContainerEl(element);
  }, []);
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1280 : window.innerWidth));
  useEffect(() => {
    if (!containerEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setWidth(entry.contentRect.width);
      // 높이만 줄어도 초점이 남아 있는 입력창과 전송 버튼을 함께 드러낸다.
      if (containerEl.classList.contains("mode-narrow")) {
        containerEl.querySelector<HTMLElement>(".mission-lead .mission-composer-row:focus-within")
          ?.closest(".mission-composer")?.scrollIntoView?.({ block: "nearest" });
      }
    });
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl]);
  const mode: "wide" | "medium" | "narrow" = width >= WIDE_MIN ? "wide" : width >= MEDIUM_MIN ? "medium" : "narrow";

  const ui = useMissionUiStore((s) => s.perMission[missionId]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !containerEl || mode !== "narrow") return;
    // 화면 키보드가 레이아웃 크기를 바꾸지 않으면 ResizeObserver가 동작하지 않는다.
    const fitComposer = () => {
      const row = containerEl.querySelector<HTMLElement>(".mission-lead .mission-composer-row:focus-within");
      if (!row || viewport.scale !== 1 || viewport.height >= window.innerHeight) {
        containerEl.style.maxHeight = "";
        return;
      }
      const available = viewport.offsetTop + viewport.height - containerEl.getBoundingClientRect().top;
      containerEl.style.maxHeight = available > 0 ? `${available}px` : "";
      row.closest(".mission-composer")?.scrollIntoView?.({ block: "nearest" });
    };
    viewport.addEventListener("resize", fitComposer);
    viewport.addEventListener("scroll", fitComposer);
    containerEl.addEventListener("focusin", fitComposer);
    return () => {
      viewport.removeEventListener("resize", fitComposer);
      viewport.removeEventListener("scroll", fitComposer);
      containerEl.removeEventListener("focusin", fitComposer);
      containerEl.style.maxHeight = "";
    };
  }, [containerEl, mode, ui?.rightPane]);
  const patchUi = useMissionUiStore((s) => s.patchUi);
  const selectTaskInUi = useMissionUiStore((s) => s.selectTask);
  const [composerJump, setComposerJump] = useState<{
    taskId: string | null; focusInput?: boolean; delivery?: DeliveryTarget;
  } | null>(null);
  const [listReceipt, setListReceipt] = useState<{
    missionId: string; taskId: string; issueId?: string; replyId?: string; instructRunId?: string;
  } | null>(null);
  const [editOrigin, setEditOrigin] = useState<{
    missionId: string; owner: string; waitingId: string; action: "record" | "instruct" | "delivery"; fromList: boolean;
  } & Pick<MissionUiState, "detailTab" | "boardOrigin"> | null>(null);
  const selectTeamTask = useCallback((taskId: string, waitingId?: string, action: "record" | "instruct" | "delivery" = "record") => {
    const current = useMissionUiStore.getState().getUi(missionId);
    const fromDetail = waitingId && current.selectedTaskId === waitingId && !current.selectedRunId;
    setListReceipt(null);
    const boardOrigin = fromDetail && current.boardOrigin?.taskId === waitingId ? current.boardOrigin : undefined;
    setEditOrigin(previous => waitingId ? {
      missionId, owner: taskId, waitingId, action, boardOrigin, fromList: mode === "narrow" && !current.sheetOpen,
      detailTab: fromDetail ? current.detailTab : "activity",
    } : action === "delivery" && previous?.owner === taskId ? previous : null);
    selectTaskInUi(missionId, taskId, boardOrigin ? { from: "board" } : undefined);
  }, [missionId, mode, selectTaskInUi]);
  const openInstructions = useCallback<OpenTaskInstructions>((taskId, waitingId, delivery) => {
    selectTeamTask(taskId, waitingId, delivery ? "delivery" : "instruct");
    if (delivery?.fromIssues) setEditOrigin(null);
    if (delivery && !waitingId && mode === "narrow") {
      setListReceipt({ missionId, taskId, issueId: delivery.fromIssues ? delivery.messageId : undefined });
    }
    setComposerJump({ taskId, focusInput: !delivery, delivery });
  }, [selectTeamTask, missionId, mode]);
  const autoSelectTask = useMissionUiStore((s) => s.autoSelectTask);
  const openTaskDetail = useMissionUiStore((s) => s.openTaskDetail);
  const openReply = useCallback((taskId: string, runId: string | undefined, replyId: string, owner?: ReplyOwnerTarget) => {
    if (owner?.instructRunId) openInstructions(taskId, owner.waitingId);
    else {
      setComposerJump(null);
      if (owner) selectTeamTask(taskId, owner.waitingId);
      else {
        setEditOrigin(null);
        openTaskDetail(missionId, taskId, runId);
      }
    }
    setListReceipt(mode === "narrow" ? { missionId, taskId, replyId, instructRunId: owner?.instructRunId } : null);
  }, [mode, missionId, openTaskDetail, selectTeamTask, openInstructions]);
  const openAttempt = useCallback((run: Run) => {
    if (run.mission_id === missionId) openTaskDetail(missionId, run.task_id, run.id);
  }, [missionId, openTaskDetail]);
  const chooseRightPane = useMissionUiStore((s) => s.chooseRightPane);
  const [resultTarget, setResultTarget] = useState<FlowResultTarget>();
  const rightPane: RightPane = ui?.rightPane ?? (mission ? defaultRightPane(mission.phase, mission.state) : "detail");
  useEffect(() => {
    if (!resultTarget || rightPane === "result") return;
    if (rightPane === "board") {
      const flow = containerRef.current?.querySelector(".mission-flow");
      const link = flow && typeof resultTarget !== "string" && resultTarget.candidateId === mission?.candidate_id
        ? [...flow.querySelectorAll<HTMLButtonElement>("[data-flow-link]")].find(b => b.dataset.flowLink === resultTarget.anchor)
        : null;
      const fallback = flow?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
        ?? flow?.querySelector<HTMLButtonElement>('[aria-current="step"]');
      (link ?? fallback)?.focus();
    }
    setResultTarget(undefined);
  }, [rightPane, resultTarget, mission?.candidate_id]);
  const observePhase = useMissionUiStore((s) => s.observePhase);
  const closeSheetInUi = useMissionUiStore((s) => s.closeSheet);
  const effectiveUi = useMemo(() => ({ ...defaultMissionUi(), ...ui }), [ui]);

  // 팀 관제에서는 확정 대기에 도착해도 현재 화면을 유지한다.
  const phase = mission?.phase ?? null;
  useEffect(() => {
    if (phase !== null) observePhase(missionId, phase);
  }, [missionId, phase, observePhase]);

  // 빈 상태(05 §5): 선택이 없으면 실행 중인 Lead 또는 첫 실행 중 할 일을 고른다.
  const autoTaskId = useMissionStore((s) => selectAutoSelectTaskId(s, missionId));
  const hasTasks = useMissionStore((s) => selectTaskList(s, missionId).length > 0);
  // The side list and the open task share one catalog read. The board owns its own roster.
  const navigationTasks = useMissionStore(s => rightPane === "board" || disconnected || summaryOnly
    ? null : selectTaskList(s, missionId));
  const roles = mission?.role_bindings;
  const pendingIds = useMemo(() => !roles || !navigationTasks ? [] : navigationTasks.flatMap(task => {
    if (task.active_run_id || !["planned", "ready", "blocked", "awaiting_input"].includes(task.state)) return [];
    const id = teamBindingId(task, roles);
    return id ? [id] : [];
  }), [navigationTasks, roles]);
  const { models, failed: catalogFailed, retry: retryCatalog } = useBindingCatalog(pendingIds, 0, navigationTasks);
  const selectedTaskId = effectiveUi.selectedTaskId;
  // 통합 관제에서 연 탭에 이전 시도의 작업이 남아 있어도 새 스냅샷으로 배정을 대조한다.
  const boardOrigin = rightPane === "board" && loading && effectiveUi.boardOrigin?.modelChoice
    ? undefined : effectiveUi.boardOrigin;
  const fromBoard = rightPane === "detail" && boardOrigin?.taskId === selectedTaskId && effectiveUi.sheetOpen;
  useEffect(() => {
    // 관제에 복귀할 때 처음 마운트되는 카드 또는 역할 흐름에서 한 번만 사용한다.
    if (boardOrigin && !fromBoard && mission && !summaryOnly) patchUi(missionId, { boardOrigin: undefined });
  }, [boardOrigin, fromBoard, mission, summaryOnly, missionId, patchUi]);
  const backToBoard = () => patchUi(missionId, { rightPane: "board", sheetOpen: false, selectedRunId: null });
  useEffect(() => {
    if (autoTaskId !== null && selectedTaskId === null) autoSelectTask(missionId, autoTaskId);
  }, [autoTaskId, selectedTaskId, missionId, autoSelectTask]);
  const selectedTaskLive = useMissionStore((s) => (selectedTaskId !== null ? s.tasks[selectedTaskId] ?? null : null));
  const previousSheetOpen = useRef(effectiveUi.sheetOpen);
  const returnReceipt = mode === "narrow" && rightPane === "detail" &&
    listReceipt?.missionId === missionId && listReceipt.taskId === selectedTaskId ? listReceipt : null;
  const waitingId = editOrigin?.missionId === missionId && editOrigin.owner === selectedTaskId
    ? editOrigin.waitingId : undefined;
  const originalTask = useMissionStore(s => waitingId && s.tasks[waitingId]?.mission_id === missionId
    ? s.tasks[waitingId] : undefined);
  const returnToList = editOrigin?.fromList && mode === "narrow" && originalTask &&
    (!!returnReceipt?.replyId || taskMatchesFilter(originalTask.state, effectiveUi.filter));
  const returnToWaitingTask = () => {
    if (!originalTask || !editOrigin) return;
    if (returnToList) {
      closeSheetInUi(missionId);
      return;
    }
    // An edit can finish while the owner is open. Return to the task's
    // current state even if it has left the filtered list.
    flushSync(() => {
      setEditOrigin(null);
      selectTaskInUi(missionId, originalTask.id);
      patchUi(missionId, { detailTab: editOrigin.detailTab, boardOrigin: editOrigin.boardOrigin });
    });
    const detail = containerRef.current?.querySelector(".mission-workspace-content");
    const action = editOrigin.action === "delivery" ? "data-task-delivery"
      : editOrigin.action === "instruct" ? "data-contact-owner" : "data-detail-owner";
    (detail?.querySelector<HTMLElement>(`[${action}="${editOrigin.owner}"]`)
      ?? detail?.querySelector<HTMLElement>(`[data-detail-owner="${editOrigin.owner}"]`)
      ?? detail?.querySelector<HTMLElement>(".mission-detail-title"))?.focus();
  };
  useEffect(() => {
    const changed = previousSheetOpen.current !== effectiveUi.sheetOpen;
    previousSheetOpen.current = effectiveUi.sheetOpen;
    if (listReceipt && (!returnReceipt || !effectiveUi.sheetOpen)) setListReceipt(null);
    if (editOrigin && (!waitingId || !effectiveUi.sheetOpen || rightPane !== "detail")) {
      setEditOrigin(null);
    }
    if (mode !== "narrow" || !changed || rightPane !== "detail") return;
    if (effectiveUi.sheetOpen && !effectiveUi.selectedRunId) {
      containerRef.current?.querySelector<HTMLElement>(".mission-workspace-content")?.focus();
    } else if (!effectiveUi.sheetOpen && selectedTaskId !== null) {
      const team = containerRef.current?.querySelector(".mission-workspace-team");
      // ReplyIssues focuses its own record on remount, even under a list filter.
      if (returnReceipt?.replyId && team?.querySelector(".reply-issues")) return;
      const issues = returnReceipt?.issueId ? team?.querySelector<HTMLDetailsElement>(".team-delivery-issues") : null;
      if (issues) {
        issues.open = true;
        const buttons = Array.from(issues.querySelectorAll<HTMLButtonElement>("[data-team-issue]"));
        (buttons.find(button => button.dataset.teamIssue === returnReceipt?.issueId) ?? buttons[0])?.focus();
        return;
      }
      const receipt = returnReceipt && !returnReceipt.issueId && !returnReceipt.replyId
        ? team?.querySelector<HTMLElement>(`.mission-task-extra > [data-task-delivery="${selectedTaskId}"]`) : null;
      const source = waitingId ? team?.querySelector<HTMLElement>(`[data-task-id="${waitingId}"]`) : null;
      const row = source?.closest(".mission-team-row-wrap");
      const action = editOrigin?.action === "delivery" ? "data-task-delivery" : "data-contact-owner";
      const contact = editOrigin && editOrigin.action !== "record" && row?.querySelector<HTMLElement>(`[${action}="${selectedTaskId}"]`);
      const owner = contact || row?.querySelector<HTMLElement>(`[data-team-owner="${selectedTaskId}"]`);
      (receipt ?? owner ?? source ?? team?.querySelector<HTMLElement>(`[data-task-id="${selectedTaskId}"]`)
        ?? team?.querySelector<HTMLElement>(".mission-team-search"))?.focus();
    }
  }, [mode, effectiveUi.sheetOpen, effectiveUi.selectedRunId, selectedTaskId, rightPane, waitingId, editOrigin, listReceipt, returnReceipt]);

  const openBoardTask = useCallback((taskId: string, instruct: boolean, crewRole?: string, seatTab?: SeatTab) => {
    rememberBoardSeat(missionId, taskId);
    selectTaskInUi(missionId, taskId, { from: "board", crewRole, seatTab });
    if (instruct) setComposerJump({ taskId });
    else containerRef.current?.querySelector<HTMLElement>(".mission-workspace-content")?.focus();
  }, [missionId, selectTaskInUi]);
  useEffect(() => {
    if (!composerJump) return;
    // The input is locked while the receipt is pending. Focus the group so
    // navigating here cannot also activate the check button with Enter.
    const content = containerRef.current?.querySelector(".mission-workspace-content");
    const panel = composerJump.delivery && content?.querySelector<HTMLElement>(
      composerJump.delivery.review ? ".task-instruction-review" : ".task-instructions .receipt-history");
    const group = panel ?? content?.querySelector<HTMLElement>(".mission-composer");
    group?.scrollIntoView?.({ block: "nearest" });
    const input = composerJump.focusInput
      ? group?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled):not([readonly])") : null;
    (input ?? group)?.focus({ preventScroll: true });
    setComposerJump(null);
  }, [composerJump]);

  // 결정 배너/패널(05 §8): 배너는 현재 질문을 이 페이지 안에서 연다.
  const openDecisions = useMissionStore(useShallow((s) => selectOpenDecisions(s, missionId)));
  const needsRecovery = openDecisions.some(isTaskFailureDecision);
  const { decisionPanelId } = effectiveUi;
  const bannerButton = useRef<HTMLButtonElement>(null);
  const [resumeRequest, setResumeRequest] = useState<{ id: string; from: RefObject<HTMLButtonElement> } | null>(null);
  const setDecisionPanelId = useCallback((id: string | null, resume = false) => {
    setResumeRequest(resume && id ? { id, from: { current: bannerButton.current } } : null);
    patchUi(missionId, { decisionPanelId: id });
  }, [missionId, patchUi]);
  const openTaskDecision = useCallback((id: string) => {
    const request = selectOpenDecisions(useMissionStore.getState(), missionId).find(item => item.id === id);
    if (!request || disconnected) return;
    if (request.kind === "product" && hasReplyDraft(missionId, id)) {
      // The action can move or disappear while the question and assignment load.
      bannerButton.current?.focus({ preventScroll: true });
      setDecisionPanelId(id, true);
      return;
    }
    flushSync(() => setDecisionPanelId(id));
    containerRef.current?.querySelector<HTMLElement>(".mission-decision-situation")?.focus();
  }, [missionId, disconnected, setDecisionPanelId]);
  const selectedDecision = useMissionStore((s) =>
    decisionPanelId !== null ? s.decisions[decisionPanelId] ?? null : null,
  );
  // A retry or reassignment can arrive before the old request is marked obsolete.
  const stalePanel = selectedDecision?.state === "open" && !openDecisions.includes(selectedDecision);
  const panelDecision = stalePanel ? null : selectedDecision;
  useEffect(() => {
    if (rightPane === "board" && boardOrigin && effectiveUi.officeReturn?.source === "decision" && panelDecision?.state === "open" && !summaryOnly) {
      containerRef.current?.querySelector<HTMLElement>(".mission-decision-situation")?.focus();
    }
  }, [rightPane, boardOrigin, effectiveUi.officeReturn, panelDecision, summaryOnly]);
  // 다른 에이전트로 넘어가기 전에 같은 실행의 질문과 승인을 이어서 검토한다.
  const answeredRun = panelDecision?.state === "answered" && (panelDecision.kind === "approval" || panelDecision.kind === "product")
    ? panelDecision.requesting_run_id : null;
  const nextOpenDecision = openDecisions.find(decision => decision.blocking)
    ?? (answeredRun ? openDecisions.find(d => d.requesting_run_id === answeredRun &&
      (d.kind === "approval" || d.kind === "product")) : undefined)
    ?? openDecisions[0] ?? null;
  const nextOpenDecisionId = nextOpenDecision?.id ?? null;
  const panelState = panelDecision?.state ?? null;
  const panelFocus = useRef<HTMLElement | null>(null);
  const [notice, setNotice] = useState<DecisionNotice | null>(null);
  const focusWorkspace = useCallback(() => {
    (officeBack.current ?? containerRef.current?.querySelector<HTMLButtonElement>(
      '.mission-workspace-nav > button[aria-pressed="true"]') ?? containerRef.current)?.focus();
  }, []);
  useLayoutEffect(() => {
    // On a handoff, read the new question before any of its actions. Leave
    // focus alone if the user already moved to a different part of the page.
    if (!panelFocus.current || panelFocus.current.isConnected) return;
    panelFocus.current = null;
    if (document.activeElement !== document.body) return;
    const question = containerRef.current?.querySelector<HTMLElement>(".mission-decision-situation");
    const banner = bannerButton.current;
    if (question) question.focus();
    else if (banner && !banner.disabled) banner.focus();
    else focusWorkspace();
  }, [decisionPanelId, stalePanel, disconnected, focusWorkspace]);
  useEffect(() => {
    if (stalePanel) {
      // Do not put the user into a different agent's answer form.
      setNotice({ kind: "closed", missionId });
      setDecisionPanelId(null);
      return;
    }
    if (decisionPanelId === null || panelState === null || panelState === "open") return;
    if (panelState === "answered") {
      // 답한 결정에 머물지 않는다: 다음 열린 결정으로, 없으면 패널을 닫는다.
      setNotice({ kind: "saved", missionId, decisionId: decisionPanelId });
      setDecisionPanelId(nextOpenDecisionId);
    } else if (nextOpenDecisionId === null) {
      setDecisionPanelId(null);
    }
  }, [missionId, decisionPanelId, panelState, nextOpenDecisionId, setDecisionPanelId, stalePanel]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), DECISION_SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const bannerDecision = panelDecision?.state === "open" ? panelDecision : nextOpenDecision;

  const onErrorAction = (action: MissionErrorAction) => {
    switch (action) {
      case "resync":
        void syncMission(missionId);
        return;
      case "open_settings":
        useWorkbenchStore.getState().openSettings("missions");
        return;
      case "change_model": {
        const taskId = modelChangeTaskId(missionId, selectedTaskId);
        if (taskId !== null) openTaskDetail(missionId, taskId);
        return;
      }
      case "open_list":
        useWorkbenchStore.getState().openModal({ kind: "mission-list" });
        return;
      case "retry":
        void syncMission(missionId);
        return;
      case "login":
        // 안내는 MissionErrorNotice가 펼친다.
        return;
    }
  };

  // 재연결한 데몬에 없는 미션은 이전 스냅샷의 카드와 제어 동작을 노출하지 않는다.
  if (syncProblem === "not_found") {
    return (
      <div className="mission-page mission-page-loading mission-not-found" ref={attachContainer} data-testid="mission-not-found"
        role="main" aria-label={t("missions.notFound.title")} tabIndex={-1}>
        <div role="alert">
          <h2>{t("missions.notFound.title")}</h2>
          <p className="muted">{t("missions.notFound.body")}</p>
        </div>
        <button type="button" onClick={() => closeMissionTab(missionId)} data-testid="not-found-close">
          {t("missions.notFound.closeTab")}
        </button>
      </div>
    );
  }
  if (!mission) {
    return (
      <div className={`mission-page mission-page-loading${disconnected ? " offline" : ""}`} ref={attachContainer}
        role="main" aria-label={t("missions.tabTitle")} tabIndex={-1}>
        <SyncNotice
          initial
          onRetry={retrySync}
          error={syncError}
          loading={loading}
          disconnected={disconnected}
          onAction={onErrorAction}
        />
      </div>
    );
  }

  const onOpenTask = (taskId: string) => openTaskDetail(missionId, taskId);
  const onOpenRunId = (runId: string) => {
    const run = useMissionStore.getState().runs[runId];
    if (run) openTaskDetail(missionId, run.task_id);
  };
  const onOpenResult = () => {
    chooseRightPane(missionId, "result");
    patchUi(missionId, { narrowView: "result" });
    // 결과 화면의 `내 브랜치로 가져오기` 안내로 이동한다(그려진 뒤).
    setTimeout(() => {
      containerRef.current?.querySelector<HTMLElement>("[data-testid='result-import']")?.scrollIntoView?.({ block: "nearest" });
    }, 0);
  };
  const onRequestChanges = () => {
    chooseRightPane(missionId, "lead");
    patchUi(missionId, { narrowView: "lead" });
    // 좁은 화면이면 대화 영역이 새로 그려지고, 입력창은 초안 복원이 끝나야 활성화된다 —
    // 잠시 기다렸다가 초점을 준다(끝난 작업처럼 입력창이 없으면 그만둔다).
    const focusComposer = (attempt: number) => {
      const input = containerRef.current?.querySelector<HTMLTextAreaElement>("[data-testid='lead-composer']");
      if (input && !input.disabled) {
        input.focus();
        return;
      }
      if (attempt < 20) composerFocusTimer.current = setTimeout(() => focusComposer(attempt + 1), 50);
    };
    clearTimeout(composerFocusTimer.current);
    composerFocusTimer.current = setTimeout(() => focusComposer(0), 0);
  };
  const onArchived = () => {
    showArchiveUndoToast({ missionId, title: mission.title });
    closeMissionTab(missionId);
  };

  const paneLabels = {
    board: t("missions.workspace.board"),
    lead: t("missions.workspace.lead"),
    result: t("missions.result.title"),
  };
  const resultPending = mission.phase === "awaiting_acceptance";
  const showNavigation = rightPane !== "board" && (mode !== "narrow" || (rightPane === "detail" && !effectiveUi.sheetOpen));
  const showContent = mode !== "narrow" || !showNavigation;
  const fleetGuide = !selectedTaskLive && mission.state === "running" && (
    <p className="muted mission-detail-empty">
      {t("missions.start.manage")}{" "}
      <button type="button" onClick={openMissionFleet}>{t("missions.fleet.title")}</button>
    </p>
  );

  // 끊김이면 이 영역들의 변경 요청 버튼을 한꺼번에 막는다(읽기는 그대로).
  const guarded = (content: JSX.Element) => (
    <fieldset className="mission-action-guard" disabled={disconnected}>
      {content}
    </fieldset>
  );
  const runDetail = (task: Task) =>
    guarded(
      <RunDetail
        key={waitingId ? task.id : undefined}
        boardRecord={fromBoard}
        mission={mission}
        teamModels={models ?? null}
        task={task}
        revealComposer={composerJump?.taskId === task.id}
        deliveryTarget={composerJump?.taskId === task.id ? composerJump.delivery : undefined}
        onOpenInstructions={openInstructions}
        onSelectRelatedTask={(related, waitingId) => {
          flushSync(() => {
            if (fromBoard && !waitingId) openBoardTask(related.id, false);
            else selectTeamTask(related.id, waitingId);
          });
          containerRef.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
        }}
        onOpenQuestion={openTaskDecision}
        onOpenPreviousAttempt={runId => patchUi(missionId, { selectedRunId: runId, selectedByUser: true, sheetOpen: true })}
        detailTab={effectiveUi.detailTab}
        onDetailTabChange={(tab) => patchUi(missionId, { detailTab: tab })}
        onOpenLead={() => {
          closeSheetInUi(missionId);
          onRequestChanges();
        }}
      />,
    );
  const resultReview = () =>
    <Suspense fallback={<p role="status">{t("agentSessions.loading")}</p>}>
      {guarded(
        <ResultReview
          mission={mission}
          initialSection={resultTarget}
          onBackToBoard={resultTarget && !disconnected ? () => chooseRightPane(missionId, "board") : undefined}
          onRefresh={() => void syncMission(missionId)}
          onOpenTask={onOpenTask}
          onOpenDecision={(decisionId) => setDecisionPanelId(decisionId)}
          onRequestChanges={onRequestChanges}
          onArchived={onArchived}
        />,
      )}
    </Suspense>;
  const pendingDot = resultPending ? (
    <span className="mission-pending-dot" title={t("missions.page.resultPending")} data-testid="result-pending-dot">
      <span className="mission-visually-hidden">{t("missions.page.resultPending")}</span>
    </span>
  ) : null;

  return (
    <div
      className={`mission-page mission-workspace mode-${mode}${disconnected ? " offline" : ""}`}
      ref={attachContainer}
      data-mode={mode}
      data-connection={connection.status}
      data-testid="mission-page"
      onFocusCapture={event => {
        panelFocus.current = event.target.closest(".mission-decision") ? event.target : null;
      }}
      onBlurCapture={event => { if (event.relatedTarget) panelFocus.current = null; }}
      role="region"
      aria-label={mission.title || t("missions.tabTitle")}
      tabIndex={-1}
    >
      <MissionHeader
        mission={mission}
        needsRecovery={needsRecovery}
        decisions={openDecisions}
        disconnected={disconnected}
        onOpenTask={taskId => {
          flushSync(() => onOpenTask(taskId));
          containerRef.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
        }}
        onOpenRunId={onOpenRunId}
        onErrorAction={onErrorAction}
        onArchived={onArchived}
      />
      <SyncNotice
        initial={summaryOnly}
        showingBoardSnapshot={rightPane === "board" && syncStatus?.hasSnapshot}
        retrying={retrying}
        onRetry={retrySync}
        error={syncError}
        loading={loading}
        disconnected={disconnected}
        onAction={onErrorAction}
      />
      <DecisionBanner
        decision={bannerDecision}
        requests={openDecisions}
        trigger={bannerButton}
        focusWorkspace={focusWorkspace}
        expanded={bannerDecision !== null && decisionPanelId === bannerDecision.id}
        notice={notice?.missionId === missionId ? notice : null}
        disconnected={disconnected}
        onChoose={request => {
          if (disconnected || !selectOpenDecisions(useMissionStore.getState(), missionId).includes(request)) return;
          if (decisionPanelId === request.id) return setDecisionPanelId(null);
          openTaskDecision(request.id);
        }}
      />
      {decisionPanelId !== null && panelDecision && !disconnected ? (
        <DecisionPanel
          key={panelDecision.id}
          mission={mission}
          decision={panelDecision}
          resumeReplyFrom={resumeRequest?.id === panelDecision.id ? resumeRequest.from : undefined}
          currentDecisionId={nextOpenDecisionId}
          onJumpToCurrent={() => setDecisionPanelId(nextOpenDecisionId)}
          onAnsweredFocus={() => {
            if (!nextOpenDecisionId) focusWorkspace();
          }}
          onOpenAttempt={openAttempt}
          onOpenTask={onOpenTask}
        />
      ) : null}
      {!summaryOnly && <nav className="mission-workspace-nav" aria-label={mission.title.trim() || t("missions.tabTitle")}>
        {effectiveUi.officeReturn?.source && <button type="button" ref={officeBack} data-testid="board-open-office"
          onClick={() => openBoardOffice(missionId)}>
          ← {t(!effectiveUi.officeReturn.taskId ? "missions.office.title"
            : effectiveUi.officeReturn.recordId || effectiveUi.officeReturn.trackedRunId
              ? "missions.office.backToRecord" : "missions.office.backToSeat")}
        </button>}
        <button type="button" aria-pressed={rightPane === "detail"} data-testid="toggle-detail"
          onClick={() => { chooseRightPane(missionId, "detail"); if (mode === "narrow") closeSheetInUi(missionId); }}>
          {t("missions.workspace.team")}
        </button>
        <button type="button" data-testid="toggle-board" aria-pressed={rightPane === "board"}
          onClick={fromBoard ? backToBoard : () => {
            if (rightPane !== "board" && effectiveUi.boardOverview === undefined) {
              patchUi(missionId, { boardOverview: true });
            }
            chooseRightPane(missionId, "board");
          }}>
          {paneLabels.board}
        </button>
        <button type="button" data-testid="toggle-lead" aria-pressed={rightPane === "lead"} onClick={() => {
          chooseRightPane(missionId, "lead");
          // 확대 시 열린 결정 패널 아래로 밀린 입력란을 드러내되 탭의 초점은 유지한다.
          if (mode === "narrow") requestAnimationFrame(() => {
            containerRef.current?.querySelector<HTMLElement>(".mission-lead .mission-composer")?.scrollIntoView?.({ block: "nearest" });
          });
        }}>
          {paneLabels.lead}
        </button>
        <button type="button" aria-pressed={rightPane === "result"} data-testid="toggle-result"
          onClick={() => chooseRightPane(missionId, "result")}>
          {paneLabels.result}{pendingDot}
        </button>
        <RoleInstructions key={"instructions-" + missionId} mission={mission}
          currentRole={rightPane === "detail" && showContent ? selectedTaskLive?.role : "lead"} />
        <PendingMessages key={missionId} missionId={missionId} onOpen={({ taskId, sourceId }) => {
          if (sourceId || !taskId) {
            patchUi(missionId, { rightPane: "lead", narrowView: "lead", focusMessageId: sourceId });
          } else {
            openTaskDetail(missionId, taskId);
          }
          if (!sourceId) setComposerJump({ taskId });
        }} />
      </nav>}
      {catalogFailed && <div className="mission-catalog-error" role="alert">
        {t("missions.office.catalogError")}
        <button type="button" onClick={() => {
          containerRef.current?.querySelector<HTMLButtonElement>('[data-testid="toggle-detail"]')?.focus();
          retryCatalog();
        }}>{t("missions.detail.refreshBindings")}</button>
      </div>}
      {!summaryOnly && <div className="mission-body mission-workspace-body">
        {showNavigation ? (
          <div className="mission-workspace-team" aria-label={t("missions.workspace.team")}
            role={showContent ? "complementary" : "main"} tabIndex={showContent ? undefined : -1}>
            <TeamList
              missionId={missionId}
              disconnected={disconnected}
              revealTaskId={waitingId}
              models={models}
              selectedTaskId={rightPane === "detail" ? effectiveUi.selectedTaskId : null}
              filter={effectiveUi.filter}
              search={effectiveUi.search}
              onSelectTask={selectTeamTask}
              onOpenInstructions={openInstructions}
              onOpenReply={openReply}
              returnReplyId={returnReceipt?.replyId}
              returnInstructRunId={returnReceipt?.instructRunId}
              onOpenAttempt={openAttempt}
              onOpenDecision={disconnected ? undefined : openTaskDecision}
              focusOnlyOnMove={mode === "narrow"}
              onFilterChange={(filter) => patchUi(missionId, { filter })}
              onSearchChange={(search) => patchUi(missionId, { search })}
            />
            {!showContent && fleetGuide}
          </div>
        ) : null}
        {showContent ? (
          <main className="mission-workspace-content" data-testid="right-bottom" tabIndex={-1}
            data-board-record={fromBoard || undefined}
            aria-label={rightPane === "detail" ? selectedTaskLive?.title : paneLabels[rightPane]}
            onKeyDown={(event) => {
              if (mode === "narrow" && rightPane === "detail" && event.key === "Escape"
                && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (originalTask) returnToWaitingTask();
                else if (fromBoard) backToBoard();
                else closeSheetInUi(missionId);
              }
            }}>
            {rightPane === "board" ? (
              <OrchestrationBoard key={missionId} mission={mission} decisions={openDecisions} disconnected={disconnected}
                open={openBoardTask}
                returnTo={boardOrigin}
                openDecision={openTaskDecision}
                openResult={target => {
                  setResultTarget(target);
                  chooseRightPane(missionId, "result");
                }}
                openLead={onRequestChanges}
                openTab={task => useWorkbenchStore.getState().openAgentViewTab(missionId, task.id, task.title)}
              />
            ) : rightPane === "lead" ? (
              <LeadConversation
                mission={mission}
                disconnected={disconnected}
                onOpenRun={openAttempt}
                onStartFollowUp={() => void openNewMissionFrom(mission, "follow-up")}
                onStartSameGoal={() => void openNewMissionFrom(mission, "same-goal")}
                onOpenSettings={() => useWorkbenchStore.getState().openSettings("missions")}
                onOpenResult={onOpenResult}
              />
            ) : rightPane === "result" ? resultReview() : (
              <>
                <div className="mission-workspace-toolbar">
                  {originalTask ? (
                    <button type="button" className="mission-edit-back" data-return-waiting={originalTask.id}
                      title={originalTask.title} onClick={returnToWaitingTask}>
                      ← {returnToList ? t("missions.workspace.back")
                        : t("missions.team.returnTask", { number: originalTask.ordinal + 1 })} · {originalTask.title}
                    </button>
                  ) : fromBoard ? (
                    <button type="button" className="mission-board-back" onClick={backToBoard}>← {t("missions.flow.back")}</button>
                  ) : mode === "narrow" ? (
                    <button type="button" onClick={() => closeSheetInUi(missionId)}>{t("missions.workspace.back")}</button>
                  ) : null}
                  <span className="muted">{t(effectiveUi.selectedRunId ? "missions.team.recordOnly" : "missions.workspace.record")}</span>
                  {selectedTaskLive && effectiveUi.selectedRunId ? (
                    <button type="button" onClick={() => {
                      flushSync(() => patchUi(missionId, { selectedRunId: null, detailTab: "activity" }));
                      containerRef.current?.querySelector<HTMLElement>(".mission-detail-title")?.focus();
                    }}>{t("missions.team.currentTask")}</button>
                  ) : selectedTaskLive ? (
                    <button type="button" onClick={() => useWorkbenchStore.getState().openAgentViewTab(missionId, selectedTaskLive.id, selectedTaskLive.title)}>
                      {t("missions.workspace.openTab")}
                    </button>
                  ) : null}
                </div>
                {selectedTaskLive && effectiveUi.selectedRunId ? (
                  <AttemptRecord key={effectiveUi.selectedRunId} task={selectedTaskLive} runId={effectiveUi.selectedRunId}
                    boardRecord={fromBoard} />
                ) : selectedTaskLive ? runDetail(selectedTaskLive) : (
                  <p className="muted mission-detail-empty">
                    {mission.state === "draft"
                      ? t("missions.draft.empty", { start: t("missions.draft.start") })
                      : hasTasks
                        ? t("missions.detail.noSelection")
                        : syncStatus && !syncStatus.hasSnapshot
                          ? t(disconnected || syncError !== null ? "missions.sync.failed" : "missions.sync.loading")
                          : t("missions.detail.noTasks", { lead: t("missions.workspace.lead") })}
                  </p>
                )}
                {fleetGuide}
              </>
            )}
          </main>
        ) : null}
      </div>}
    </div>
  );
}

/**
 * 연결·동기화 알림(05 §10): 끊김 > 일시 지연 > 실패 순으로 하나만.
 * 일시 오류(BUSY·timeout·SNAPSHOT_EXPIRED)는 끊김으로 표시하지 않는다.
 */
function SyncNotice(props: {
  initial?: boolean;
  showingBoardSnapshot?: boolean;
  retrying?: boolean;
  onRetry: () => void;
  error: string | null;
  loading: boolean;
  disconnected: boolean;
  onAction: (action: MissionErrorAction) => void;
}): JSX.Element | null {
  const { t } = useI18n();
  if (props.disconnected) {
    return (
      <div className="mission-connection-lost" role="alert" data-testid="connection-lost">
        <span>{t("missions.disconnected")}</span>
      </div>
    );
  }
  // 첫 조회와 일시 지연 사이에서 같은 라이브 영역을 유지한다.
  if ((props.initial || (props.retrying && props.loading)) && props.error === null) {
    return (
      <div className={props.initial ? "mission-sync-loading muted" : "mission-sync-delayed muted"}>
        <span role="status">{t("missions.sync.loading")}</span>
      </div>
    );
  }
  const problem = classifySyncError(props.error);
  if (problem === "none" || props.error === null) return null;
  const boardNotice = props.showingBoardSnapshot ? t("missions.board.refreshFailed") : undefined;
  if (problem === "transient") {
    return (
      <div className="mission-sync-delayed" data-testid="sync-delayed">
        <span role="status">{boardNotice ?? t("missions.sync.delayed")}</span>
        <button type="button" disabled={props.loading} onClick={props.onRetry} data-testid="sync-retry">
          {t("missions.sync.tryAgain")}
        </button>
      </div>
    );
  }
  const error = missionError(t, syncErrorCause(props.error));
  // 커서 반복처럼 RPC 코드가 없는 조회 실패도 새 스냅샷으로 다시 시작할 수 있다.
  return (
    <div className="mission-sync-error" data-testid="sync-error">
      <MissionErrorNotice
        heading={boardNotice}
        error={error.code === null && error.action === null ? { ...error, action: "retry" } : error}
        onRetry={props.onRetry}
        onAction={props.onAction}
      />
    </div>
  );
}

type HeaderControl = Exclude<MissionControlAction, "unarchive">;

/** 시작이 거절됐을 때 같은 목표로 새 작업을 만들어야 하는 사유(저장소·기준 커밋이 바뀜). */
const RECREATE_REASONS: ReadonlySet<string> = new Set(["base_changed", "repository_changed"]);

function controlAllowed(mission: Mission, action: HeaderControl): boolean {
  switch (action) {
    case "start":
      return mission.state === "draft";
    case "pause":
      return mission.state === "running";
    case "resume":
      return mission.state === "paused" || mission.state === "pausing";
    case "cancel":
      return !TERMINAL_MISSION_STATES.has(mission.state) && mission.state !== "stopping";
    case "archive":
      return TERMINAL_MISSION_STATES.has(mission.state) && mission.archived_at === null;
    case "pin":
      return !mission.content_pinned_at;
    case "unpin":
      return !!mission.content_pinned_at;
  }
}

// 승인 대기 중인 실행도 슬롯을 차지한다. 다른 에이전트가 일하는 동안에는 팀 전체를 대기로 표시하지 않는다.
function inputWaitKey(runs: readonly Run[], liveCount: number, decisions: readonly Decision[], idleTasks: readonly Task[] | null) {
  if (liveCount) {
    for (const run of runs) {
      if (!LIVE_RUN_STATES.includes(run.state) || run.state === "awaiting_input") continue;
      if (run.state !== "running" || !decisions.some(d => (d.kind === "approval" || d.kind === "product") &&
        d.requesting_run_id === run.id && d.affected_task_ids.includes(run.task_id))) return null;
    }
    return "missions.taskStatus.awaitingInput";
  }
  if (decisions.some(d => d.blocking && !isTaskFailureDecision(d))) return "missions.decision.title";
  // 질문을 결과로 반환한 실행은 이미 종료되어 있을 수 있다.
  return idleTasks?.some(task => task.state === "awaiting_input" && decisions.some(d => matchesTaskInput(task, d)))
    ? "missions.taskStatus.awaitingInput" : null;
}

/** mission header — 제목 · 상태 · phase · 제어 드롭다운(05 §1·§8). */
function MissionHeader(props: {
  mission: Mission;
  needsRecovery: boolean;
  decisions: readonly Decision[];
  disconnected: boolean;
  onOpenTask: (taskId: string) => void;
  onOpenRunId: (runId: string) => void;
  onErrorAction: (action: MissionErrorAction) => void;
  onArchived: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const mission = props.mission;
  const liveRuns = useMissionStore((s) => selectLiveRunCount(s, mission.id));
  const runs = useMissionStore(s => selectMissionRuns(s, mission.id));
  const active = mission.state === "running" && !mission.archived_at && !props.disconnected;
  const idleTasks = useMissionStore(s => active && !liveRuns ? selectTaskList(s, mission.id) : null);
  const { waitingForPlan } = useRepairLinks(idleTasks && !props.decisions.length ? mission.id : null);
  const waitKey = useMemo(() => {
    if (mission.state === "running" && !liveRuns && props.needsRecovery) return "missions.taskStatus.recovery";
    if (!active) return null;
    if (liveRuns || props.decisions.length) return inputWaitKey(runs, liveRuns, props.decisions, idleTasks);
    return idleTasks && missionWaitKey(mission, idleTasks, waitingForPlan);
  }, [active, mission, runs, liveRuns, props.decisions, props.needsRecovery, idleTasks, waitingForPlan]);
  const clis = useMemo(() => runCliNames(runs, liveRuns), [runs, liveRuns]);
  // 멈추는 중: 실행 자리를 잡은 실행(live + 종료 증거 없는 불확실 실행)을 센다. 첫 실행 열기는
  // 종료 증거가 없는 실행을 먼저 연다 — 상세에서 "프로세스 종료를 직접 확인했습니다" 동선이 보인다.
  const waitingRuns = useMissionStore((s) => selectSlotHoldingRunCount(s, mission.id));
  const firstWaitingRunId = useMissionStore((s) => selectFirstRunAwaitingExit(s, mission.id));
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirm, setConfirm] = useState<"cancel" | "archive" | "unpin" | "delete-draft" | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [repositoryOpen, setRepositoryOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const startRequested = useMissionUiStore((s) => s.perMission[mission.id]?.startRequested ?? false);
  const [error, setError] = useState<MissionUiError | null>(null);
  const lastAction = useRef<HeaderControl | "delete-draft" | null>(null);
  const draft = mission.state === "draft";
  const savingDraftTeam = useMissionUiStore(s => draft && s.perMission[mission.id]?.teamSave?.status === "pending");
  const terminal = TERMINAL_MISSION_STATES.has(mission.state);
  const settling = mission.state === "stopping" || mission.state === "pausing";
  const menuRef = useRef<HTMLDivElement | null>(null);
  const controlButton = useRef<HTMLButtonElement>(null);
  const stateLabel = useRef<HTMLSpanElement>(null);
  const cancelOpener = useRef("mission-control");
  const cancelPanel = useRef<HTMLDivElement>(null);
  const controlPending = useRef(false);
  const canCancel = controlAllowed(mission, "cancel");
  // 초안 중단까지 성공했다면 보관 단계만 다시 확인한다.
  const deleteRetry = draft ? "delete-draft"
    : mission.state === "cancelled" && mission.archived_at === null ? "archive" : null;
  useEffect(() => {
    // 제어 요청 실패와 상태 동기화가 어느 순서로 도착해도 무효한 재시도를 남기지 않는다.
    if (!canCancel && confirm === "cancel") {
      if (cancelPanel.current?.contains(document.activeElement)) stateLabel.current?.focus();
      setConfirm(null);
    }
    const action = lastAction.current;
    if (!error || !action) return;
    if (action === "delete-draft" ? !deleteRetry : !controlAllowed(mission, action)) setError(null);
  }, [mission, canCancel, confirm, error, deleteRetry]);

  const askToStop = (opener: string) => {
    cancelOpener.current = opener;
    setMenuOpen(false);
    setError(null);
    setConfirm("cancel");
  };
  const openAtEnd = useRef(false);
  const enterMenu = useCallback((menu: HTMLDivElement | null) => {
    if (!menu) return;
    const items = menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    (items[openAtEnd.current ? items.length - 1 : 0] ?? menu).focus();
  }, []);

  const menuKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      // Tab은 메뉴 단추 위치에서 브라우저의 다음·이전 초점으로 이어진다.
      controlButton.current?.focus();
      setMenuOpen(false);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (!items.length) return;
    const current = items.findIndex(item => item === document.activeElement);
    let next = 0;
    if (event.key === "End") next = items.length - 1;
    if (event.key === "ArrowUp") next = current <= 0 ? items.length - 1 : current - 1;
    if (event.key === "ArrowDown") next = (current + 1) % items.length;
    items[next].focus();
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as globalThis.Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const control = async (action: HeaderControl) => {
    if (controlPending.current) return;
    if (action === "start" && useMissionUiStore.getState().getUi(mission.id).teamSave?.status === "pending") return;
    lastAction.current = action;
    // 전송한 중단 요청은 철회할 수 없으므로 확인창 대신 진행 상태를 보여 준다.
    if (action === "cancel") {
      setConfirm(null);
      stateLabel.current?.focus();
    }
    if (menuOpen && (action === "pause" || action === "resume")) controlButton.current?.focus();
    setMenuOpen(false);
    const client = getMissionClient();
    if (!client) {
      setConfirm(null);
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    controlPending.current = true;
    setBusy(true);
    setError(null);
    let sent = false;
    try {
      const result = await mutateWithResync(mission.id, (current) => {
        // 재개가 충돌했다면 그사이 재개했다 다시 멈췄는지 알 수 없다. 새 일시정지를 되돌리지 않게 다시 보내지 않는다.
        if (action === "resume" && sent) return null;
        sent = true;
        return controlAllowed(current, action) && (action !== "start" ||
          (current.repository_id === mission.repository_id && current.repository_path === mission.repository_path &&
            current.base_oid === mission.base_oid))
          ? client.missionControl({
              request_id: newRequestId(),
              mission_id: current.id,
              expected_revision: current.revision,
              action,
            })
          : null;
      });
      setConfirm(null);
      // 변경 이벤트가 누락돼도 응답보다 오래된 화면은 기존 동기화 경로로 갱신한다.
      if (client === getMissionClient()) {
        syncMissionFromHint(mission.id, result.event_seq);
        if (action === "archive") props.onArchived();
      }
    } catch (cause) {
      setConfirm(null);
      if (action === "archive" && client !== getMissionClient()) return;
      // 제어는 처리되고 응답만 유실될 수 있으므로 재시도를 제시하기 전에 상태를 확인한다.
      if (action !== "archive" && client === getMissionClient()) {
        const { missions, syncMission } = useMissionStore.getState();
        if (missions[mission.id] && controlAllowed(missions[mission.id], action)) {
          await syncMission(mission.id);
        }
        const current = useMissionStore.getState().missions[mission.id];
        if (current && !controlAllowed(current, action)) return;
      }
      setError(missionError(t, cause));
    } finally {
      controlPending.current = false;
      setBusy(false);
    }
  };

  // Creation hands startup to this mounted view so failures use the same
  // retry/recreate controls as any other draft. Consume before dispatching.
  useEffect(() => {
    if (props.disconnected || savingDraftTeam || !startRequested || !useMissionUiStore.getState().perMission[mission.id]?.startRequested) return;
    useMissionUiStore.getState().patchUi(mission.id, { startRequested: false });
    if (mission.state === "draft") void control("start");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot request, not a render-driven retry
  }, [mission.id, startRequested, props.disconnected, savingDraftTeam]);

  /**
   * 초안 삭제: 초안을 중단(cancel)한 뒤 보관한다. 보관은 목록 분류라 되돌리기 토스트가 뜬다.
   * 중단 직후 store가 아직 draft일 수 있어 한 번 동기화하고, 그래도 늦으면 중단 결과의 revision을 쓴다.
   */
  const deleteDraft = async () => {
    if (controlPending.current) return;
    lastAction.current = "delete-draft";
    setConfirm(null);
    stateLabel.current?.focus();
    setMenuOpen(false);
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    controlPending.current = true;
    setBusy(true);
    setError(null);
    try {
      // 확인 후에도 초안인 작업을 직접 중단한 경우에만 보관한다.
      const cancelled = await mutateWithResync(mission.id, (current) =>
        current.state === "draft"
          ? client.missionControl({
              request_id: newRequestId(),
              mission_id: current.id,
              expected_revision: current.revision,
              action: "cancel",
            })
          : null,
      );
      // 중단한 연결에서만 상태를 다시 읽고 보관을 이어간다.
      if (client !== getMissionClient()) return;
      await useMissionStore.getState().syncMission(mission.id);
      if (client !== getMissionClient()) return;
      await mutateWithResync(mission.id, (current) => {
        if (current.archived_at !== null) return null;
        const stale = BigInt(current.revision) < BigInt(cancelled.revision);
        if (!stale && current.state !== "cancelled") return null;
        return client.missionControl({
          request_id: newRequestId(),
          mission_id: current.id,
          expected_revision: stale ? cancelled.revision : current.revision,
          action: "archive",
        });
      });
      if (client === getMissionClient()) props.onArchived();
    } catch (cause) {
      if (client === getMissionClient()) setError(missionError(t, cause));
    } finally {
      controlPending.current = false;
      setBusy(false);
    }
  };

  // 중단 확인을 취소하면 상단 중단 버튼 또는 메뉴를 연 버튼으로 돌아간다.
  const dismissConfirm = (opener: string) => {
    setConfirm(null);
    const target = opener === "mission-control" ? cancelOpener.current : opener;
    const button = menuRef.current?.querySelector<HTMLButtonElement>(`[data-testid='${target}']`) ?? controlButton.current;
    // 확인 중 연결이 끊기면 비활성화된 버튼 대신 현재 미션 상태로 돌아간다.
    (button && !button.disabled ? button : stateLabel.current)?.focus();
  };

  const closeEditor = () => {
    setLimitsOpen(false);
    setTeamOpen(false);
    menuRef.current?.querySelector<HTMLElement>(".mission-control-button")?.focus();
  };

  const panelKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Tab") return cyclePanelTab(event);
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.currentTarget.getAttribute("role") === "dialog") closeEditor();
    else dismissConfirm(confirm === "archive" ? "mission-archive" : confirm === "unpin" ? "mission-pin" : confirm === "delete-draft" ? "mission-draft-delete" : "mission-control");
  };

  // 메뉴 항목을 교체할 때 한 번만 진입한다. 수정 중 다시 그려져도 초점을 유지한다.
  const enterLimits = useCallback((panel: HTMLDivElement | null) => {
    if (panel) (modalControls(panel)[0] ?? panel).focus();
  }, []);

  const retryLast = () => {
    const action = lastAction.current;
    if (action === null) return;
    if (action === "delete-draft") {
      setError(null);
      setConfirm(deleteRetry);
      return;
    }
    // 중단·보관·본문 고정 해제는 다시 확인을 받는다.
    if (action === "cancel" || action === "archive" || action === "unpin") {
      setError(null);
      setConfirm(action);
      return;
    }
    // 시작·일시정지·재개를 다시 요청하면 오류와 함께 재시도 버튼이 사라진다.
    controlButton.current?.focus();
    void control(action);
  };

  const editingRepository = draft && repositoryOpen;
  const blocked = busy || startRequested || props.disconnected || editingRepository;
  const pendingAction = busy ? lastAction.current : null;

  return (
    <header className="mission-header">
      <div className="mission-header-title">
        <h2>{mission.title}</h2>
        {mission.policy.full_access && <span className="mission-full-access" title={t("missions.create.fullAccessHint")}>{t("missions.create.fullAccess")}</span>}
        <span className="muted mission-header-repo" title={mission.repository_path}>{repositoryName(mission.repository_path)}</span>
        {clis && <span>{liveRuns ? `CLI · ${clis}` : t("missions.list.cliHistory", { names: clis })}</span>}
        <span ref={stateLabel} tabIndex={-1} className={`mission-state state-${waitKey === "missions.taskStatus.recovery" ? "failed" : waitKey ? "waiting" : mission.state}`} role="status">
          {t(waitKey ?? missionStateLabelKey(mission.state))}
        </span>
        {!draft && !terminal && !waitKey && <span className="muted" role="status">· {t(phaseLabelKey(mission.phase))}</span>}
        {mission.content_pinned_at && (
          <span className="muted" title={t("missions.control.pinHint")} data-testid="mission-content-pinned">{t("missions.control.pinned")}</span>
        )}
        <span className="muted mission-elapsed" data-testid="mission-elapsed" title={t("missions.time.definition")}>
          {t("missions.time.budget", { elapsed: formatElapsedTime(mission.active_time_ms) })}
        </span>
        <span role="status">
          {pendingAction === "start" && draft && t("missions.draft.starting")}
          {savingDraftTeam && !teamOpen && t("missions.common.saving")}
          {pendingAction === "pause" && controlAllowed(mission, "pause") && t("missions.control.pausePending")}
          {pendingAction === "resume" && controlAllowed(mission, "resume") && t("missions.control.resumePending")}
          {pendingAction === "cancel" && canCancel && <>{t("missions.control.cancelPending")} · ID · <bdi>{mission.id}</bdi></>}
          {pendingAction === "archive" && t("missions.control.archivePending")}
          {pendingAction === "pin" && t("missions.control.pinPending")}
          {pendingAction === "unpin" && t("missions.control.unpinPending")}
          {pendingAction === "delete-draft" && t("missions.draft.deleting")}
        </span>
      </div>
      {/* 누르면 상태나 초점이 바뀌어 반대 조작이 그 자리에 온다. 길게 누른 Enter와 더블클릭의 둘째 누름은 새 조작이 아니다. */}
      <div className="mission-header-actions" ref={menuRef} onKeyDownCapture={ignoreHeldEnter}>
        {settling ? (
          <span className="muted mission-quick-wait" role="status">
            {t("missions.control.waitingRuns", { count: waitingRuns })}
          </span>
        ) : null}
        {mission.state === "running" || controlAllowed(mission, "resume") ? (
          <>
            <button
              type="button"
              className="mission-quick-toggle"
              disabled={blocked || confirm !== null || limitsOpen || teamOpen}
              data-testid="mission-quick-toggle"
              onClickCapture={ignoreSecondClick}
              onClick={() => {
                controlButton.current?.focus();
                void control(mission.state === "running" ? "pause" : "resume");
              }}
            >
              {t(mission.state === "running" ? "missions.control.pause" : "missions.control.resume")}
            </button>
            <button type="button" className="mission-quick-stop" disabled={blocked || limitsOpen || teamOpen}
              data-testid="mission-quick-stop" onClickCapture={ignoreSecondClick} onClick={() => askToStop("mission-quick-stop")}>
              {t("missions.control.stopShort")}
            </button>
          </>
        ) : null}
        <button
          ref={controlButton}
          type="button"
          className="mission-control-button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={terminal || props.disconnected || editingRepository}
          title={terminal ? t("missions.control.disabledTerminal") : props.disconnected ? t("missions.control.offline") : undefined}
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
              event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            openAtEnd.current = event.key === "ArrowUp";
            setMenuOpen(true);
          }}
          onClick={() => {
            openAtEnd.current = false;
            setMenuOpen(!menuOpen);
          }}
          data-testid="mission-control"
        >
          {t("missions.page.controlMenu")} ▾
        </button>
        {menuOpen ? (
          <div className="mission-control-menu" role="menu" data-testid="mission-control-menu"
            ref={enterMenu} tabIndex={-1} aria-label={t("missions.page.controlMenu")} onKeyDown={menuKeys}>
            {settling ? (
              <>
                <div className="mission-control-waiting" role="menuitem" aria-disabled="true" data-testid="control-waiting">
                  {t("missions.control.waitingRuns", { count: waitingRuns })}
                </div>
                {firstWaitingRunId !== null ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      props.onOpenRunId(firstWaitingRunId);
                    }}
                    data-testid="control-open-first-run"
                  >
                    {t("missions.control.openFirstRun")}
                  </button>
                ) : null}
              </>
            ) : null}
            {mission.state !== "stopping" ? (
              <>
                {mission.state === "running" ? (
                  <button type="button" role="menuitem" disabled={blocked} onClick={() => void control("pause")} data-testid="mission-pause">
                    {t("missions.control.pause")}
                  </button>
                ) : null}
                {controlAllowed(mission, "resume") ? (
                  <button type="button" role="menuitem" disabled={blocked} onClick={() => void control("resume")} data-testid="mission-resume">
                    {t("missions.control.resume")}
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  disabled={blocked}
                  onClick={() => askToStop("mission-control")}
                  data-testid="mission-cancel"
                >
                  {t("missions.control.cancel")}
                </button>
              </>
            ) : null}
            {draft && !mission.archived_at && !mission.base_snapshot && !mission.follow_up_of &&
              mission.plan_revision === 0 && !runs.length && (
              <button type="button" role="menuitem" disabled={blocked || confirm !== null}
                data-testid="mission-change-repo" onClick={() => {
                  setMenuOpen(false);
                  setTeamOpen(false);
                  setLimitsOpen(false);
                  setError(null);
                  setRepositoryOpen(true);
                }}>
                {t("missions.draft.changeRepo")}
              </button>
            )}
            {mission.state !== "stopping" ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setTeamOpen(false);
                  setLimitsOpen(true);
                }}
                data-testid="mission-limits"
              >
                {t("missions.control.limits")}
              </button>
            ) : null}
            {mission.state !== "stopping" ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setLimitsOpen(false);
                  setTeamOpen(true);
                }}
                data-testid="mission-team"
              >
                {t("missions.control.team")}
              </button>
            ) : null}
          </div>
        ) : null}
        {confirm === "cancel" ? (
          // 보관·초안 삭제 확인창처럼 제목을 이름으로 — 없으면 낭독기가 이름 없는 "경고 대화상자"만 읽었다.
          <div ref={cancelPanel} className="mission-inline-confirm" role="alertdialog" aria-labelledby={`cancel-title-${mission.id}`}
            aria-describedby={`cancel-body-${mission.id}`} onKeyDown={panelKeys} data-testid="mission-cancel-confirm">
            <h4 id={`cancel-title-${mission.id}`}>{t("missions.control.cancelTitle")}</h4>
            <p id={`cancel-body-${mission.id}`} style={{ overflowWrap: "anywhere" }}>
              <strong>{mission.title || t("missions.tabTitle")}</strong> · <bdi>{mission.repository_path}</bdi>
              {" · ID · "}<bdi>{mission.id}</bdi>
              <br />
              {t("missions.control.cancelBody", { runs: liveRuns })}
            </p>
            <button type="button" className="danger" disabled={startRequested || props.disconnected} aria-disabled={blocked}
              onClick={() => { if (!blocked) void control("cancel"); }} data-testid="mission-cancel-ok">
              {t("missions.common.ok")}
            </button>
            {/* 되돌리기 어려운 동작이라 열리면 안전한 쪽(취소)에 초점을 둔다 — 아래 두 확인창도 같다. */}
            <button type="button" autoFocus onClick={() => dismissConfirm("mission-control")}>
              {t("missions.common.cancel")}
            </button>
          </div>
        ) : null}
        {confirm === "archive" ? (
          <div className="mission-inline-confirm" role="alertdialog" aria-labelledby={`archive-title-${mission.id}`}
            aria-describedby={`archive-body-${mission.id}`} onKeyDown={panelKeys} data-testid="mission-archive-confirm">
            <h4 id={`archive-title-${mission.id}`}>{t("missions.control.archiveTitle")}</h4>
            <p id={`archive-body-${mission.id}`}>{t("missions.control.archiveBody")}</p>
            <button type="button" className="primary" disabled={blocked} onClick={() => {
              // 이미 보낸 보관 요청은 취소할 수 없다. 확인창을 닫고 호출 버튼에 초점을 유지한다.
              dismissConfirm("mission-archive");
              void control("archive");
            }} data-testid="mission-archive-ok">
              {t("missions.control.archive")}
            </button>
            <button type="button" autoFocus onClick={() => dismissConfirm("mission-archive")}>
              {t("missions.common.cancel")}
            </button>
          </div>
        ) : null}
        {confirm === "unpin" ? (
          <div className="mission-inline-confirm" role="alertdialog" aria-labelledby={`unpin-title-${mission.id}`}
            aria-describedby={`unpin-body-${mission.id}`} onKeyDown={panelKeys} data-testid="mission-unpin-confirm">
            <h4 id={`unpin-title-${mission.id}`}>{t("missions.control.unpinTitle")}</h4>
            <p id={`unpin-body-${mission.id}`}>{t("missions.control.unpinBody")}</p>
            <button type="button" className="danger" disabled={blocked} onClick={() => {
              dismissConfirm("mission-pin");
              void control("unpin");
            }} data-testid="mission-unpin-ok">
              {t("missions.control.unpin")}
            </button>
            <button type="button" autoFocus onClick={() => dismissConfirm("mission-pin")}>
              {t("missions.common.cancel")}
            </button>
          </div>
        ) : null}
        {editingRepository && <DraftRepositoryEditor key={mission.id} mission={mission}
          disconnected={props.disconnected} close={() => {
            setRepositoryOpen(false);
            requestAnimationFrame(() => controlButton.current?.focus());
          }} />}
        {limitsOpen ? (
          <div
            className="mission-inline-confirm mission-limits-popover"
            role="dialog"
            aria-label={t("missions.control.limitsTitle")}
            data-testid="mission-limits-editor"
            ref={enterLimits} tabIndex={-1}
            onKeyDown={panelKeys}
          >
            <PolicyLimitsEditor mission={mission} onClose={closeEditor} />
          </div>
        ) : null}
        {teamOpen ? (
          <div
            className="mission-inline-confirm mission-limits-popover mission-team-popover"
            role="dialog"
            aria-label={t("missions.team.title")}
            aria-describedby={`team-applies-${mission.id}`}
            data-testid="mission-team-popover"
            onKeyDown={panelKeys}
          >
            <MissionTeamEditor mission={mission} onClose={closeEditor} onOpenTask={taskId => {
              closeEditor();
              props.onOpenTask(taskId);
            }} onOpenSettings={bindingId => {
              closeEditor();
              useWorkbenchStore.getState().openSettings("missions", bindingId);
            }} />
          </div>
        ) : null}
        {draft ? (
          <>
            <button
              type="button"
              className="primary"
              disabled={blocked || savingDraftTeam}
              onClick={() => {
                controlButton.current?.focus();
                void control("start");
              }}
              data-testid="mission-start"
            >
              {busy && lastAction.current === "start" ? t("missions.draft.starting") : t("missions.draft.start")}
            </button>
            <button
              type="button"
              disabled={blocked}
              onClick={() => {
                setError(null);
                setConfirm("delete-draft");
              }}
              data-testid="mission-draft-delete"
            >
              {t("missions.draft.delete")}
            </button>
          </>
        ) : null}
        {draft && confirm === "delete-draft" ? (
          <div className="mission-inline-confirm" role="alertdialog" aria-labelledby={`draft-delete-title-${mission.id}`}
            aria-describedby={`draft-delete-body-${mission.id}`} onKeyDown={panelKeys} data-testid="mission-draft-delete-confirm">
            <h4 id={`draft-delete-title-${mission.id}`}>{t("missions.draft.deleteTitle")}</h4>
            <p id={`draft-delete-body-${mission.id}`}>{t("missions.draft.deleteBody")}</p>
            <button type="button" className="danger" disabled={blocked} onClick={() => void deleteDraft()} data-testid="mission-draft-delete-ok">
              {t("missions.draft.delete")}
            </button>
            <button type="button" autoFocus onClick={() => dismissConfirm("mission-draft-delete")}>
              {t("missions.common.cancel")}
            </button>
          </div>
        ) : null}
        {terminal ? (
          <button
            type="button"
            disabled={startRequested || props.disconnected}
            aria-disabled={blocked}
            aria-busy={busy}
            title={t("missions.control.pinHint")}
            onClickCapture={ignoreSecondClick}
            onClick={() => {
              if (blocked) return;
              if (!mission.content_pinned_at) {
                void control("pin");
                return;
              }
              setError(null);
              setConfirm("unpin");
            }}
            data-testid="mission-pin"
          >
            {t(mission.content_pinned_at ? "missions.control.unpin" : "missions.control.pin")}
          </button>
        ) : null}
        {terminal && mission.archived_at === null ? (
          <button
            type="button"
            disabled={startRequested || props.disconnected}
            aria-disabled={blocked}
            aria-busy={busy}
            onClick={() => {
              if (blocked) return;
              setError(null);
              setConfirm("archive");
            }}
            data-testid="mission-archive"
          >
            {t("missions.control.archive")}
          </button>
        ) : null}
        {error ? (
          <div className="mission-control-error" data-testid="mission-control-error">
            <MissionErrorNotice error={error} onRetry={retryLast}
              retryDisabled={blocked || (lastAction.current === "start" && savingDraftTeam)} onAction={props.onErrorAction}
              heading={lastAction.current === "start" ? t("missions.create.startFailedLead")
                : lastAction.current === "archive" ? t("missions.control.archiveFailed")
                : lastAction.current === "pin" ? t("missions.control.pinFailed")
                : lastAction.current === "unpin" ? t("missions.control.unpinFailed")
                : lastAction.current === "cancel" ? `${t("missions.control.cancelFailed")} · ID · ${mission.id}`
                : lastAction.current === "pause" || lastAction.current === "resume"
                  ? t("missions.detail.controlFailed", {
                      task: mission.title || t("missions.tabTitle"), action: t(`missions.control.${lastAction.current}`),
                    })
                  : undefined} />
            {lastAction.current === "start" && error.reasonCode !== null && RECREATE_REASONS.has(error.reasonCode) ? (
              <button
                type="button"
                disabled={blocked}
                onClick={event => {
                  const button = event.currentTarget;
                  const connected = missionReadGuard(getMissionClient());
                  const source = error.reasonCode === "repository_changed" ? "choose-repository" : "same-goal";
                  void openNewMissionFrom(mission, source, () => {
                    const current = useMissionStore.getState().missions[mission.id];
                    return button.isConnected && connected() && current?.state === "draft"
                      && current.revision === mission.revision && !controlPending.current;
                  });
                }}
                data-testid="mission-start-recreate"
              >
                {t(error.reasonCode === "repository_changed" ? "missions.detail.chooseRepository" : "missions.outcome.sameGoal")}
              </button>
            ) : null}
            <button type="button" className="link" onClick={() => setError(null)}>
              {t("missions.common.close")}
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}

type DecisionNotice = { missionId: string } & ({ kind: "saved"; decisionId: string } | { kind: "closed" });

// The next request can already be open when the previous reply's receipt arrives.
function useSavedReply(notice: DecisionNotice | null) {
  return useMissionStore(useShallow(state => {
    if (notice?.kind !== "saved") return null;
    const decision = state.decisions[notice.decisionId];
    if (decision?.mission_id !== notice.missionId || decision.state !== "answered" || !agentRequest(decision)) return null;
    const task = state.tasks[decision.affected_task_ids[0]];
    if (task?.mission_id !== notice.missionId) return null;
    const message = decision.answer_message_id && state.messages[decision.answer_message_id];
    const saved = { number: task.ordinal + 1, label: savedReplyLabel(decision) };
    if (!message || !isTaskReply(message, decision) ||
        (message.delivery === "delivered" && !replyRecipientRun(state, message, decision))) {
      return { ...saved, delivery: "saved", status: null };
    }
    const status = message.delivery !== "queued" ? deliveryLabelKey(message.delivery)
      : decision.kind === "product" && !message.run_id ? "missions.talk.answerQueued" : "missions.office.deliveryPending";
    return { ...saved, delivery: message.delivery, status };
  }));
}

/**
 * 결정 배너(05 §1·§8): 현재 질문의 종류별 짧은 제목 + 열기/접기.
 * 낭독 영역(aria-live polite)은 결정이 없을 때도 자리를 지켜, 답변 저장·새 결정이
 * 같은 영역에서 한 번씩 읽히게 한다.
 */
function DecisionBanner(props: {
  decision: Decision | null;
  requests: readonly Decision[];
  trigger: RefObject<HTMLButtonElement>;
  focusWorkspace: () => void;
  expanded: boolean;
  notice: DecisionNotice | null;
  disconnected: boolean;
  onChoose: (request: Decision) => void;
}): JSX.Element {
  const { t } = useI18n();
  const decision = props.decision;
  const drafts = useReplyDrafts(decision?.mission_id);
  const listId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const [listFor, setListFor] = useState<string | null>(null);
  const canList = !!decision && props.requests.length > 1 && !props.disconnected;
  const showing = canList && listFor === decision.id;
  const other = useMemo(() => {
    if (!canList) return [];
    const items = props.requests.filter(item => item.id !== decision.id);
    return showing ? items.sort(requestOrder) : items;
  }, [props.requests, decision, canList, showing]);
  const hasDraft = (request: Decision) => request.kind === "product" && drafts.has(request.id);
  const choose = (request: Decision) => {
    setListFor(null);
    props.onChoose(request);
  };
  useLayoutEffect(() => {
    if (!showing && listFor) setListFor(null);
    // Requests may disappear from another window. Never focus a substituted row.
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    const trigger = toggle.current ?? props.trigger.current;
    if (trigger && !trigger.disabled) trigger.focus();
    else props.focusWorkspace();
  });
  const collapse = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    setListFor(null);
    toggle.current?.focus();
  };
  const task = useMissionStore(s => decision && agentRequest(decision) ? s.tasks[decision.affected_task_ids[0]] : undefined);
  // 파일 변경 승인인지 알려면 승인 질문 본문이 필요하다 — 다른 종류는 읽지 않는다.
  const question = useArtifactText(decision?.kind === "approval" ? decision.question_ref : null);
  const fileChange = decision?.kind === "approval" ? fileChangeRequest(approvalText(question.text)) : null;
  const bannerText = decision
    ? t("missions.banner.decision", { count: props.requests.length, question: decisionBannerTitle(t, decision, fileChange !== null) })
    : "";
  const receipt = useSavedReply(props.notice);
  const kind = props.notice?.kind;
  const notice = receipt ? [`#${receipt.number}`, t(receipt.label), receipt.status && t(receipt.status)].filter(Boolean).join(" · ")
    : kind === "saved" ? t("missions.banner.saved") : kind === "closed" ? t("missions.banner.closed") : "";
  const target = task && `#${task.ordinal + 1} ${task.title}`;
  const action = t(props.expanded ? "missions.banner.close" : decision && hasDraft(decision)
    ? "missions.decision.resumeDraft" : "missions.banner.open");
  const current = [bannerText, target].filter(Boolean).join(" · ");
  const text = [notice, current].filter(Boolean).join(" · ");
  const className = decision || kind === "closed" ? "mission-decision-banner"
    : kind === "saved" ? "mission-decision-banner saved" : "mission-decision-live-idle";
  return <>
    <div className={className} data-reply-delivery={receipt?.delivery}
      data-testid={decision ? "decision-banner" : kind ? `decision-${kind}` : "decision-live-idle"}>
      <span aria-live="polite" title={text || undefined} data-testid={decision ? "decision-banner-text" : "decision-live-text"}>
        {receipt ? <><span className="mission-saved-reply">{notice}</span>{current}</> : text}
      </span>
      {decision ? (
        <button
          type="button"
          ref={props.trigger}
          onClick={() => choose(decision)}
          aria-expanded={props.expanded}
          aria-label={target ? action + " · " + target : undefined}
          disabled={props.disconnected}
          title={props.disconnected ? t("missions.banner.offline") : undefined}
          data-testid="decision-banner-open"
        >
          {action}
        </button>
      ) : null}
      {canList && <button type="button" className="mission-request-toggle" ref={toggle}
        aria-expanded={showing} aria-controls={showing ? listId : undefined}
        onFocus={event => { focused.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focused.current = null; }}
        onKeyDown={showing ? collapse : undefined}
        onClick={() => setListFor(showing ? null : decision.id)}>
        {moreRequestsLabel(t, other, drafts)} <span aria-hidden="true">{showing ? "▴" : "▾"}</span>
      </button>}
    </div>
    {showing && <div id={listId} className="mission-request-list" role="group" aria-label={t("missions.banner.decisionAria")}
      onKeyDown={collapse} onFocusCapture={event => { focused.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}>
      {other.map(item => <RequestLink key={item.id} request={item} draft={hasDraft(item)}
        localTitle={decisionBannerTitle(t, item, false)} navigate={choose} />)}
    </div>}
  </>;
}
