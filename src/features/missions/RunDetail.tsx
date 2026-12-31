/**
 * RunDetail(05-ui §6): 선택한 task/실행의 상세.
 *
 * - header: 작업명/역할/모델/시도/실행 상태 + 상태 안내(한 줄 + 행동 + 자세히)
 *   + task 제어(할 일 취소/담당 실행 중단, 다시 시도, 모델 변경). 비활성 버튼은
 *   아래 한 줄로 이유를 보여 준다.
 * - 탭 활동/실행/변경/검증(tablist·arrow 탐색). `실행` 탭은 검증된 native
 *   terminal attach가 있을 때만 보인다 — 가짜 terminal 금지(05 §6).
 * - 활동: mission.activity 꼬리를 읽어 새 출력을 따라간다(위로 스크롤하면 멈춤).
 * - 변경/검증: 작업 전체 결과(candidate)를 보여 주므로 탭 이름에 "전체"를 붙이고,
 *   이 할 일에 해당하는 항목을 먼저 보여 준다.
 * - `이 담당에게 추가 지시`: task명·모델이 고정된 별도 입력창(별도 draft).
 * - mutation은 mutateWithResync, 오류는 MissionErrorNotice. 낭독 영역 없음.
 */

import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { createPortal } from "react-dom";
import { cyclePanelTab } from "../../app/dialogFocus";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { MissionActivityResult } from "../../generated/MissionActivityResult";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { Verification } from "../../generated/Verification";
import { useI18n } from "./resultI18n";
import { activityFilters, activityTailStart, activityWindow, activityWithContext, type ActivityFilter } from "./activityDisplay";
import { ActivityReader } from "./ActivityReader";
import { RunResult } from "./RunResult";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { CLI_KIND_LABELS } from "../profiles/types";
import { bindingBlocked, bindingSupportsTask, capabilityBlocked, isExperimentalBinding } from "./bindingSupport";
import { discardArtifactText, readArtifactText } from "./bodyCache";
import { CapabilityNotice } from "./CapabilityNotice";
import { StatusNotice } from "./StatusNotice";
import { usePendingTaskControl } from "./usePendingTaskControl";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { RpcClientError } from "../daemon/client";
import { MissionErrorNotice, missionError, retryPathConflict, retryPathError, StaleActionError, withSupportedActions, type MissionUiError } from "./errors";
import { canAssignBeforeDispatch, taskRunsInPhase, waitingForQuota } from "./executionKind";
import { openNewMissionFrom } from "./followUp";
import {
  attemptInternalLabel,
  blockedReasonLabel,
  inputIntegrityNoteKey,
  instructionDeliveryKey,
  modelText,
  nextModelText,
  roleLabel,
  runModelText,
  runtimeNames,
  runStateLabel,
  taskStatusDisplay,
  verificationStatusLabelKey,
} from "./labels";
import { manifestChangeLabelKey, parseCandidateManifest, type ManifestEntry } from "./manifest";
import { ManifestFileList } from "./ManifestFileList";
import { MessageComposer } from "./MessageComposer";
import { DisabledConnection } from "./DisabledConnection";
import { TaskInstructionStatus } from "./TaskInstructionStatus";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { missionReadGuard, syncRetryDelayMs, useMissionConnectionStore } from "./missionConnection";
import { useHostWait } from "./hostWait";
import { isFinishedMissionState } from "./missionStatus";
import { ModelReassignPicker, type ReassignAction } from "./ModelReassignPicker";
import { mutateWithResync } from "./mutation";
import { hasPendingAssignment, replyBindingId, teamAssignment, teamBindingId, officeExecution, type OfficeBinding } from "./officeAssignment";
import { MoreRequests, RequestPreview } from "./ChatRequests";
import { useReplyDrafts } from "./decisionAnswers";
import { RunConversation } from "./RunConversation";
import { RunLiveness } from "./RunLiveness";
import { useResultSaveStates, useResultSaveStatus } from "./lastOutput";
import { BindingWait } from "./bindingWait";
import { matchesReviewedBinding, matchesReviewedSession, notifyBindingEdited, retryAuthStatus, reviewedCodexSubscription, reviewedInstallationFailed, reviewedTaskUnsupported, subscribeBindingEdits, useBindingCatalog } from "./usePendingBinding";
import { authRecoveryText, withSignIn } from "./authRecovery";
import { automaticWaitKey, waitsForDependency, type EditWait } from "./orchestrationLanes";
import { PlanRepairNotice } from "./PlanRepairNotice";
import { RateLimitNotice, RetryNotice } from "./RateLimitNotice";
import { RecoveryNotice } from "./RecoveryNotice";
import { RetryModel, retryBindingUnavailable } from "./RetryModel";
import { RequiredRepairNotice, requiredRepairOwner } from "./RequiredRepairNotice";
import { repairDisplay, useRepairLinks } from "./useRepairLinks";
import { useTaskEditWait } from "./useEditWaits";
import { EditOwnerContact, EditWaitLinks, WaitingDecision } from "./TaskPrerequisites";
import type { DeliveryTarget, OpenTaskInstructions } from "./TaskDeliveryLink";
import { RunAttestedNotice, RunExitAttestation } from "./RunExitAttestation";
import { runUserAttested } from "./runReconciliation";
import {
  firstBlockingDecision,
  runHoldsTask,
  selectCandidateVerifications,
  runInputs,
  selectOpenDecisions,
  selectPriorAuthFailure,
  selectPreviousInternalFailure,
  planningSetupFailureKey,
  displayRun,
  selectPrimaryRun,
  runReportLabelKey,
  selectTaskActionGuard,
  selectTaskRuns,
  taskActionGuardHolds,
  type TaskActionGuard,
} from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";
import { useMissionUiStore, type DetailTab } from "./uiStore";
import { foldMissionSearch, formatElapsedTime, isDeterministicIntegration, newRequestId, useArtifactText } from "./viewUtils";
import { checkCodexSession, sessionDiagnosis, sessionFailure, sessionResult, usesCodexLogin, withSessionEffort } from "./codexSession";
import "./decisions.css";
import "./activityReader.css";
import "./cliUseI18n";
import { SwitchTarget, switchTargets } from "./SwitchTarget";
import { dropTaskSwitch, restartWhenStopped, useTaskSwitches } from "./taskSwitch";

const TERMINAL_TASK_STATES = new Set(["succeeded", "failed", "cancelled", "superseded"]);

export interface RunDetailProps {
  boardRecord?: boolean;
  officeRecovery?: { kind: "retry" | "exit"; showDetail: () => void; openDecision?: () => void };
  officeQuickHost?: HTMLElement | null;
  office?: boolean;
  officeTitle?: string;
  officeAssignment?: OfficeBinding;
  teamModels?: ReadonlyMap<string, OfficeBinding> | null;
  officeConversation?: ReactNode;
  officeHistory?: ReactNode;
  closeOfficeModelChoice?: () => void;
  mission: Mission;
  task: Task;
  revealComposer?: boolean;
  deliveryTarget?: DeliveryTarget;
  onInstructionVisibility?: (taskId: string | null) => void;
  onOpenQuestion?: (id: string) => void;
  onOpenPreviousAttempt?: (runId: string) => void;
  onSelectRelatedTask?: (task: Task, waitingId?: string) => void;
  onOpenInstructions?: OpenTaskInstructions;
  detailTab: DetailTab;
  onDetailTabChange: (tab: DetailTab) => void;
  /** 비활성 사유의 "Lead 대화에서 대체 계획 요청" 링크 대상(없으면 링크 없이 문구만). */
  onOpenLead?: () => void;
}

const ALL_TABS: readonly DetailTab[] = ["activity", "exec", "changes", "verification"];

/** 검증된 native terminal attach가 있는 실행인가(없으면 `실행` 탭을 숨긴다). */
function hasNativeAttach(run: Run | null): boolean {
  return run?.binding_snapshot?.capabilities?.native_terminal_attach?.supported === true;
}

function WaitingDetails({ mission, task, editWait, onSelectRelatedTask, onOpenInstructions, onOpenQuestion, disconnected }: {
  mission: Mission; task: Task; editWait?: EditWait; disconnected: boolean;
  onOpenInstructions?: OpenTaskInstructions;
  onOpenQuestion?: RunDetailProps["onOpenQuestion"];
  onSelectRelatedTask?: RunDetailProps["onSelectRelatedTask"];
}) {
  const { t } = useI18n();
  const parents = useMissionStore(useShallow(s => task.depends_on.map(id => s.tasks[id])));
  const parentRuns = useMissionStore(useShallow(s => parents.map(parent =>
    parent?.state === "running" && parent.mission_id === mission.id && parent.active_run_id
      ? s.runs[parent.active_run_id] : undefined)));
  const parentSaving = useResultSaveStates(parentRuns);
  const decisions = useMissionStore(useShallow(s => !task.active_run_id && !disconnected && mission.state === "running"
    ? selectOpenDecisions(s, mission.id) : []));
  const gate = useMissionStore(s => firstBlockingDecision(mission.id, decisions, id => s.tasks[id]));
  const canQueue = !disconnected && !editWait && !gate && mission.state === "running" && !task.dispatch_after_unix_ms &&
    parents.every(parent => parent?.mission_id === mission.id && parent.state === "succeeded");
  const ready = canQueue && task.state === "ready" && mission.open_decision_count <= decisions.length && !task.blocked_code;
  const { reason: hostWait, queue: rank } = useHostWait(canQueue, mission.id, task.id);
  if (!rank && task.state !== "ready" && task.state !== "planned" && !waitsForDependency(task)) return null;
  return <div className="muted" data-testid="detail-waiting">
    {t("missions.board.planOrder", { position: task.ordinal + 1 })}
    {gate && <WaitingDecision source="detail" missionId={mission.id} decisions={decisions}
      owners={onOpenInstructions ? editWait?.map(entry => entry.owner) : undefined} open={onOpenQuestion} />}
    {editWait && <EditWaitLinks wait={editWait} source="detail" locate={onSelectRelatedTask && (id => {
      const owner = editWait.find(entry => entry.owner.id === id)?.owner;
      if (owner) onSelectRelatedTask(owner, task.id);
    })} contact={owner => onOpenInstructions && <EditOwnerContact owner={owner} waitingId={task.id}
      decisions={decisions} instruct={onOpenInstructions} openDecision={onOpenQuestion} />} />}
    {rank && <div role="status" data-testid="detail-queue-position">
      {t("missions.detail.queuePosition", rank)}
    </div>}
    {parents.map((parent, i) => {
      if (!parent || parent.mission_id !== mission.id) return <div key={task.depends_on[i]}>{t("missions.board.missing")}</div>;
      if (parent.state === "succeeded") return null;
      return <div key={parent.id}>
        {t("missions.board.requires")} · {parent.title} · {t(parentSaving[i] ?? taskStatusDisplay(parent, null).labelKey)}
      </div>;
    })}
    {mission.state === "paused" && <div>{t("missions.team.pausedReady")}</div>}
    {ready && <div>{hostWait ? t("missions.detail.hostWait", { reason: hostWait }) : t("missions.team.readyReason")}</div>}
    {!disconnected && !editWait && !gate && <BindingWait mission={mission} task={task} />}
  </div>;
}

function hasUnknownDiagnostic(run: Run | null): boolean {
  return run?.state === "unknown" && run.failure_code === "OUTCOME_UNKNOWN" && !!run.result_ref;
}

function RecordSummary({ boardRecord, task, state, children }: {
  boardRecord?: boolean; task: Task; state?: string; children: ReactNode;
}) {
  const prefix = "record-" + useId().replace(/[^a-zA-Z0-9_-]/g, "") + "-";
  if (!boardRecord) return <>{children}</>;
  return <div className="board-record-summary" data-state={state}>
    <div className="board-record-seat" data-role={task.role}>
      <DeskSymbols prefix={prefix} />
      <DeskFigure prefix={prefix} role={task.role ?? undefined} />
      <b>#{task.ordinal + 1}</b>
    </div>
    <div className="board-record-info">{children}</div>
  </div>;
}

// Historical links must never operate on the current worker or substitute its log.
export function AttemptRecord({ task, runId, title, children, focusOnOpen = true, boardRecord }: {
  task: Task; runId: string; title?: string; children?: ReactNode; focusOnOpen?: boolean; boardRecord?: boolean;
}) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const run = useMissionStore(s => {
    const item = s.runs[runId];
    return item?.mission_id === task.mission_id && item.task_id === task.id ? item : null;
  });
  const report = useMissionStore(s => run && runReportLabelKey(s.decisions, task, run));
  const saving = useResultSaveStatus(run);
  const failureResult = run && (run.state === "failed" || hasUnknownDiagnostic(run)) ? run.result_ref : null;
  // 과거 시도의 원인은 현재 할 일의 차단 사유나 재시도 안내와 분리한다.
  const failureCode = run?.state === "failed" ? run.failure_code : null;
  const diagnostic = useArtifactText(sessionResult(run));
  const sessionIssue = sessionFailure(t, diagnostic.text, run?.binding_snapshot?.effort);
  const reason = sessionIssue ?? (run && failureCode === "INTERNAL" ? attemptInternalLabel(t, run)
    : failureCode ? blockedReasonLabel(t, failureCode) : null);
  useLayoutEffect(() => { if (focusOnOpen) heading.current?.focus(); }, [runId, focusOnOpen]);
  return <section className="mission-detail" data-testid="attempt-record">
    <div className="mission-detail-header">
      <RecordSummary boardRecord={boardRecord} task={task} state={run?.state}>
        <h3 className="mission-detail-title" ref={heading} tabIndex={-1}>
          {title ?? task.title}{run && " · " + t("missions.team.attempt", { n: run.attempt })}
        </h3>
        {run && <div className="muted">{[runModelText(run), report ? t(report) : saving ? t(saving) : runStateLabel(t, run.state),
          formatElapsedTime(run.active_time_ms)].filter(Boolean).join(" · ")}</div>}
      </RecordSummary>
      {children}
    </div>
    <div className="mission-detail-body">
      {failureCode && <p data-testid="attempt-failure">
        {reason && reason !== blockedReasonLabel(t, null) && <>{reason} · </>}
        {t("missions.detail.attemptFailureCode", { code: failureCode })}
      </p>}
      {run && failureResult && <RunResult key={`result-${run.id}`} task={task} artifact={failureResult} />}
      {run ? <ActivityTab key={run.id} active boardRecord={boardRecord} missionId={task.mission_id} runId={run.id} hasFailureResult={!!failureResult}
        sessionRejected={!!sessionIssue}
        focusActivity={() => heading.current?.focus({ preventScroll: true })} />
        : <p role="status">{t("missions.team.attemptMissing")}</p>}
    </div>
  </section>;
}

export function RunDetail(props: RunDetailProps): JSX.Element {
  const { t, language } = useI18n();
  const idPrefix = props.office ? "office-" : "";
  const task = props.task;
  const mission = props.mission;
  const latestRun = useMissionStore((s) => selectPrimaryRun(s, task));
  const repairs = useRepairLinks(mission.id);
  const owner = repairs.waitingForPlan.get(task.id);
  const sources = repairs.sources.get(task.id);
  const applying = repairs.applying.has(task.id);
  const inlineInstruction = !props.office && !props.officeConversation && !isDeterministicIntegration(task)
    && task.state === "running" && messageTargetAcceptsInput(mission, task);
  // 실행 중이면 지시 입력창을 처음부터 보인다. 답을 기다리는 실행은 질문에 먼저 답하게 접어 둔다.
  // 직접 접거나 입력창을 쓰기 시작하면 그 선택을 따른다.
  const [instructChoice, setInstructOpen] = useState<boolean | null>(null);
  const instructOpen = (instructChoice ?? (inlineInstruction && latestRun?.state !== "awaiting_input")) || !!props.revealComposer;
  const instructionVisible = instructOpen && !props.officeConversation && !isDeterministicIntegration(task);
  const onInstructionVisibility = props.onInstructionVisibility;
  useLayoutEffect(() => {
    if (!instructionVisible || !onInstructionVisibility) return;
    onInstructionVisibility(task.id);
    return () => onInstructionVisibility(null);
  }, [instructionVisible, onInstructionVisibility, task.id]);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = openedFrom.current;
    openedFrom.current = null;
    if (!instructOpen || !button?.isConnected) return;
    const group = button.closest(".mission-detail-header")?.querySelector<HTMLElement>(".mission-task-composer");
    (group?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)") ?? group)?.focus();
  }, [instructOpen, instructChoice]);
  const teamId = teamBindingId(task, mission.role_bindings);
  const shared = props.officeAssignment ?? (teamId ? props.teamModels?.get(teamId) : undefined);
  // Reuse the retry catalog for login help so the guidance and button cannot disagree.
  const controls = useTaskControls(mission, task, latestRun);
  const authRetryId = task.state === "failed" && latestRun?.failure_code === "AUTH_REQUIRED" &&
    !controls.retry.disabled && task.kind !== "verify" && !task.integration ? task.binding_id : null;
  // 같은 연결 ID로도 모델이나 강도가 바뀐다. 별도 에이전트 탭에서도 질문 당시와 다음 배정을 대조한다.
  const replyId = replyBindingId(task, latestRun);
  const pendingId = replyId ?? (hasPendingAssignment(task, latestRun, shared) ? teamId ?? null : null);
  const needsNext = instructOpen && !task.active_run_id && !props.officeConversation && messageTargetAcceptsInput(mission, task);
  const catalogOwnsLookup = props.teamModels !== undefined || (props.office && (!!pendingId || !!props.officeAssignment));
  const lookupId = authRetryId && shared?.id !== authRetryId ? authRetryId
    : catalogOwnsLookup ? null : needsNext ? teamId : pendingId;
  const localCatalog = useBindingCatalog(lookupId ? [lookupId] : [], 0, [task]);
  const pending = lookupId ? localCatalog.models?.get(lookupId) : shared;
  const missingAssignment = !authRetryId && lookupId && !pending && (localCatalog.failed || !!localCatalog.models);
  const waitingForModel = hasPendingAssignment(task, latestRun, pending);
  const assignment = props.office || waitingForModel
    ? teamAssignment(task, latestRun, waitingForModel ? pending : shared) : null;
  // 대기 상태가 실행 기록보다 먼저 도착해도 이전 시도의 출력과 모델을 섞지 않는다.
  const waitKey = automaticWaitKey(task);
  const lastAttempt = latestRun?.attempt === task.attempt_count ? displayRun(task, latestRun) : null;
  const primaryRun = displayRun(task, assignment ? assignment.run : latestRun);
  // The question belongs to the last attempt even if the next one has a different model.
  const returnedQuestion = task.state === "awaiting_input" && !task.active_run_id && latestRun?.state === "succeeded"
    && latestRun.attempt === task.attempt_count;
  const questionRun = returnedQuestion ? latestRun : primaryRun;
  const questions = useMissionStore(useShallow(s => questionRun
    ? runInputs(task, questionRun, selectOpenDecisions(s, task.mission_id)) : []));
  const question = questions[0];
  const replyDrafts = useReplyDrafts(question?.mission_id);
  const showQuestion = useMissionUiStore(s => !props.office && !!question && !!props.onOpenQuestion && s.showFleetOutput);
  const priorAuth = useMissionStore(s => {
    if (!showQuestion || !returnedQuestion || !questionRun || !pending) return;
    const prior = selectPriorAuthFailure(s, task, questionRun)?.binding_snapshot;
    return prior && prior.runtime !== pending.runtime ? runtimeNames[prior.runtime] : undefined;
  });
  // 준비된 실행도 복구 후 자원 배정을 다시 기다릴 수 있다. 순위는 데몬 응답만 사용한다.
  const mayWait = task.state === "planned" || task.state === "ready" || primaryRun?.state === "prepared" ||
    (task.state === "blocked" && (!task.blocked_code || ["awaiting_dependency", "dependency_failed", "resume_pending"].includes(task.blocked_code)));
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const editWait = useTaskEditWait(mission, task, mayWait && !disconnected && !owner && !sources);
  const failedRun = task.state === "failed" && primaryRun?.state === "failed" ? primaryRun : null;
  const planSetupFailure = planningSetupFailureKey(task, failedRun);
  const failureCode = failedRun?.failure_code;
  const diagnostic = useArtifactText(sessionResult(failedRun));
  const codexReason = sessionFailure(t, diagnostic.text, failedRun?.binding_snapshot?.effort);
  const authStatus = failureCode === "AUTH_REQUIRED"
    ? retryAuthStatus(failedRun?.binding_snapshot ?? null, task.binding_id, pending) : null;
  const previousFailure = useMissionStore(s => selectPreviousInternalFailure(s, task, failedRun));
  // 저장된 실행에는 한도 종류가 없다. 현재 정책과 비교한 시간만 표시하고 재시도는 막지 않는다.
  const reachedRunTime = failureCode === "BUDGET_EXCEEDED" && failedRun?.binding_snapshot &&
    BigInt(failedRun.active_time_ms) >= BigInt(mission.policy.run_time_limit_ms);
  // TaskActions와 CapabilityNotice가 별도 복구 안내를 제공하는 경우에는 중복 표시하지 않는다.
  const hasFailureNotice =
    (failureCode === "PROVIDER_UNAVAILABLE" && failedRun?.binding_snapshot && failedRun.binding_snapshot.runtime !== "fake") ||
    (failureCode === "CAPABILITY_UNSUPPORTED" && failedRun?.retry_evidence?.basis === "request_not_submitted");
  const liveRunState = primaryRun && ["prepared", "starting", "running", "awaiting_input", "stopping"].includes(primaryRun.state)
    ? primaryRun.state
    : null;
  const displayedBinding = assignment ? assignment.binding : primaryRun?.binding_snapshot;
  const history = question && returnedQuestion && !primaryRun ? questionRun : null;
  const waitHistory = waitingForModel && waitKey && (waitingForQuota(task) || lastAttempt?.state === "failed")
    ? lastAttempt : null;
  const activityRun = history ?? waitHistory ?? primaryRun;
  // 대기 중에는 다음 배정과 구분해 현재 시도에서 저장된 실패 원문만 연다.
  const resultRun = waitKey
    ? lastAttempt?.state === "failed" && lastAttempt.id === activityRun?.id ? lastAttempt : null
    : task.state === "blocked" && hasUnknownDiagnostic(primaryRun) ? primaryRun
    : task.state === "succeeded" && primaryRun?.state === "succeeded" ? primaryRun : failedRun;
  const report = useMissionStore(s => !waitHistory && activityRun && runReportLabelKey(s.decisions, task, activityRun));
  const execution = props.office ? officeExecution(mission.state, task, primaryRun) : null;
  const display = owner || applying ? repairDisplay(task) : question
    ? taskStatusDisplay(task, liveRunState, true) : execution ?? taskStatusDisplay(task, liveRunState);
  const saving = useResultSaveStatus(task.state === "running" && !question && primaryRun?.id === task.active_run_id
    ? primaryRun : null);
  const dependencyWait = waitsForDependency(task) || (!!owner && task.state === "blocked");
  const stateClass = saving ? "saving" : display.labelKey === "missions.taskStatus.awaitingInput" || applying ? "awaiting_input"
    : owner ? "planned"
    : execution?.lane === "attention" ? "blocked" : execution?.lane === "waiting" || dependencyWait ? "ready" : task.state;
  const model = assignment ? assignment.model
    : primaryRun?.observed_model ?? primaryRun?.requested_model ?? primaryRun?.binding_snapshot?.model_id ?? null;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const activityPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.revealComposer) setInstructOpen(true);
  }, [props.revealComposer]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const recoveryRunId = props.officeRecovery ? latestRun?.id : undefined;
  useLayoutEffect(() => {
    if (props.office) setPickerOpen(false);
  }, [props.office, recoveryRunId]);
  const [changesAttempt, setChangesAttempt] = useState(0);
  const candidateId = mission.candidate_id;
  const hasCandidate = useMissionStore((s) => (candidateId ? s.candidates[candidateId] !== undefined : false));
  const hasVerifications = useMissionStore((s) =>
    candidateId ? Object.values(s.verifications).some((verification) => verification.candidate_id === candidateId) : false);
  const tabs = ALL_TABS.filter((tab) => tab !== "exec" || hasNativeAttach(primaryRun));
  // 이 할 일에 필요한 기능을 사용자 동의로 연 연결(11 §8 — 선택 기능은 배지를 만들지 않는다).
  const experimental = isExperimentalBinding(primaryRun?.binding_snapshot, task.kind);
  // 사용자 확인으로 정리된 실행은 데몬이 종료를 관측했다는 안내 대신 미확인 안내를 보인다(계약 C).
  const userAttested = runUserAttested(primaryRun);
  const activeTab: DetailTab = tabs.includes(props.detailTab) ? props.detailTab : "activity";
  const hadExecFocus = useRef(false);
  useLayoutEffect(() => {
    // ref는 일반 갱신에도 다시 연결되므로 실행 탭이 실제로 사라진 경우만 복귀한다.
    if (hadExecFocus.current && !tabRefs.current.exec && document.activeElement === document.body) {
      tabRefs.current[activeTab]?.focus();
    }
    hadExecFocus.current = false;
  });

  useEffect(() => {
    setPickerOpen(false);
  }, [task.id]);

  const retryHint = useMissionUiStore(s => s.perMission[mission.id]?.retryBindingHint);
  const reviewingRetry = useMissionStore(state => !props.office && !!retryHint?.openPicker &&
    retryHint.guard.taskId === task.id && controls.reassign.visible && !controls.reassign.disabled &&
    controls.reassign.action === "retry" && taskActionGuardHolds(state, retryHint.guard));

  const officeCanAssign = !props.office || (controls.reassign.visible && !controls.reassign.disabled);
  const officeChoice = !!props.closeOfficeModelChoice && officeCanAssign;
  const choosingRetry = officeChoice || reviewingRetry || pickerOpen;
  const showAuthHelp = (authStatus === "current" || authStatus === "shared") && !userAttested && !choosingRetry;
  useEffect(() => {
    if (officeChoice || !officeCanAssign) setPickerOpen(false);
    if (!officeCanAssign) props.closeOfficeModelChoice?.();
  }, [officeChoice, officeCanAssign, props.closeOfficeModelChoice]);

  const changeModel = controls.reassign.visible && !controls.reassign.disabled ? () => setPickerOpen(true) : undefined;
  const openSettings = () => {
    const workbench = useWorkbenchStore.getState();
    if (task.state === "blocked" && capabilityBlocked(task.blocked_code) && task.binding_id) {
      workbench.openSettings("missions", task.binding_id, { missionId: mission.id, taskId: task.id });
    } else {
      workbench.openSettings("missions", undefined, {
        missionId: mission.id, taskId: task.id,
        ...(reviewingRetry && retryHint && { retryGuard: retryHint.guard }),
      });
    }
  };

  const tabLabel = (tab: DetailTab): string => {
    if (tab === "changes" && hasCandidate) return t("missions.detail.tab.changesAll");
    if (tab === "verification" && hasVerifications) return t("missions.detail.tab.verificationAll");
    return t(`missions.detail.tab.${tab}`);
  };

  const selectAndFocusTab = (tab: DetailTab) => {
    props.onDetailTabChange(tab);
    tabRefs.current[tab]?.focus();
  };

  const onTabKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.indexOf(activeTab);
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = event.key === "Home" ? tabs[0]
      : event.key === "End" ? tabs[tabs.length - 1]
        : tabs[(index + delta + tabs.length) % tabs.length];
    selectAndFocusTab(next);
  };

  const incompleteExit = useMissionStore(state => {
    if (props.officeRecovery?.kind !== "retry" || !failedRun) return false;
    const exec = failedRun.exec_id ? state.execs[failedRun.exec_id] : undefined;
    return !failedRun.ended_at || (!!failedRun.exec_id && (!exec || exec.run_id !== failedRun.id ||
      exec.mission_id !== mission.id || exec.state !== "exited" || !exec.ended_at));
  });
  const instructionButton = <button type="button" className="mission-instruct-toggle"
    aria-expanded={instructOpen} data-testid="instruct-toggle"
    onClick={event => {
      // 저절로 열린 입력창은 처음 누를 때 접지 않고 커서를 옮긴다.
      const open = !instructOpen || instructChoice === null;
      openedFrom.current = open ? event.currentTarget : null;
      setInstructOpen(open);
    }}>
    {t(messageTargetAcceptsInput(mission, task) ? "missions.detail.instruct" : "missions.detail.savedInstructions")}
  </button>;
  const failureAndActions = <>
    {failedRun && failureCode && !hasFailureNotice ? (
      <StatusNotice
        key={failedRun.id}
        testId={failureCode === "AUTH_REQUIRED" ? "run-auth-required" : "run-failure"}
        line={codexReason && !authStatus ? codexReason
          : choosingRetry && authStatus && failedRun.binding_snapshot
          ? t("missions.error.earlierAuth", { runtime: runtimeNames[failedRun.binding_snapshot.runtime] })
          : (authStatus === "changed" || authStatus === "shared") && failedRun.binding_snapshot
          ? t(authStatus === "shared" ? "missions.error.sharedAuthSettings" : "missions.error.previousConnection",
            { runtime: runtimeNames[failedRun.binding_snapshot.runtime] })
          : planSetupFailure
          ? t(planSetupFailure, { missionId: mission.id, path: mission.repository_path, commit: mission.base_oid.slice(0, 12) })
          : previousFailure ? t("missions.detail.repeatedInternal")
          : failureCode === "INTERNAL" ? t("missions.detail.internalFailure")
          : reachedRunTime
          ? t("missions.error.savedRunTime", { elapsed: formatElapsedTime(failedRun.active_time_ms), limit: formatElapsedTime(mission.policy.run_time_limit_ms) })
          : missionError(t, { code: failureCode, message: "" }).message}
        actions={withSignIn(showAuthHelp ? failedRun.binding_snapshot : null, activeTab === "activity" ? previousFailure && props.onOpenPreviousAttempt &&
          <button type="button" onClick={() => props.onOpenPreviousAttempt?.(previousFailure.id)}>
            {t("missions.talk.previousRun")} · {t("missions.team.attempt", { n: previousFailure.attempt })} · {t("missions.detail.tab.activity")}
          </button>
          : (failedRun.result_ref || failureCode === "INTERNAL" || planSetupFailure === "missions.detail.workspaceSetupFailed") &&
          <button type="button" onClick={() => selectAndFocusTab("activity")}>
            {t(failedRun.result_ref ? "missions.detail.failureResultTab" : "missions.detail.tab.activity")}
          </button>)}
        detailsLabel={showAuthHelp ? t("missions.error.action.login") : undefined}
        details={showAuthHelp && <p data-testid="auth-recovery">
          <span data-testid="auth-recovery-line">{failedRun.binding_snapshot
            ? authRecoveryText(failedRun.binding_snapshot, language) : t("missions.error.loginHelp")}</span>
        </p>}
      />
    ) : null}
    {!officeChoice && <CapabilityNotice task={task} run={primaryRun} onChangeModel={changeModel} onOpenSettings={openSettings} />}
    {incompleteExit ? <div role="status" className="office-controls">
      {t("missions.office.retryStatus")}
      <button type="button" onClick={() => void useMissionStore.getState().syncMission(mission.id)}>
        {t("missions.result.refresh")}
      </button>
    </div> : <TaskActions
      key={task.id}
      quickHost={props.officeQuickHost}
      instructionButton={inlineInstruction ? instructionButton : undefined}
      recoveryOnly={props.officeRecovery?.kind === "retry"}
      diagnosticText={diagnostic.text}
      office={props.office}
      mission={mission}
      task={task}
      controls={controls}
      saved={shared}
      catalog={authRetryId && lookupId === authRetryId ? localCatalog : undefined}
      showQuotaNotice
      modelOnly={officeChoice || reviewingRetry}
      reviewingRetry={reviewingRetry}
      pickerOpen={officeChoice || reviewingRetry || (pickerOpen && officeCanAssign)}
      onPickerOpenChange={open => {
        if (!open && reviewingRetry && retryHint) {
          const ui = useMissionUiStore.getState();
          if (ui.perMission[mission.id]?.retryBindingHint === retryHint) {
            ui.patchUi(mission.id, { retryBindingHint: { ...retryHint, openPicker: false } });
          }
        }
        if (!open) props.closeOfficeModelChoice?.();
        setPickerOpen(open);
      }}
      onOpenLead={props.onOpenLead}
      onOpenSettings={openSettings}
      onFocusTask={() => titleRef.current?.focus()}
    />}
  </>;

  if (props.officeRecovery) {
    const exit = props.officeRecovery.kind === "exit";
    return <section className="mission-detail office-recovery" data-testid="run-detail">
      <header className="mission-detail-header">
        <h3 ref={titleRef} tabIndex={-1} className="mission-detail-title">{props.officeTitle ?? task.title}</h3>
        {exit ? <>
          <p>{t("missions.office.exitFirst")}</p>
          <RunExitAttestation mission={mission} run={primaryRun} />
        </> : <>
          {mission.state !== "running" && <p role="status">{t("missions.office.retryPaused")}</p>}
          {failureAndActions}
        </>}
        <div className="office-controls">
          <button className="office-more-info" type="button" onClick={props.officeRecovery.showDetail}>
            {t("missions.office.seeDetails")} →
          </button>
          {props.officeRecovery.openDecision && <button className="office-more-info" type="button"
            onClick={props.officeRecovery.openDecision}>{t("missions.office.otherRecovery")} →</button>}
        </div>
      </header>
    </section>;
  }

  return (
    <section className="mission-detail" data-testid="run-detail">
      <header className="mission-detail-header" onFocus={event => {
        // 저절로 열린 입력창은 쓰는 중에 실행이 끝나도 접지 않는다.
        if (inlineInstruction && event.target.closest(".mission-task-composer")) setInstructOpen(true);
      }}>
        <RecordSummary boardRecord={props.boardRecord} task={task} state={stateClass}>
          <div className="mission-detail-title-row">
            <h3 ref={titleRef} tabIndex={-1} className="mission-detail-title">{props.officeTitle ?? task.title}</h3>
            <span className={`mission-task-state-label state-${stateClass}`}>{t(saving ?? (editWait ? "missions.team.editWait" : display.labelKey))}</span>
            {experimental ? (
              <span className="mission-experimental-badge" title={t("missions.experimentalRun.tooltip")} data-testid="detail-experimental-badge">
                {t("missions.experimental.badge")}
                <span className="mission-sr-only"> · {t("missions.experimentalRun.tooltip")}</span>
              </span>
            ) : null}
          </div>
          {props.office && task.state === "ready" && !task.active_run_id && lastAttempt?.state === "failed" &&
            <p role="status">{t(mission.state === "paused" || mission.state === "pausing"
              ? "missions.office.retryPaused" : "missions.office.retryQueued")}</p>}
          <dl className="mission-detail-meta">
            <div>
              <dt>{t("missions.detail.role")}</dt>
              <dd data-testid="detail-role">{roleLabel(t, task.role)}</dd>
            </div>
            {displayedBinding && <div>
              <dt>CLI</dt>
              <dd>{runtimeNames[displayedBinding.runtime]}</dd>
            </div>}
            <div>
              <dt>{t(assignment?.labelKey ?? "missions.detail.model")}</dt>
              <dd data-testid="detail-model">{model ?? t((task.active_run_id && !primaryRun) || (assignment && (pendingId || task.binding_id || task.active_run_id))
                ? "missions.office.modelUnknown" : "missions.detail.noModel")}</dd>
            </div>
            {history?.binding_snapshot?.provider_id && displayedBinding?.provider_id &&
              displayedBinding.provider_id !== history.binding_snapshot.provider_id && <div>
              <dt>{t("missions.settings.provider")}</dt>
              <dd data-testid="detail-provider">{displayedBinding.provider_id}</dd>
            </div>}
            {displayedBinding && (displayedBinding.effort || waitingForModel) && <div>
              <dt>{t("missions.teamPicker.effort")}</dt>
              <dd data-testid="detail-effort">{displayedBinding.effort || t("missions.settings.effortDefault")}</dd>
            </div>}
            {assignment?.differentRequest && <div>
              <dt>{t("missions.office.requestedModel")}</dt>
              <dd data-testid="detail-requested-model">{assignment.differentRequest}</dd>
            </div>}
            <div>
              <dt>{t("missions.detail.attempt", { n: task.attempt_count })}</dt>
              <dd data-testid="detail-run-state">{report ? t(report)
                : saving ? t(saving)
                : question?.kind === "approval" ? t("missions.banner.kind.approval")
                : question && primaryRun?.state === "running" ? t("missions.runState.awaitingInput")
                : waitKey ? t(waitKey)
                : primaryRun ? runStateLabel(t, primaryRun.state)
                : task.active_run_id ? t("missions.office.runUnconfirmed") : "—"}</dd>
            </div>
            <div>
              <dt>{t("missions.detail.elapsed")}</dt>
              <dd data-testid="detail-elapsed">{activityRun && !waitHistory ? formatElapsedTime(activityRun.active_time_ms) : "—"}</dd>
              <span
                className="mission-info-icon"
                role="img"
                tabIndex={0}
                title={t("missions.time.savedNote")}
                aria-label={`${t("missions.detail.savedNoteLabel")}: ${t("missions.time.savedNote")}`}
                data-testid="detail-saved-note"
              >
                ⓘ
              </span>
            </div>
          </dl>
        </RecordSummary>
        {saving === "missions.process.resultStalled" && primaryRun &&
          <RunLiveness key={primaryRun.id} runId={primaryRun.id} />}
        {props.officeHistory}
        {missingAssignment && <div className="mission-catalog-error" role="status">
          {returnedQuestion ? t("missions.talk.afterReply", { model: t("missions.office.modelUnknown") })
            : t(localCatalog.failed ? "missions.office.catalogError" : "missions.office.modelUnknown")}
          <button type="button" onClick={() => {
            titleRef.current?.focus();
            localCatalog.retry();
          }}>{t("missions.detail.refreshBindings")}</button>
        </div>}
        {question && props.onOpenQuestion && <div className="mission-detail-request">
          {!instructOpen && question.affected_task_ids.length === 1 && replyId && pending?.id === replyId && pending.enabled === false &&
            <DisabledConnection task={task} binding={pending} busy={false} previousProvider={questionRun?.binding_snapshot?.provider_id} />}
          {showQuestion && <RequestPreview kind={question.kind} question={question.question_ref} priorAuth={priorAuth} />}
          <button key={question.id} type="button" className="primary" data-testid="detail-answer-question"
            onClick={() => props.onOpenQuestion?.(question.id)}>
            {t(question.kind === "approval" ? "missions.talk.reviewApproval"
              : replyDrafts.has(question.id) ? "missions.decision.resumeDraft" : "missions.detail.answerQuestion")}</button>
          {questions.length > 1 && <MoreRequests key={questionRun?.id} requests={questions}
            open={props.onOpenQuestion} showOutput={showQuestion} />}
        </div>}
        <RequiredRepairNotice mission={mission} task={task} plan={owner ?? (sources ? task : null)}
          sources={sources} onSelectTask={props.onSelectRelatedTask} onOpenQuestion={props.onOpenQuestion} />
        {!owner && mayWait && (mission.state === "running" || mission.state === "paused") &&
          <WaitingDetails key={`waiting-${task.id}`} task={task} mission={mission} editWait={editWait}
            disconnected={disconnected} onSelectRelatedTask={props.onSelectRelatedTask} onOpenQuestion={props.onOpenQuestion}
            onOpenInstructions={props.onOpenInstructions} />}
        {task.integration ? <IntegratorAssignment task={task} /> : null}
        {!dependencyWait && <BlockedReason task={task} run={primaryRun} />}
        <RetryNotice task={task} onChangeModel={changeModel} />
        <PlanRepairNotice task={task} run={lastAttempt} />
        {userAttested ? <RunAttestedNotice /> : <RecoveryNotice run={primaryRun} onOpenDecision={props.onOpenQuestion} />}
        <RunExitAttestation mission={mission} run={primaryRun} />
        {owner && failedRun ? <details key={failedRun.id} className="mission-repair-history">
          <summary>{t("missions.requiredRepair.source")} · {t("missions.team.attempt", { n: failedRun.attempt })}</summary>
          {failureAndActions}
        </details> : failureAndActions}
        <RunConversation mission={mission} task={task} run={primaryRun} />
        {isDeterministicIntegration(task) ? (
          <p className="muted" data-testid="integration-instructions">
            {t("missions.detail.integrationInstructions")}
          </p>
        ) : props.officeConversation ?? (
          <>
            {!inlineInstruction && instructionButton}
            {instructOpen ? (
              // 수신자가 바뀌면 이전 입력창의 초점과 IME 조합 상태를 넘기지 않는다.
              <TaskComposer key={task.id} mission={mission} task={task} assigned={needsNext ? pending : undefined} revealComposer={props.revealComposer}
                deliveryTarget={props.deliveryTarget} onOpenInstructions={props.onOpenInstructions}
                model={task.active_run_id && primaryRun ? runModelText(primaryRun) : model ?? null}
                timing={t(instructionDeliveryKey(mission, primaryRun, question?.kind, needsNext))} />
            ) : null}
          </>
        )}
      </header>
      <div className="mission-detail-tabs" role="tablist" aria-label={props.officeTitle ?? task.title} onKeyDown={onTabKeyDown}>
        {tabs.map((tab) => (
          <button
            key={tab}
            ref={(node) => {
              if (tab === "exec" && !node) hadExecFocus.current = document.activeElement === tabRefs.current.exec;
              tabRefs.current[tab] = node;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}mission-detail-tab-${tab}`}
            aria-selected={activeTab === tab}
            aria-controls={`${idPrefix}mission-detail-panel-${tab}`}
            tabIndex={activeTab === tab ? 0 : -1}
            className={`mission-detail-tab${activeTab === tab ? " active" : ""}`}
            data-testid={`detail-tab-${tab}`}
            onClick={() => props.onDetailTabChange(tab)}
          >
            {tabLabel(tab)}
          </button>
        ))}
      </div>
      <div className="mission-detail-body">
        {/* 활동 탭은 같은 실행의 로그와 읽은 위치를 유지하고, 숨겨진 동안 조회만 멈춘다. */}
        {tabs.filter((tab) => tab !== activeTab && tab !== "activity").map((tab) => (
          <div key={tab} role="tabpanel" id={`${idPrefix}mission-detail-panel-${tab}`} aria-labelledby={`${idPrefix}mission-detail-tab-${tab}`} hidden />
        ))}
        <div role="tabpanel" ref={activityPanel} tabIndex={-1} id={`${idPrefix}mission-detail-panel-activity`}
          aria-labelledby={`${idPrefix}mission-detail-tab-activity`} hidden={activeTab !== "activity"}>
          {history && <p className="muted" data-testid="question-history">
            {t("missions.decision.questionHistory", { model: runModelText(history) || t("missions.office.modelUnknown") })}
          </p>}
          {waitHistory && <p className="muted" data-testid={waitingForQuota(task) ? "quota-history" : "retry-history"}>
            {t("missions.board.lastRun")} · {t("missions.team.attempt", { n: waitHistory.attempt })} · {runModelText(waitHistory) || t("missions.office.modelUnknown")} · {formatElapsedTime(waitHistory.active_time_ms)}
          </p>}
          {resultRun?.result_ref && (
            <RunResult key={`result-${resultRun.id}`} task={task} artifact={resultRun.result_ref} active={activeTab === "activity"} />
          )}
          <ActivityTab
            key={activityRun?.id}
            boardRecord={props.boardRecord}
            active={activeTab === "activity"}
            missionId={mission.id}
            runId={activityRun?.id ?? null}
            livenessInHeader={saving === "missions.process.resultStalled" && primaryRun?.id === activityRun?.id}
            hasFailureResult={hasUnknownDiagnostic(resultRun) || (resultRun?.state === "failed" && !!resultRun.result_ref)}
            sessionRejected={!!codexReason && failedRun?.id === resultRun?.id}
            focusActivity={() => {
              const tab = tabRefs.current.activity;
              // 팀 관제에서는 연결이 끊기면 상위 fieldset이 탭까지 비활성화한다.
              const target = tab && !tab.closest("fieldset:disabled") ? tab : activityPanel.current;
              target?.focus({ preventScroll: true });
            }}
          />
        </div>
        {activeTab === "exec" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-exec`} aria-labelledby={`${idPrefix}mission-detail-tab-exec`}>
            <p className="mission-exec-note">{t("missions.detail.execUnsupported")}</p>
            <p className="muted">{t("missions.detail.execNoAttachNote")}</p>
            {/* macOS WebKit에서도 Tab으로 닿게 하고, 패널이 사라지면 선택한 탭으로 초점을 옮긴다. */}
            <button type="button" tabIndex={0} onClick={() => selectAndFocusTab("activity")} data-testid="open-activity">
              {t("missions.detail.execOpenActivity")}
            </button>
          </div>
        ) : null}
        {activeTab === "changes" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-changes`} aria-labelledby={`${idPrefix}mission-detail-tab-changes`}>
            <ChangesTab
              key={JSON.stringify([task.id, candidateId, changesAttempt])}
              mission={mission}
              task={task}
              onRetry={() => {
                tabRefs.current.changes?.focus({ preventScroll: true });
                setChangesAttempt((attempt) => attempt + 1);
              }}
            />
          </div>
        ) : null}
        {activeTab === "verification" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-verification`} aria-labelledby={`${idPrefix}mission-detail-tab-verification`}>
            <VerificationTab mission={mission} task={task} />
          </div>
        ) : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 헤더 보조

function IntegratorAssignment({ task }: { task: Task }): JSX.Element {
  const { t } = useI18n();
  const [binding, setBinding] = useState<Binding | null>(null);
  useEffect(() => {
    let alive = true;
    setBinding(null);
    void getMissionClient()?.bindingList().then(result => {
      if (alive) setBinding(result.bindings.find(b => b.id === task.binding_id) ?? null);
    }, () => { if (alive) setBinding(null); });
    return () => { alive = false; };
  }, [task.binding_id]);
  return <p className="muted" data-testid="integration-assignment">{t("missions.integration.assignment", {
    model: binding ? `${binding.label} · ${binding.model_id}` : t("missions.integration.bindingUnavailable"),
  })}</p>;
}

/** 전용 안내가 따로 있는 blocked code — 이유 줄을 중복해 보여 주지 않는다. */
function blockedReasonCoveredByNotice(task: Task, run: Run | null): boolean {
  const code = task.blocked_code;
  if (code === null) return false;
  if (["provider_rate_limited", "transient_retry", "cli_exit_retry", "plan_format_repair"].includes(code) || capabilityBlocked(code)) return true;
  return (code === "outcome_unknown" || code === "outcome_unknown_ended") && run !== null && ["unknown", "interrupted"].includes(run.state);
}

/** 제공자 결과(AgentResult JSON)가 blocked면 그 보고 artifact. */
function blockedReportRef(text: string | null): ArtifactRef | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object") return null;
    const record = value as { kind?: unknown; report_ref?: unknown };
    const ref = record.report_ref as Partial<ArtifactRef> | undefined;
    return record.kind === "blocked" && ref && typeof ref.id === "string" && typeof ref.bytes === "string" ? (ref as ArtifactRef) : null;
  } catch {
    return null;
  }
}

function BlockedReason({ task, run }: { task: Task; run: Run | null }): JSX.Element | null {
  const { t } = useI18n();
  const blocked = task.state === "blocked";
  const providerBlocked = blocked && (task.blocked_code?.startsWith("provider_blocked:") ?? false);
  const reasonRef = useRef<HTMLParagraphElement>(null);
  const [attempt, setAttempt] = useState(0);
  const resultRef = providerBlocked ? run?.result_ref ?? null : null;
  const result = useArtifactText(resultRef, attempt);
  const reportRef = resultRef ? blockedReportRef(result.text) : null;
  const report = useArtifactText(reportRef, attempt);
  if (!blocked || blockedReasonCoveredByNotice(task, run)) return null;
  return (
    <div data-testid="blocked-reason">
      <p ref={reasonRef} tabIndex={-1} className="mission-blocked-reason">{t("missions.detail.blockedReason", { reason: blockedReasonLabel(t, task.blocked_code) })}</p>
      {result.expired || report.expired ? (
        <p className="muted" role="status">{t("missions.error.code.contentExpired")}</p>
      ) : result.error || report.error ? (
        <>
          <p className="mission-area-error" role="alert">{t("missions.detail.blockedReportError")}</p>
          <button type="button" onClick={() => {
            reasonRef.current?.focus();
            setAttempt(value => value + 1);
          }}>{t("missions.common.retry")}</button>
        </>
      ) : (resultRef && result.text === null) || (reportRef && report.text === null) ? (
        <p className="muted" role="status">{t("missions.detail.blockedReportLoading")}</p>
      ) : report.text ? (
        <details open>
          <summary>{t("missions.detail.blockedReport")}</summary>
          <pre className="mission-blocked-report" data-testid="blocked-report">{report.text}</pre>
        </details>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- 활동 탭

// 표시 문자열에서 잘린 길이만 센다. 서버의 UTF-8 바이트 오프셋과는 별개다.
const emptyOutput = { text: "", truncated: false, partialFirstLine: false, gapStarts: new Set<number>(), start: 0 };
const initialActivity = {
  latest: emptyOutput, visible: emptyOutput,
  mode: "following" as "following" | "reading" | "pinned",
  issue: null as { markerEnd: number } | null,
};

type ActivityRows = ReturnType<typeof activityWindow>["rows"];
type RecordFilter = ActivityFilter | "highlights";
const boardFilters: readonly RecordFilter[] = ["all", "highlights", ...activityFilters.slice(1)];

type ActivityReadCycle = {
  page: Promise<MissionActivityResult> | null;
  retries: number;
  retryAt: number;
  ended?: boolean;
  failure?: ActivityReadFailure;
};

type ActivityReadFailure = {
  stage: "page" | "body" | "offset";
  code: RpcClientError["code"] | null;
  retries: number;
};

function activityReadMessage(t: ReturnType<typeof useI18n>["t"], failure: ActivityReadFailure) {
  const { stage, code, retries } = failure;
  let message: string;
  if (stage === "offset") {
    message = t("missions.detail.activityOffsetError");
  } else if (code === "NOT_FOUND" || code === "CONTENT_EXPIRED") {
    message = t(stage === "body" ? "missions.detail.activityBodyMissing" : "missions.detail.activityMissing");
  } else {
    // 서버 원문이나 명령 인수는 보관하지 않는다. 내부 조회 인수를 사용자 입력 오류로 안내하지 않는다.
    message = t(stage === "body" ? "missions.detail.activityBodyError" : "missions.detail.activityError");
    if (code && code !== "INVALID_ARGUMENT") message += " " + missionError(t, { code }).message;
  }
  return retries ? message + " " + t("missions.detail.activityRetriesFailed", { count: retries }) : message;
}

// 앞뒤 기록으로만 표시된 문제는 현재 필터의 탐색 대상에 포함하지 않는다.
function activityIssues(rows: ActivityRows, filter: RecordFilter) {
  return filter === "all" || filter === "highlights" || filter === "problems"
    ? rows.problems : rows[filter].filter(line => line.problem);
}

// 번역된 라벨이 검색에 포함되면 언어 변경만으로도 순번이 달라진다.
// 선택 중에는 표시 창이 고정되므로 원문 표식의 위치로 같은 발생 건을 찾는다.
function issueIndex(issues: ActivityRows["problems"], selected: typeof initialActivity.issue) {
  return selected ? issues.findIndex(line => line.markerEnd === selected.markerEnd) : -1;
}

function useActivityMatches(lines: ActivityRows["all"], needle: string) {
  // 검색 중에는 출력이나 번역 라벨이 바뀔 때만 각 줄을 정규화한다.
  const searching = !!needle;
  const text = useMemo(() => searching
    ? lines.map(line => line.omitted ? "" : foldMissionSearch((line.label ?? "") + line.text))
    : null, [lines, searching]);
  // 생략 안내와 문구가 같은 실제 출력도 원래 행과 위치를 유지한다.
  return useMemo(() => text ? lines.filter((_, index) => text[index].includes(needle)) : lines,
    [lines, text, needle]);
}

function filterActivityRows(rows: ActivityRows, all: ActivityRows["all"]) {
  if (all === rows.all) return rows;
  const matches = new Set(all);
  const result = { ...rows, all };
  for (const key of activityFilters) {
    if (key !== "all") result[key] = rows[key].filter(line => matches.has(line));
  }
  return result;
}

function activityContextAnchor(log: HTMLPreElement, selectedIndex: number, expanded: boolean) {
  const { top, bottom } = log.getBoundingClientRect();
  const matches = log.querySelectorAll<HTMLElement>("[data-activity-match]");
  if (!matches.length || bottom <= top) return null;
  const preferred = selectedIndex < 0 ? 0 : selectedIndex;
  const rect = matches[preferred]?.getBoundingClientRect();
  if (rect && rect.bottom > top && rect.top < bottom) {
    return { index: preferred, top: rect.top - top };
  }

  // 줄바꿈으로 행 높이가 달라도 아래쪽 경계는 순서대로 늘어난다.
  // 화면 위로 완전히 사라진 마지막 행과 그 다음 행의 경계를 함께 찾는다.
  let first = 0, end = matches.length;
  let previousBottom = -Infinity, nextTop = Infinity;
  while (first < end) {
    const mid = Math.floor((first + end) / 2);
    const row = matches[mid].getBoundingClientRect();
    if (row.bottom <= top) {
      previousBottom = row.bottom;
      first = mid + 1;
    } else {
      nextTop = row.top;
      end = mid;
    }
  }
  if (nextTop < bottom) return { index: first, top: nextTop - top };
  if (!expanded) return null;
  // 긴 설명만 보이면 접은 뒤 가장 가까운 결과를 문제 이동과 같은 높이에 둔다.
  const index = top - previousBottom <= nextTop - bottom ? first - 1 : first;
  return { index, top: log.clientHeight / 3 };
}

function ActivityTab(props: {
  active: boolean; missionId: string; runId: string | null; hasFailureResult: boolean;
  livenessInHeader?: boolean;
  boardRecord?: boolean; sessionRejected?: boolean; focusActivity: () => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const [activity, setActivity] = useState(initialActivity);
  const { visible, mode } = activity;
  const following = mode === "following";
  const pinned = mode === "pinned";
  const activeRun = useMissionStore(s => props.active && props.runId ? s.runs[props.runId] : undefined);
  const saving = useResultSaveStatus(activeRun);
  const logId = useId();
  const [selected, setSelected] = useState<RecordFilter | null>(null);
  const filters: readonly RecordFilter[] = props.boardRecord ? boardFilters : activityFilters;
  const filter = selected === "highlights" && !props.boardRecord ? "all" : selected ?? "all";
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const needle = foldMissionSearch(query.trim());
  const searching = !!needle;
  const [showContext, setShowContext] = useState(false);
  const [readerMode, setReaderMode] = useState(true);
  const narrowed = filter !== "all" || searching;
  const expanded = narrowed && showContext;
  const view = (searching ? "search:" : "") + filter + (expanded ? ":context" : "") + (readerMode ? ":read" : "");
  const { rows: source, hasEvents } = useMemo(() => activityWindow(visible.text, t, {
    splitPlain: readerMode || searching, partialFirstLine: visible.partialFirstLine, gapStarts: visible.gapStarts,
  }), [visible, t, searching, readerMode]);
  const matchingLines = useActivityMatches(source.all, needle);
  const rows = useMemo(() => filterActivityRows(source, matchingLines), [source, matchingLines]);
  const matches = useMemo(() => {
    if (filter !== "highlights") return rows[filter];
    // Keep code spacing and row identity for context expansion and issue navigation.
    const kept = rows.all.filter(row => !row.label || row.problem || row.eventKind === "files");
    return kept.some(row => row.label || row.text.trim()) ? kept : [];
  }, [rows, filter]);
  const issues = useMemo(() => activityIssues(rows, filter), [rows, filter]);
  const currentIndex = issueIndex(issues, activity.issue);
  const currentIssue = issues[currentIndex];
  // 읽던 화면이 유지되는 동안에만 최신 표시 범위의 문제를 따로 집계한다.
  const held = visible !== activity.latest;
  const latestIssues = useMemo(() => held ? activityWindow(activity.latest.text, t, {
    partialFirstLine: activity.latest.partialFirstLine, gapStarts: activity.latest.gapStarts,
  }).rows.problems : [], [held, activity.latest, t]);
  const matchingIssues = useActivityMatches(latestIssues, needle);
  // 같은 실패가 반복되거나 기록 앞부분이 잘려도 고정 화면에서 이미 읽을 수 있던 표식은 제외한다.
  const visibleEnd = visible.start + visible.text.length;
  const firstNewIssue = pinned ? matchingIssues.findIndex(line =>
    line.markerEnd !== undefined && activity.latest.start + line.markerEnd > visibleEnd) : -1;
  const latestProblems = pinned
    ? (firstNewIssue < 0 ? 0 : matchingIssues.length - firstNewIssue)
    : matchingIssues.length;
  const display = useMemo(() => {
    if (!matches.length) return t(searching ? "missions.activity.noMatches" : "missions.activity.empty",
      { filter: t("missions.activity.filter." + filter) });
    const lines = expanded ? activityWithContext(source.all, matches, t) : matches;
    if (readerMode) return <ActivityReader lines={lines} current={currentIssue} narrowed={narrowed}
      formatProse={!searching && (filter === "all" || filter === "highlights")}
      partial={visible.partialFirstLine} />;
    if (!hasEvents && !narrowed && !lines.some(line => line.context)) return lines.map(line => line.text).join("\n");
    return lines.map((line, index) => {
      const { text, label, problem, context } = line;
      const newline = index ? "\n" : "";
      if (!label && !context && !narrowed) return newline + text;
      return <Fragment key={index}>{newline}
        <span className={context ? "mission-activity-context" : undefined} data-current-issue={line === currentIssue || undefined}
          data-activity-match={(narrowed && !context) || undefined}>
          {label && <strong className={problem ? "is-problem" : undefined}>{label}</strong>}{text}
        </span>
      </Fragment>;
    });
  }, [matches, source, hasEvents, filter, searching, narrowed, expanded, currentIssue, t, readerMode, visible.partialFirstLine]);
  const [readStatus, setReadStatus] = useState<"loading" | "ready" | "retrying" | "finalLoading" | "finalRetrying" | ActivityReadFailure>("loading");
  const [refreshKey, setRefreshKey] = useState(0);
  const nextOffset = useRef<string | null>("0");
  const readCycle = useRef<ActivityReadCycle | null>(null);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const disconnected = useMissionConnectionStore((s) => s.status === "disconnected");
  const reconnects = useMissionConnectionStore((s) => s.reconnects);
  const [complete, setComplete] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const latestButton = useRef<HTMLButtonElement | null>(null);
  const focusedAction = useRef<HTMLElement | null>(null);
  const readingTop = useRef<Record<string, number>>({});
  const formatProgress = useRef<number | null>(null);
  const contextAnchor = useRef<{ index: number; top: number } | null>(null);
  const positionIssue = useRef(false);

  // 탭 전환은 미처리 페이지와 재시도 시각, 수동 새로고침을 기다리는 오류를 유지한다.
  useEffect(() => () => {
    readCycle.current = null;
  }, [props.missionId, props.runId, refreshKey, clientVersion, disconnected, reconnects]);

  useEffect(() => {
    // A reconnect resumes the same run from its committed offset, even after a failed read.
    if (!props.active || complete || disconnected) return;
    if (readCycle.current?.failure) {
      setReadStatus(readCycle.current.failure);
      return;
    }
    // 이전 탭의 지연 응답이 현재 조회 상태를 덮어쓰지 않도록 미처리 페이지의 Promise만 공유한다.
    const cycle: ActivityReadCycle = readCycle.current ? { ...readCycle.current } : { page: null, retries: 0, retryAt: 0 };
    readCycle.current = cycle;
    const retryStatus = () => cycle.ended ? "finalRetrying" as const : "retrying" as const;
    setReadStatus(cycle.retries ? retryStatus() : cycle.ended ? "finalLoading" : "loading");
    const runId = props.runId;
    if (runId === null) return;
    const client = getMissionClient();
    if (!client) {
      setReadStatus({ stage: "page", code: "DAEMON_UNAVAILABLE", retries: 0 });
      return;
    }
    const canRead = missionReadGuard(client);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let stopped = false;
    const stopPolling = () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
    const poll = async (): Promise<void> => {
      clearTimeout(timer);
      if (stopped || document.hidden || reading || !canRead()) return;
      // 창을 다시 표시해도 대기 중인 재시도를 앞당기지 않는다.
      const remaining = cycle.retryAt - Date.now();
      if (remaining > 0) {
        timer = setTimeout(poll, remaining);
        return;
      }
      reading = true;
      let requestingPage = false;
      try {
        // Commit the current page and its offset together, even if the window hides during the read.
        for (let i = 0; i < 4 && !document.hidden; i++) {
          const restart = nextOffset.current === null;
          const offset = nextOffset.current ?? "0";
          requestingPage = true;
          cycle.page ??= client.missionActivity({ mission_id: props.missionId, run_id: runId, after_offset: offset, max_bytes: 65536 });
          const page = await cycle.page;
          requestingPage = false;
          // 탭을 떠난 뒤 도착한 출력과 종료 응답은 복귀 시 같은 페이지에서 이어 읽는다.
          // 새 출력이 없던 응답만 버려 복귀할 때 최신 위치를 바로 확인한다.
          if (stopped && !page.body_ref && !page.complete && page.next_offset === offset) cycle.page = null;
          if (stopped || !canRead()) return;
          let text = "";
          if (page.body_ref) {
            // 실행은 끝났어도 마지막 본문을 읽기 전에는 로그 수신 완료로 표시하지 않는다.
            if (page.complete) {
              cycle.ended = true;
              setReadStatus("finalLoading");
            }
            text = await readArtifactText(client, page.body_ref.id, Number(page.body_ref.bytes));
            if (stopped || !canRead()) return;
          }
          let gap = false;
          try {
            gap = BigInt(page.next_offset) > BigInt(offset) + BigInt(page.body_ref?.bytes ?? "0");
          } catch { /* Invalid offsets remain the daemon's error to report. */ }
          if (restart) {
            readingTop.current = {};
            setActivity(initialActivity);
          }
          if (text || gap) setActivity((current) => {
            const previous = current.latest;
            // 생략 안내는 빈 줄 한 칸만 확보하고 gapStarts 위치를 기준으로 표시할 때 번역한다.
            const separator = gap && previous.text ? (previous.text.endsWith("\n") ? "\n" : "\n\n") : "";
            const output = previous.text + separator + text;
            // 긴 줄은 앞에서 한 번만 훑고, 200줄을 넘을 때만 뒤에서 표시할 경계를 찾는다.
            const end = output.length - (output.endsWith("\n") ? 1 : 0);
            let cut = activityTailStart(output, 262144);
            let cursor = cut;
            let breaks = 0;
            while (breaks < 200) {
              const newline = output.indexOf("\n", cursor);
              if (newline < 0 || newline >= end) break;
              cursor = newline + 1;
              breaks++;
            }
            if (breaks === 200) {
              let boundary = end;
              for (let line = 0; line < 200; line++) boundary = output.lastIndexOf("\n", boundary - 1);
              cut = boundary + 1;
            }
            // 생략 안내 뒤의 개행은 실제 줄 경계가 아니다. 고정 화면의 위치는 바꾸지 않는다.
            let gapStarts = previous.gapStarts;
            if (gap || (cut && gapStarts.size)) {
              gapStarts = new Set<number>();
              for (const start of previous.gapStarts) if (start >= cut) gapStarts.add(start - cut);
              const pageStart = previous.text.length + separator.length;
              if (gap && pageStart >= cut) gapStarts.add(pageStart - cut);
            }
            const latest = {
              text: output.slice(cut), truncated: previous.truncated || gap || cut > 0, start: previous.start + cut,
              partialFirstLine: cut > 0 ? output[cut - 1] !== "\n" : previous.partialFirstLine, gapStarts,
            };
            // 직접 고정한 화면은 검색·필터를 바꾸거나 문제 선택이 풀려도 같은 기록을 유지한다.
            const hold = current.mode === "pinned" || (current.mode === "reading" &&
              (current.issue !== null || cut > 0 || current.visible !== previous));
            return { ...current, latest, visible: hold ? current.visible : latest };
          });
          const advanced = page.next_offset !== offset;
          nextOffset.current = page.next_offset;
          // 본문까지 읽은 페이지에 대해서만 연속 실패 횟수를 초기화한다.
          cycle.page = null;
          cycle.retries = 0;
          cycle.retryAt = 0;
          if (page.complete) {
            setComplete(true);
            stopPolling();
            break;
          }
          if (!advanced || !page.body_ref) break;
        }
        setReadStatus("ready");
        if (!stopped && !document.hidden) timer = setTimeout(poll, 1000);
      } catch (cause) {
        // 실패한 요청은 보관하지 않는다. 다음 조회는 본문까지 반영한 마지막 위치부터 시작한다.
        cycle.page = null;
        // 다른 탭에서 도착한 실패도 보존하되, 새 화면이 인계한 요청은 한 번만 처리한다.
        if (readCycle.current === cycle && canRead()) {
          // 만료된 본문 ID는 다시 읽지 않고 같은 위치에서 새 로그 페이지를 한 번 요청한다.
          const expiredBody = !requestingPage && cycle.retries === 0 &&
            cause instanceof RpcClientError && cause.code === "CONTENT_EXPIRED";
          const transient = cause instanceof RpcClientError && cause.retryable && cycle.retries < 2 &&
            (cause.code === "BUSY" || cause.code === "DAEMON_UNAVAILABLE" || cause.code === "STORAGE_UNAVAILABLE");
          if (expiredBody || transient) {
            const delay = syncRetryDelayMs(cycle.retries++);
            cycle.retryAt = Date.now() + delay;
            if (!stopped) {
              setReadStatus(retryStatus());
              if (!document.hidden) timer = setTimeout(poll, delay);
            }
            return;
          }
          // 활동 조회에서 거부된 위치만 초기화한다. 본문 읽기 실패는 같은 위치에서 재시도한다.
          const invalidOffset = requestingPage && nextOffset.current !== null && nextOffset.current !== "0"
            && cause instanceof RpcClientError && cause.code === "INVALID_ARGUMENT";
          if (invalidOffset) nextOffset.current = null;
          const failure: ActivityReadFailure = {
            stage: invalidOffset ? "offset" : requestingPage ? "page" : "body",
            code: cause instanceof RpcClientError ? cause.code : null,
            retries: cycle.retries,
          };
          // 페이지 조회가 오류 코드 없이 실패하면 탭 복귀 시 같은 위치를 다시 확인한다.
          // 본문 오류와 서버 오류, 자동 재시도 실패는 수동 갱신 또는 재연결까지 유지한다.
          if (failure.stage !== "page" || failure.code !== null || failure.retries > 0) cycle.failure = failure;
          if (!stopped) {
            stopPolling();
            setReadStatus(failure);
          }
        }
      } finally {
        reading = false;
      }
    };
    document.addEventListener("visibilitychange", poll);
    void poll();
    return stopPolling;
  }, [props.active, props.missionId, props.runId, refreshKey, clientVersion, disconnected, reconnects, complete]);

  // 앞뒤 기록을 바꿀 때 화면에 보이는 선택 항목을, 없으면 첫 일치 항목을 같은 높이에 둔다.
  const toggleContext = () => {
    if (!matches.length) return;
    const log = logRef.current;
    if (log && !following) {
      const selectedIndex = currentIssue ? matches.indexOf(currentIssue) : -1;
      contextAnchor.current = activityContextAnchor(log, selectedIndex, expanded);
    }
    setShowContext(value => !value);
  };

  const switchFormat = (useReader: boolean) => {
    if (readerMode === useReader) return;
    const log = logRef.current;
    if (log && !following) {
      if (narrowed) contextAnchor.current = activityContextAnchor(log,
        currentIssue ? matches.indexOf(currentIssue) : -1, expanded);
      formatProgress.current = log.scrollTop / Math.max(1, log.scrollHeight - log.clientHeight);
    }
    setReaderMode(useReader);
  };

  // 필터·검색·번역 변경으로 사라진 선택은 복원하지 않는다.
  useLayoutEffect(() => {
    positionIssue.current = !!currentIssue;
    if (activity.issue && !currentIssue) {
      setActivity(current => current.issue === activity.issue ? { ...current, issue: null } : current);
    }
  }, [activity.issue, currentIssue, filter, needle]);

  // 다른 상세 탭에서 돌아올 때도 읽던 위치 또는 최신 출력을 복원한다.
  useLayoutEffect(() => {
    const log = logRef.current;
    const anchor = contextAnchor.current;
    contextAnchor.current = null;
    const progress = formatProgress.current;
    formatProgress.current = null;
    if (!props.active || !log) return;
    // 탐색할 때만 문제로 이동한다. 탭 복귀 시에는 이후 사용자가 스크롤한 위치를 우선한다.
    if (positionIssue.current) {
      positionIssue.current = false;
      const label = log.querySelector<HTMLElement>("[data-current-issue] strong");
      if (label) {
        log.scrollTop += label.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientHeight / 3;
        readingTop.current[view] = log.scrollTop;
        return;
      }
    }
    if (!following && anchor) {
      const match = log.querySelectorAll<HTMLElement>("[data-activity-match]")[anchor.index];
      if (match) {
        log.scrollTop += match.getBoundingClientRect().top - log.getBoundingClientRect().top - anchor.top;
        readingTop.current[view] = log.scrollTop;
        return;
      }
    }
    // Restore the saved position for this format, or approximate it on the first switch.
    log.scrollTop = following ? log.scrollHeight :
      (readingTop.current[view] ?? (progress ?? 0) * Math.max(0, log.scrollHeight - log.clientHeight));
    // 창 크기가 바뀌면 브라우저가 복원 위치를 실제 스크롤 범위로 제한할 수 있다.
    if (!following) readingTop.current[view] = log.scrollTop;
  }, [props.active, visible, following, view, needle, activity.issue, currentIssue]);

  // 표시 범위나 자동 추적 상태가 바뀌어 사라진 버튼의 초점만 복원한다.
  useLayoutEffect(() => {
    if (!focusedAction.current || focusedAction.current.isConnected) return;
    focusedAction.current = null;
    if (props.active && document.activeElement === document.body) {
      const latest = latestButton.current;
      const target = latest && !latest.matches(":disabled") ? latest : logRef.current;
      if (target) target.focus({ preventScroll: true });
      else props.focusActivity();
    }
  }, [props.active, props.focusActivity, mode, complete, disconnected, readStatus, latestProblems, filter, issues.length, hasEvents]);

  const pinOutput = () => {
    const log = logRef.current;
    if (!log) return;
    readingTop.current[view] = log.scrollTop;
    setActivity(current => ({ ...current, mode: "pinned" }));
    log.focus({ preventScroll: true });
  };

  const setFollowing = (follow: boolean) => {
    if (follow) readingTop.current = {};
    setActivity(current => ({
      ...current, mode: follow ? "following" : "reading", visible: follow ? current.latest : current.visible, issue: null,
    }));
  };

  const onScroll = () => {
    const log = logRef.current;
    if (!log) return;
    const previous = readingTop.current[view] ?? 0;
    const top = log.scrollTop;
    const bottom = log.scrollHeight - log.clientHeight;
    if (bottom <= 0) return;
    readingTop.current[view] = top;
    // 문제 이동·위치 복원이나 위로 읽는 동작으로 추적을 재개하지 않는다.
    if (pinned || (!following && top <= previous)) return;
    // scrollTop의 소수점 반올림 오차만 허용한다.
    const atBottom = bottom - top <= 1;
    if (atBottom !== following) setFollowing(atBottom);
  };

  const jumpToLatest = (target: RecordFilter) => {
    if (target !== filter) setSelected(target);
    setFollowing(true);
    logRef.current?.focus({ preventScroll: true });
  };

  const openLatestProblems = () => {
    if (!pinned) return jumpToLatest("problems");
    const markerEnd = matchingIssues[firstNewIssue]?.markerEnd;
    if (markerEnd === undefined) return;
    readingTop.current = {};
    setSelected("problems");
    // 버튼에 표시한 범위에서 첫 새 문제를 선택한다. 그사이 받은 출력은 계속 보류한다.
    setActivity(current => ({
      ...current, visible: activity.latest, mode: "reading", issue: { markerEnd },
    }));
    logRef.current?.focus({ preventScroll: true });
  };

  const changeQuery = (value: string) => {
    const term = foldMissionSearch(value.trim());
    if (needle !== term) {
      for (const key of Object.keys(readingTop.current)) {
        if (key.startsWith("search:")) delete readingTop.current[key];
      }
    }
    setQuery(value);
  };

  const clearQuery = () => {
    changeQuery("");
    searchRef.current?.focus();
  };

  const moveIssue = (step: -1 | 1) => {
    if (!issues.length) return;
    setActivity(current => {
      const selectedIndex = issueIndex(issues, current.issue);
      const from = selectedIndex < 0 && step === -1 ? 0 : selectedIndex;
      const index = (from + step + issues.length) % issues.length;
      const markerEnd = issues[index].markerEnd;
      if (markerEnd === undefined) return current;
      return { ...current, mode: current.mode === "pinned" ? "pinned" : "reading", issue: { markerEnd } };
    });
  };

  if (!props.active) return null;
  if (props.runId === null) {
    return <p className="muted" data-testid="activity-empty">{t("missions.detail.activityNoRun")}</p>;
  }
  const requestNotice = disconnected && !complete ? (
    <p className="muted" role="status" data-testid="activity-offline">{t("missions.detail.activityOffline")}</p>
  ) : readStatus === "retrying" || readStatus === "finalRetrying" ? (
    <p className="muted" role="status" data-testid="activity-retrying">
      {t(readStatus === "finalRetrying" ? "missions.fleet.activityFinalRetry" : "missions.fleet.activityRetry")}
    </p>
  ) : typeof readStatus === "object" ? (
    <div>
      <p className="mission-area-error" role="alert" id={logId + "-read-error"}>
        {activityReadMessage(t, readStatus)}
      </p>
      <button type="button" aria-describedby={logId + "-read-error"}
        onFocus={event => { focusedAction.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedAction.current = null; }}
        onClick={() => {
          props.focusActivity();
          setRefreshKey((k) => k + 1);
        }}>
        {t("missions.detail.activityRefresh")}
      </button>
    </div>
  ) : readStatus === "loading" || readStatus === "finalLoading" ? (
    <p className="muted" role="status" data-testid="activity-loading">
      {t(readStatus === "finalLoading" ? "missions.fleet.activityFinalLoading" : "missions.detail.activityLoading")}
    </p>
  ) : null;
  const truncatedNotice = visible.truncated ? (
    <p className="muted" role="note" data-testid="activity-truncated">{t("missions.detail.activityTruncated")}</p>
  ) : null;
  if (!visible.text && requestNotice) return <>{truncatedNotice}{requestNotice}{saving && !props.livenessInHeader && <RunLiveness runId={props.runId} noOutput />}</>;
  if (!visible.text) return (
    <>
      {truncatedNotice}
      <p className="muted" role="status" data-testid="activity-empty">
        {complete && props.sessionRejected ? t("missions.codexSession.empty")
          : complete && props.hasFailureResult
          ? t("missions.detail.activityEmptyWithResult", { action: t("missions.board.runResult") })
          : saving ? t("missions.process.noOutputYet")
          : t(complete ? "missions.detail.activityFinishedEmpty" : "missions.detail.activityEmpty")}
      </p>
      {!props.livenessInHeader && <RunLiveness runId={props.runId} noOutput />}
    </>
  );
  const problemLabel = pinned
    ? (searching ? "missions.detail.activityNewMatchingProblems" : "missions.detail.activityNewProblems")
    : (searching ? "missions.detail.activityMatchingProblems" : "missions.detail.activityLatestProblems");
  const problemAction = latestProblems > 0 ? t(problemLabel, { count: latestProblems }) : null;
  const status = saving && !held && !pinned ? null : held
    ? t(complete ? "missions.detail.activityHeldFinished" : "missions.detail.activityHeld")
    : t(complete ? "missions.detail.activityFinished" : pinned ? "missions.detail.activityPinned" : "missions.detail.activityUpdating");
  return (
    <div className="mission-activity" data-reading={readerMode || undefined} onKeyDown={event => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey ||
        event.metaKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape" && (query || event.repeat)) {
        event.preventDefault();
        if (!event.repeat) clearQuery();
        return;
      }
      if (event.key === "Enter" && event.target === searchRef.current) {
        event.preventDefault();
        if (matches.length && !event.repeat) logRef.current?.focus({ preventScroll: true });
        return;
      }
      if (event.key === "End" && !event.shiftKey && !following && event.target === logRef.current) {
        event.preventDefault();
        if (!event.repeat) jumpToLatest(filter);
        return;
      }
      if (!issues.length || event.key !== "F8") return;
      event.preventDefault();
      if (!event.repeat) moveIssue(event.shiftKey ? -1 : 1);
    }}>
      {truncatedNotice}
      <div className="mission-activity-filters" role="group" aria-label={t("missions.activity.filters")}
        onFocus={event => { focusedAction.current = event.target; }}
        onBlur={event => { if (event.relatedTarget) focusedAction.current = null; }}>
        <div className="activity-presentation" role="group" aria-label={t("missions.activity.presentation")}>
          <button type="button" aria-pressed={readerMode} aria-controls={logId} onClick={() => switchFormat(true)}>
            {t("missions.activity.reader")}
          </button>
          <button type="button" aria-pressed={!readerMode} aria-controls={logId} onClick={() => switchFormat(false)}>
            {t("missions.activity.plain")}
          </button>
        </div>
        <div className="mission-activity-search">
          <input ref={searchRef} type="search" value={query} autoComplete="off" spellCheck={false}
            aria-label={t("missions.activity.find")} placeholder={t("missions.activity.find")}
            aria-controls={logId} onChange={event => changeQuery(event.currentTarget.value)} />
          <span aria-live="polite" aria-atomic="true">
            {searching && t("missions.activity.matches", { count: matches.length })}
          </span>
          {query && <button type="button" aria-label={t("missions.groups.clearSearch")} aria-controls={logId}
            onClick={clearQuery}>×</button>}
        </div>
        <div className="mission-activity-tools">
          {(hasEvents || selected !== null) && filters.map(key => (
            <button key={key} type="button" data-activity-filter={key} aria-pressed={filter === key}
              title={key === "highlights" ? t("missions.activity.highlightsHint") : undefined}
              aria-controls={logId} onClick={() => setSelected(key)}>
              {t("missions.activity.filter." + key)}
              {key !== "all" && key !== "highlights" &&
                <span className={key === "problems" && rows[key].length ? "is-problem" : undefined}> {rows[key].length}</span>}
            </button>
          ))}
          {issues.length > 0 && <span className="mission-activity-issues">
            <button type="button" aria-controls={logId} aria-keyshortcuts="Shift+F8"
              aria-label={t("missions.activity.previousIssue")} title={t("missions.activity.previousIssue") + " (Shift+F8)"}
              onClick={() => moveIssue(-1)}>↑</button>
            <span role="status" aria-atomic="true">
              {currentIssue ? <>
                {currentIndex + 1}/{issues.length}
                <span className="mission-sr-only"> {currentIssue.label}{currentIssue.text}</span>
              </> : t("missions.activity.filter.problems")}
            </span>
            <button type="button" aria-controls={logId} aria-keyshortcuts="F8"
              aria-label={t("missions.activity.nextIssue")} title={t("missions.activity.nextIssue") + " (F8)"}
              onClick={() => moveIssue(1)}>↓</button>
          </span>}
          {!complete && !pinned && <button type="button" data-testid="activity-pin" aria-controls={logId}
            title={t("missions.detail.activityPinHint")} onClick={pinOutput}>
            {t("missions.detail.activityPin")}
          </button>}
          {narrowed && <button type="button" data-activity-context aria-pressed={showContext}
            aria-disabled={!matches.length} aria-controls={logId} onClick={toggleContext}>
            {t("missions.activity.context")}
          </button>}
        </div>
      </div>
      <pre id={logId} ref={logRef} className="mission-activity-log" data-testid="activity-log" tabIndex={0} onScroll={onScroll}
        role="log" aria-label={filter === "all" ? t("missions.detail.tab.activity")
          : t("missions.detail.tab.activity") + " · " + t("missions.activity.filter." + filter)}
        aria-live={following && !searching ? "polite" : "off"} aria-atomic="false">
        {display}
      </pre>
      {!props.livenessInHeader && <RunLiveness runId={props.runId} />}
      {!following && (
        <div className="mission-activity-actions"
          onFocus={event => { focusedAction.current = event.target; }}
          onBlur={event => { if (event.relatedTarget) focusedAction.current = null; }}>
          <button type="button" ref={latestButton} aria-controls={logId} aria-keyshortcuts="End"
            title={t(pinned ? "missions.detail.activityUnpin" : "missions.detail.activityLatest") + " (End)"}
            onClick={() => jumpToLatest(filter)} data-testid="activity-latest">
            {pinned ? t("missions.detail.activityUnpin")
              : filter === "problems" && problemAction ? problemAction
              : t(held ? "missions.detail.activityNewOutput" : "missions.detail.activityLatest")}
          </button>
          {problemAction && (pinned || filter !== "problems") && (
            <button type="button" className="is-problem" aria-controls={logId}
              onClick={openLatestProblems} data-testid="activity-latest-problems">
              {problemAction}
            </button>
          )}
        </div>
      )}
      {requestNotice ?? (status && (
        <span className="muted" role="status" aria-atomic="true" data-testid="activity-status">
          {status}
          {pinned && problemAction && <span className="mission-sr-only"> {problemAction}</span>}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- 변경 탭

/** allowed_paths 한 항목이 path를 덮는가(`dir`, `dir/`, `dir/**` 형식). */
function pathInScope(path: string, scope: string): boolean {
  const base = scope.replace(/\/\*\*?$/, "").replace(/\*\*?$/, "").replace(/\/+$/, "");
  if (base === "" || base === ".") return true;
  return path === base || path.startsWith(`${base}/`);
}

function ManifestEntryList({ entries }: { entries: readonly ManifestEntry[] }): JSX.Element {
  const { t } = useI18n();
  return (
    <ManifestFileList entries={entries}>
      {(entry) => {
        const kind = entry.change === "added" ? "add" : entry.change === "deleted" ? "delete" : "modify";
        const labelKey = manifestChangeLabelKey(entry.change);
        return (
          <li key={entry.path} className={`change-${kind}`} data-testid="changes-entry">
            <span aria-hidden="true" title={labelKey ? t(labelKey) : entry.change}>
              {kind === "add" ? "+" : kind === "delete" ? "-" : "~"}
            </span>{" "}
            {entry.path}
          </li>
        );
      }}
    </ManifestFileList>
  );
}

function ChangesTab(props: { mission: Mission; task: Task; onRetry: () => void }): JSX.Element {
  const { t } = useI18n();
  const candidateId = props.mission.candidate_id;
  const candidate = useMissionStore((s) => (candidateId ? s.candidates[candidateId] ?? null : null));
  const manifest = useArtifactText(candidate ? candidate.manifest_ref : null);
  const { entries, unreadable } = useMemo(() => parseCandidateManifest(manifest.text), [manifest.text]);
  const scopes = props.task.contract.allowed_paths;
  const { scoped, others } = useMemo(() => {
    const scoped: ManifestEntry[] = [];
    if (!scopes.length) return { scoped, others: entries };
    const others: ManifestEntry[] = [];
    for (const entry of entries) {
      if (scopes.some(scope => pathInScope(entry.path, scope))) scoped.push(entry);
      else others.push(entry);
    }
    return { scoped, others };
  }, [entries, scopes]);
  const taskRunIds = useMissionStore(useShallow((s) => selectTaskRuns(s, props.task.id).map((run) => run.id)));

  const inFlight =
    props.mission.phase === "implementing" || props.mission.phase === "integrating";

  if (!candidate) {
    return (
      <p className={inFlight ? "mission-changes-progress" : "muted"} data-testid="changes-state">
        {inFlight ? t("missions.detail.changesInProgress") : t("missions.detail.noChanges")}
      </p>
    );
  }
  const commit = candidate.commit_oid.slice(0, 10);
  const included = candidate.source_run_ids.some((id) => taskRunIds.includes(id));
  return (
    <div>
      {(manifest.error && !manifest.expired) || (manifest.text !== null && unreadable) ? (
        <>
          <p className="mission-area-error" role="alert" data-testid="changes-state">
            {t("missions.result.changesUnreadable", { commit })}
          </p>
          <button type="button" onClick={() => {
            if (manifest.text !== null) discardArtifactText(getMissionClient(), candidate.manifest_ref.id, manifest.text);
            props.onRetry();
          }}>{t("missions.common.retry")}</button>
        </>
      ) : (
        <p role="status" className={manifest.text === null ? "muted" : undefined} data-testid="changes-state">
          {manifest.expired ? t("missions.error.code.contentExpired") : manifest.text === null
            ? t("missions.result.changesLoading", { commit })
            : t("missions.detail.changesCaptured", { count: entries.length })}
        </p>
      )}
      {taskRunIds.length > 0 ? (
        <p className="muted" data-testid="changes-task-inclusion">
          {t(included ? "missions.detail.changes.taskIncluded" : "missions.detail.changes.taskNotIncluded")}
        </p>
      ) : null}
      {scoped.length > 0 ? (
        <div data-testid="changes-task-scope">
          <p className="mission-detail-section-title">{t("missions.detail.changes.taskScope")}</p>
          <ManifestEntryList entries={scoped} />
        </div>
      ) : null}
      {others.length > 0 ? (
        <div data-testid="changes-other">
          {scoped.length > 0 ? <p className="mission-detail-section-title">{t("missions.detail.changes.otherFiles")}</p> : null}
          <ManifestEntryList entries={others} />
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- 검증 탭

function VerificationRow({ verification }: { verification: Verification }): JSX.Element {
  const { t } = useI18n();
  return (
    <li className={`verification-${verification.status}`} data-testid="verification-row">
      <span aria-hidden="true">{verification.status === "passed" ? "✓" : verification.status === "failed" ? "✗" : "?"}</span>{" "}
      <span data-testid="verification-status">{t(verificationStatusLabelKey(verification.status))}</span>
      {/* 입력 무결성은 결과와 별개의 보장 수준이다 — "통과"를 섞지 않는다. */}
      <span className="muted" data-testid="verification-integrity"> · {t(inputIntegrityNoteKey(verification.input_integrity))}</span>
      {verification.exit_code !== null ? (
        <span className="muted"> · {t("missions.detail.verification.exit", { code: verification.exit_code })}</span>
      ) : null}
    </li>
  );
}

function VerificationTab(props: { mission: Mission; task: Task }): JSX.Element {
  const { t } = useI18n();
  const candidateId = props.mission.candidate_id;
  const verifications = useMissionStore(useShallow((s) =>
    candidateId ? selectCandidateVerifications(s, candidateId) : []));
  if (verifications.length === 0) {
    return <p className="muted" data-testid="verification-empty">{t("missions.detail.verificationEmpty")}</p>;
  }
  const requirementIds = props.task.contract.requirement_ids;
  const related = verifications.filter((verification) => verification.task_id === props.task.id
    || verification.requirement_ids.some((id) => requirementIds.includes(id)));
  const others = verifications.filter((verification) => !related.includes(verification));
  return (
    <div data-testid="verification-list">
      {related.length > 0 ? (
        <>
          <p className="mission-detail-section-title">{t("missions.detail.verification.task")}</p>
          <ul className="mission-verification-list" data-testid="verification-task">
            {related.map((verification) => <VerificationRow key={verification.id} verification={verification} />)}
          </ul>
        </>
      ) : null}
      {others.length > 0 ? (
        <>
          {related.length > 0 ? <p className="mission-detail-section-title">{t("missions.detail.verification.other")}</p> : null}
          <ul className="mission-verification-list" data-testid="verification-other">
            {others.map((verification) => <VerificationRow key={verification.id} verification={verification} />)}
          </ul>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- task 제어

interface DisabledReason {
  key: string;
  /** 링크 "Lead 대화에서 대체 계획 요청"을 붙인다. */
  askLead?: boolean;
}

interface ControlState {
  hasLiveRun: boolean;
  cancel: { visible: boolean; labelKey: string };
  retry: { visible: boolean; disabled: boolean; reason: DisabledReason | null };
  reassign: { visible: boolean; disabled: boolean; reason: DisabledReason | null; action: ReassignAction; labelKey: string };
  requiredCancelled: boolean;
}

/** 할 일 제어 버튼의 표시/활성/비활성 사유(RunDetail 헤더와 notice 행동이 같이 쓴다). */
function useTaskControls(mission: Mission, task: Task, primaryRun: Run | null): ControlState {
  const repairOwner = useMissionStore((s) => requiredRepairOwner(s, task));
  const integrationConflict = useMissionStore((s) => isDeterministicIntegration(task) && Object.values(s.decisions).some((d) =>
    d.mission_id === mission.id && d.kind === "conflict" && d.state === "open"
    && d.requesting_run_id !== null && s.runs[d.requesting_run_id]?.task_id === task.id));
  const hasLiveRun = runHoldsTask(primaryRun);
  const terminal = ["succeeded", "cancelled", "superseded"].includes(task.state);
  const missionActive = ["running", "paused", "pausing"].includes(mission.state);
  const canRetryMission = missionActive && repairOwner === null;
  const cancelledInPhase = task.state === "cancelled" && task.active_run_id === null && taskRunsInPhase(task, mission);
  const canAssignIntegrator = task.integration != null && integrationConflict;
  const canReassignWithoutRetry = canAssignIntegrator || canAssignBeforeDispatch(task)
    || (task.state === "blocked" && (capabilityBlocked(task.blocked_code) || bindingBlocked(task.blocked_code)
      || task.blocked_code === "outcome_unknown_ended"));

  const liveReason: DisabledReason | null = hasLiveRun
    ? { key: primaryRun && ["stopping", "unknown", "interrupted"].includes(primaryRun.state) ? "missions.detail.disabled.stopping" : "missions.detail.disabled.running" }
    : null;
  const missionReason: DisabledReason | null = !canRetryMission
    ? { key: repairOwner !== null ? "missions.detail.disabled.repairOwner" : "missions.detail.disabled.missionState" }
    : null;
  const laterPhase: DisabledReason = { key: "missions.detail.disabled.laterPhase", askLead: true };

  const retryVisible = task.state === "failed" || task.state === "cancelled";
  const retryReason: DisabledReason | null = liveReason ?? missionReason
    ?? (integrationConflict ? { key: "missions.detail.disabled.integrationConflict" } : null)
    ?? (task.state === "cancelled" && !cancelledInPhase ? laterPhase : null);

  const waitingForReply = task.state === "awaiting_input" && (!task.active_run_id || primaryRun?.state === "succeeded");
  const reassignVisible = !waitingForReply && (!isDeterministicIntegration(task) || canAssignIntegrator);
  const quiet = task.state === "succeeded" || task.state === "superseded" || waitingForReply;
  const reassignReason: DisabledReason | null = task.kind === "verify" ? { key: "missions.detail.disabled.verify" }
    : liveReason ?? missionReason
    ?? (!canReassignWithoutRetry && task.state !== "failed" && !cancelledInPhase
      ? (task.state === "cancelled" ? laterPhase : { key: "missions.detail.disabled.notChangeable" })
      : null);

  return {
    hasLiveRun,
    cancel: { visible: !terminal && !isFinishedMissionState(mission.state), labelKey: hasLiveRun ? "missions.detail.actionCancel" : "missions.detail.actionCancelTask" },
    retry: { visible: retryVisible, disabled: retryReason !== null, reason: retryReason },
    reassign: {
      visible: reassignVisible,
      disabled: reassignReason !== null,
      reason: quiet ? null : reassignReason,
      action: canReassignWithoutRetry ? "reassign" : "retry",
      labelKey: canReassignWithoutRetry ? "missions.cost.changeModel" : "missions.detail.actionReassign",
    },
    requiredCancelled: task.state === "cancelled" && task.required && canRetryMission,
  };
}

/** 보드에서도 실행 상세와 같은 재배정·재시도 조건과 취소 확인을 사용한다. */
export function BoardTaskActions({ mission, task, catalog, onOpenLead, onFocusTask, pickerMode, onPickerOpenChange }: {
  mission: Mission;
  task: Task;
  catalog?: ReturnType<typeof useBindingCatalog>;
  onOpenLead: () => void;
  onFocusTask: () => void;
  pickerMode: "model" | "manual" | "queueChat" | null;
  onPickerOpenChange: (open: boolean) => void;
}) {
  const primary = useMissionStore(s => selectPrimaryRun(s, task));
  const controls = useTaskControls(mission, task, primary);
  const pickerOpen = pickerMode !== null;
  const available = controls.reassign.visible && !controls.reassign.disabled;
  useLayoutEffect(() => {
    if (pickerOpen && !available) onPickerOpenChange(false);
  }, [pickerOpen, available, onPickerOpenChange]);
  return <>
    {runUserAttested(primary) ? <RunAttestedNotice /> : <RunExitAttestation mission={mission} run={primary} />}
    <TaskActions mission={mission} task={task} catalog={catalog} controls={controls}
      fromQueueChat={pickerMode === "queueChat"} modelOnly={(pickerMode === "model" || pickerMode === "queueChat") && available}
      pickerOpen={pickerOpen && available} onPickerOpenChange={onPickerOpenChange} onFocusTask={onFocusTask}
      onOpenLead={onOpenLead} onOpenSettings={() => useWorkbenchStore.getState().openSettings("missions", undefined, {
        missionId: mission.id, taskId: task.id,
      })} />
  </>;
}

function hasCurrentTaskSnapshot(missionId: string): boolean {
  const { sync, missions } = useMissionStore.getState();
  const status = sync[missionId];
  return !!status?.hasSnapshot && !status.loading && !status.dirty && status.error === null
    && status.revision === missions[missionId]?.revision;
}

function TaskActions(props: {
  instructionButton?: ReactNode;
  quickHost?: HTMLElement | null;
  recoveryOnly?: boolean;
  diagnosticText?: string | null;
  office?: boolean;
  reviewingRetry?: boolean;
  saved?: OfficeBinding;
  catalog?: ReturnType<typeof useBindingCatalog>;
  modelOnly?: boolean;
  fromQueueChat?: boolean;
  showQuotaNotice?: boolean;
  mission: Mission;
  task: Task;
  controls: ControlState;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onOpenLead?: () => void;
  onOpenSettings: () => void;
  onFocusTask: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { controls } = props;
  const failedRun = useMissionStore((state) => displayRun(props.task, selectPrimaryRun(state, props.task)));
  // 프로세스 시작 거부와 실행 중 연결 실패가 같은 코드로 온다. 미전송은 어댑터가 증명한 경우에만 표시한다.
  const planSetupFailure = planningSetupFailureKey(props.task, failedRun);
  const failedCli = props.task.state === "failed" && failedRun?.state === "failed"
    && failedRun.failure_code === "PROVIDER_UNAVAILABLE" ? failedRun.binding_snapshot : null;
  const sessionBinding = failedRun?.failure_code === "MODEL_UNAVAILABLE" ? failedRun.binding_snapshot : failedCli;
  const diagnostic = useArtifactText(sessionBinding && props.diagnosticText === undefined ? sessionResult(failedRun) : null);
  const diagnosticText = props.diagnosticText ?? diagnostic.text;
  const diagnosis = sessionDiagnosis(t, diagnosticText, sessionBinding?.effort);
  const codexReason = diagnosis?.message;
  const [openingDraft, setOpeningDraft] = useState<string | null>(null);
  // Only a failed AI task retries the saved model here. Integration can change steps on retry.
  const choosingRetry = props.pickerOpen && controls.reassign.action === "retry";
  const retryId = props.task.state === "failed" && !controls.retry.disabled && !props.reviewingRetry &&
    props.task.kind !== "verify" && !props.task.integration ? props.task.binding_id : null;
  const shared = retryId && props.saved?.id === retryId ? props.saved : undefined;
  const localCatalog = useBindingCatalog(retryId && !shared && !props.catalog ? [retryId] : []);
  const catalog = props.catalog ?? localCatalog;
  const retryModel = shared ?? (retryId ? catalog.models?.get(retryId) : undefined);
  const needsInstallationCheck = reviewedInstallationFailed(retryModel) ||
    (failedRun?.failure_code === "CAPABILITY_UNSUPPORTED" && failedRun.retry_evidence?.basis === "request_not_submitted");
  const missingRetryTarget = props.office && props.task.state === "failed" && !props.task.binding_id &&
    props.task.kind !== "verify" && !isDeterministicIntegration(props.task);
  const retryUnavailable = missingRetryTarget || (!!retryId && (retryBindingUnavailable(retryModel) ||
    (!needsInstallationCheck && reviewedTaskUnsupported(retryModel, props.task.kind))));
  const retryModelId = useId();
  const { clientVersion, reconnects, pendingAction, beginControl: acquire, endControl } = usePendingTaskControl(props.task.id);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const activeCheck = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => activeCheck.current?.abort(), [props.task.id, props.task.attempt_count]);
  const draftSource = JSON.stringify([clientVersion, reconnects, failedRun?.id ?? props.task.id]);
  const checkSource = JSON.stringify([draftSource, props.task.id, props.task.attempt_count, props.task.kind,
    props.mission.policy.full_access, props.mission.policy.allow_network]);
  const [sessionCheck, setSessionCheck] = useState<{
    source: string; model: OfficeBinding; error: MissionUiError | null;
  } | null>(null);
  const connectionFailure = !!codexReason || ["AUTH_REQUIRED", "MODEL_UNAVAILABLE", "CAPABILITY_UNSUPPORTED", "PROVIDER_UNAVAILABLE"]
    .includes(failedRun?.failure_code ?? "");
  const checkEligible = connectionFailure && !needsInstallationCheck && !retryUnavailable &&
    !!retryId && !!retryModel && reviewedCodexSubscription(retryModel);
  const canCheck = checkEligible && !choosingRetry;
  const checked = checkEligible && sessionCheck?.source === checkSource && sessionCheck.model === retryModel
    ? sessionCheck : null;
  const busy = pendingAction !== null || openingDraft === draftSource;
  // Board cards already show the reset time. In details keep one model control next to the time.
  const quotaNotice = props.showQuotaNotice && waitingForQuota(props.task);
  const offerModel = controls.reassign.visible && !props.modelOnly;
  const [failure, setFailure] = useState<{
    error: MissionUiError;
    action: "cancel" | "retry";
    labelKey: string;
    guard: TaskActionGuard;
    sessionModel?: OfficeBinding;
  } | null>(null);
  // 충돌 뒤 재동기화 안내는 유지한다. 그 외 오류와 로그인 후 재시도는 원래 실행에만 해당한다.
  const staleRetry = useMissionStore(state => {
    if (!failure || failure.error.action === "resync") return false;
    if (failure.sessionModel && failure.sessionModel !== retryModel) return true;
    if (!taskActionGuardHolds(state, failure.guard)) return true;
    if (failure.error.action !== "retry" && failure.error.action !== "login") return false;
    return failure.action === "cancel" ? !controls.cancel.visible : !controls.retry.visible || controls.retry.disabled;
  });
  // A retry can discover a new collision before the daemon creates another run.
  const workspaceError = !staleRetry && failure?.action === "retry" ? retryPathError(failure.error) : undefined;
  // Keep the diagnosis attached to the exact settings that were checked. Opening
  // the picker hides the check button, but should not discard the reason for it.
  // Never carry a historical rejection across an account or model edit, or
  // override a newer check (including a successful one).
  const savedIssue = !failure && !checked && checkEligible && sessionBinding &&
    failedRun?.attempt === props.task.attempt_count && matchesReviewedSession(retryModel, sessionBinding, props.task.kind)
    ? diagnosis : null;
  const retryIssue = !staleRetry && failure?.action === "retry" && failure.sessionModel
    ? failure.error : checked?.error ?? savedIssue;
  const retrySession = choosingRetry && !props.reviewingRetry && retryModel && retryIssue &&
    (retryIssue.reasonCode === "codex_effort" || retryIssue.reasonCode === "codex_model")
    ? { model: retryModel, error: retryIssue } : undefined;
  const collision = retryPathConflict(workspaceError, planSetupFailure);
  const retryLabel = collision ? "missions.detail.actionRetryAfterMove" : "missions.detail.actionRetry";
  const reassignLabel = collision ? "missions.detail.actionReassignAfterMove"
    : savedIssue?.reasonCode === "codex_effort" && controls.reassign.action === "retry"
      ? "missions.decision.failure.compareEffort" : controls.reassign.labelKey;
  /** 확인창을 열 때 본 동작과 대상을 함께 보존한다. */
  const [pendingCancel, setPendingCancel] = useState<{ guard: TaskActionGuard; labelKey: string; thenModel?: boolean; targetId?: string } | null>(null);
  // 중단이 끝나면 모델 선택으로 잇는다. 그사이 새 시도가 시작됐으면 지난 요청이므로 열지 않는다.
  const [switchAttempt, setSwitchAttempt] = useState<number | null>(null);
  const switching = switchAttempt === props.task.attempt_count;
  // 멈추기 전에 고른 연결. 목록이 바뀌는 중이면 비어 있고, 그때 확인하면 중단한 뒤에 고른다.
  const switchCatalog = useBindingCatalog(pendingCancel?.thenModel ? props.mission.policy.allowed_binding_ids : []);
  const targets = switchTargets(switchCatalog.models, props.task, failedRun?.binding_snapshot?.id ?? props.task.binding_id);
  const switchTarget = targets?.find(item => item.id === pendingCancel?.targetId);
  const planned = useTaskSwitches(all => all[props.task.id]);
  useLayoutEffect(() => {
    if (props.modelOnly) setPendingCancel(null);
  }, [props.modelOnly]);
  useLayoutEffect(() => {
    setFailure(null);
    setPendingCancel(null);
    setSwitchAttempt(null);
    setOpeningDraft(null);
  }, [clientVersion, reconnects, props.task.id]);
  const confirmId = useId();
  const pickerId = useId();
  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const switchTrigger = useRef<HTMLButtonElement>(null);
  const canReassign = controls.reassign.visible && !controls.reassign.disabled;
  useEffect(() => {
    if (!switching || !canReassign) return;
    if (!props.pickerOpen) return props.onPickerOpenChange(true);
    setSwitchAttempt(null);
    // 기다리는 동안 다른 곳으로 옮긴 초점은 빼앗지 않는다.
    const active = document.activeElement;
    if (active === document.body || active?.matches(".mission-detail-title")) document.getElementById(pickerId)?.focus();
  }, [switching, canReassign, props.pickerOpen]);
  const captureGuard = () => selectTaskActionGuard(useMissionStore.getState(), props.task);
  useEffect(() => {
    if (!planned?.error) return;
    dropTaskSwitch(props.task.id);
    if (props.task.state !== "cancelled" || props.task.attempt_count !== planned.attempt) return;
    const error = withSessionEffort(t, missionError(t, planned.error, props.mission.id), planned.target.effort);
    // 여기서 다시 시도하면 고른 연결이 아니라 전에 쓰던 연결로 시작한다.
    setFailure({ action: "retry", guard: captureGuard(), labelKey: "missions.cliSwitch.action",
      error: withSupportedActions(error, ["resync", "open_settings", "change_model"]) });
  }, [planned]);
  const dependentCount = useDependentCount(props.mission.id, props.task.id);

  const dismissCancel = () => {
    setPendingCancel(null);
    const trigger = pendingCancel?.thenModel ? switchTrigger.current : cancelTrigger.current;
    if (trigger && !trigger.matches(":disabled")) {
      trigger.focus();
    } else {
      props.onFocusTask();
    }
  };

  const beginControl = (action: "retry" | "cancel" | "model" | "check") => {
    if (!acquire(action)) return false;
    if (action !== "check" || failure?.error.reasonCode?.startsWith("codex_")) setFailure(null);
    setSessionCheck(null);
    return true;
  };

  // Read only. Never go through task.control, even when a check fails or is retried.
  const checkOnly = async () => {
    const client = getMissionClient();
    const connected = missionReadGuard(client);
    if (!client || !connected() || !canCheck || !retryModel || !beginControl("check")) return;
    const guard = captureGuard();
    let edited = false;
    const unsubscribe = subscribeBindingEdits(id => { if (id === retryModel.id) edited = true; });
    const current = () => {
      const state = useMissionStore.getState();
      const policy = state.missions[props.mission.id]?.policy;
      return !edited && connected() && taskActionGuardHolds(state, guard) && !!policy &&
        policy.allow_network === props.mission.policy.allow_network && policy.full_access === props.mission.policy.full_access;
    };
    try {
      const binding = (await client.bindingList()).bindings.find(item => item.id === retryModel.id);
      if (!current()) return;
      if (!binding || !matchesReviewedSession(retryModel, binding, props.task.kind) || !usesCodexLogin(binding)) {
        notifyBindingEdited(client, retryModel.id);
        return;
      }
      await checkCodexSession(client, binding, [props.task.kind], props.mission.policy);
      if (current()) setSessionCheck({ source: checkSource, model: retryModel, error: null });
    } catch (cause) {
      if (!current()) return;
      const error = withSessionEffort(t, missionError(t, cause), retryModel.effort);
      if (error.reasonCode === "binding_revision_changed" || cause instanceof StaleActionError) {
        notifyBindingEdited(client, retryModel.id);
        return;
      }
      setSessionCheck({ source: checkSource, model: retryModel, error });
    } finally {
      unsubscribe();
      endControl();
    }
  };

  /** next: 중단한 뒤 이어서 쓸 연결. "choose"면 멈춘 다음 고르는 창을 연다. */
  const control = async (action: "cancel" | "retry", guard: TaskActionGuard, next?: OfficeBinding | "choose") => {
    if (action === "retry" && retryUnavailable) return;
    if (!beginControl(action)) return;
    setSwitchAttempt(next === "choose" ? guard.attemptCount : null);
    const watchStop = next && next !== "choose" ? restartWhenStopped(props.task, next) : undefined;
    const client = getMissionClient();
    const connected = missionReadGuard(client);
    const reviewed = action === "retry" ? retryModel : undefined;
    let edited = false;
    let connectionTurnedOff = false;
    const stopWatching = reviewed && subscribeBindingEdits(id => {
      if (id === reviewed.id) edited = true;
    });
    try {
      if (!client) throw new Error(t("missions.sync.noClient"));
      if (!connected()) return;
      if (action === "retry" && needsInstallationCheck) {
        const bindingId = reviewed?.id ?? failedRun?.binding_snapshot?.id;
        if (!bindingId) throw new Error(t("missions.compatibility.recheckMissing"));
        // Retry only the local installation check. Never replay a task mutation on a timeout.
        const limit = props.office && reviewed && failedRun?.retry_evidence?.basis === "request_not_submitted" ? 3 : 1;
        const check = new AbortController();
        if (limit > 1) activeCheck.current = check;
        for (let attempt = 1; attempt <= limit; attempt++) {
          if (attempt > 1) await new Promise(resolve => setTimeout(resolve, 500 * (attempt - 1)));
          if (check.signal.aborted || !connected()) return;
          if (reviewed && (limit > 1 || reviewedInstallationFailed(reviewed))) {
            if (edited || !taskActionGuardHolds(useMissionStore.getState(), guard)) throw new StaleActionError();
            const current = (await client.bindingList()).bindings.find(binding => binding.id === bindingId);
            if (check.signal.aborted || !connected()) return;
            if (edited || !taskActionGuardHolds(useMissionStore.getState(), guard)) throw new StaleActionError();
            if (!current || !matchesReviewedBinding(reviewed, current)) {
              connectionTurnedOff = current?.enabled === false;
              notifyBindingEdited(client, bindingId);
              throw new StaleActionError();
            }
          }
          if (limit > 1) setProbeAttempt(attempt);
          const result = await client.bindingProbe({ binding_id: bindingId });
          if (check.signal.aborted || !connected()) return;
          if (result.installation !== "verified") {
            if (attempt < limit && (result.installation === "timed_out" || result.installation === "failed")) continue;
            throw new Error(t(`missions.settings.probeStatus.${result.installation}`));
          }
          if (!bindingSupportsTask(result.binding, props.task.kind)) {
            throw new Error(t("missions.compatibility.recheckUnsupported"));
          }
          if (limit > 1) setProbeAttempt(0);
          break;
        }
        // Probe persists fresh daemon-owned evidence. Retry still checks that
        // this is the same failed task and uses the latest mission revision.
        await useMissionStore.getState().syncMission(props.mission.id);
        if (!connected() || check.signal.aborted) return;
        // syncMission은 조회 실패도 정상 반환한다. 이전 실행 정보로 재시도하지 않는다.
        if (!hasCurrentTaskSnapshot(props.mission.id)) {
          setFailure({
            action, guard, labelKey: "missions.detail.actionRetry",
            error: { code: null, reasonCode: null, detail: null, action: "resync",
              message: t("missions.compatibility.recheckSyncRequired") },
          });
          return;
        }
      }
      const result = await mutateWithResync(props.mission.id, async (latest) => {
        // Mission revisions do not track edits to a connection. Pin the freshly checked
        // revision on the retry itself, including after a mission revision conflict.
        let revision: string | undefined;
        if (reviewed) {
          const current = (await client.bindingList()).bindings.find(binding => binding.id === reviewed.id);
          if (!connected()) throw new StaleActionError();
          if (edited || !current || !matchesReviewedBinding(reviewed, current, props.task.kind)) {
            connectionTurnedOff = current?.enabled === false;
            if (!edited) notifyBindingEdited(client, reviewed.id);
            throw new StaleActionError();
          }
          revision = current.revision;
          if (usesCodexLogin(current)) {
            if (!taskActionGuardHolds(useMissionStore.getState(), guard)) throw new StaleActionError();
            await checkCodexSession(client, current, [props.task.kind], latest.policy);
            if (edited || !connected()) throw new StaleActionError();
          }
        }
        // 누른 순간과 할 일 상태·배정·실행·시도 수가 달라졌으면 보내지 않는다(재동기화 뒤 재전송 포함).
        const state = useMissionStore.getState();
        if (!connected() || isFinishedMissionState(latest.state) || !taskActionGuardHolds(state, guard)) throw new StaleActionError();
        if (action === "retry" && needsInstallationCheck && !hasCurrentTaskSnapshot(latest.id)) throw new StaleActionError();
        return client.missionTaskControl({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          task_id: props.task.id,
          action,
          binding_id: reviewed?.id ?? null,
          ...(revision !== undefined && { expected_binding_revision: revision }),
        });
      }, connected);
      if (connected()) {
        await syncMissionFromHint(props.mission.id, result.event_seq);
      }
    } catch (cause) {
      if (client && !connected()) return;
      if (action === "cancel") {
        setSwitchAttempt(null);
        dropTaskSwitch(props.task.id);
      }
      const labelKey = action === "cancel" ? controls.cancel.labelKey : retryLabel;
      const error = withSessionEffort(t, missionError(t, cause, props.mission.id), reviewed?.effort);
      if (reviewed && client && error.reasonCode === "binding_revision_changed") notifyBindingEdited(client, reviewed.id);
      setFailure({ sessionModel: error.reasonCode?.startsWith("codex_") ? reviewed : undefined,
        error: edited && (cause instanceof StaleActionError || error.reasonCode === "binding_revision_changed")
        ? { ...error, action: null, message: t(connectionTurnedOff ? "missions.detail.connectionTurnedOff"
            : "missions.detail.retryModelChanged") } : error, action, labelKey, guard });
    } finally {
      activeCheck.current = null;
      setProbeAttempt(0);
      stopWatching?.();
      endControl();
      watchStop?.();
    }
  };

  // 같은 이유는 한 번만 보여 준다(다시 시도·모델 변경이 같은 이유로 막힌 경우).
  const explainModel = offerModel && controls.reassign.disabled &&
    controls.reassign.reason?.key === "missions.detail.disabled.running" && !controls.retry.visible;
  const reasons: DisabledReason[] = [];
  for (const [visible, reason] of [
    [controls.retry.visible, controls.retry.reason],
    [controls.reassign.visible, controls.reassign.reason],
  ] as const) {
    if (visible && reason && !reasons.some((existing) => existing.key === reason.key)) reasons.push(reason);
  }

  const previousCli = failedCli && (choosingRetry || (retryModel &&
    ["changed", "shared"].includes(retryAuthStatus(failedCli, retryId, retryModel))));
  const failedSettings = failedCli && <button type="button" disabled={busy} onClick={() => {
    // The failed attempt may have used a fallback. Keep its settings in the attempt details.
    useWorkbenchStore.getState().openSettings("missions", failedCli.id, {
      missionId: props.mission.id, taskId: props.task.id,
    });
  }}>{t("missions.create.openSettings")}</button>;
  const foldFailedSettings = previousCli || canCheck;
  const openRetrySettings = () => {
    if (!retryId) return props.onOpenSettings();
    useWorkbenchStore.getState().openSettings("missions", retryId, {
      missionId: props.mission.id, taskId: props.task.id, retryAttempt: props.task.attempt_count,
    });
  };
  const quickRetry = controls.retry.visible && !controls.retry.disabled && !retryUnavailable && !choosingRetry;
  const retryButtonText = t(needsInstallationCheck
    ? (pendingAction === "retry" ? "missions.compatibility.rechecking" : "missions.compatibility.recheckRetry")
    : codexReason && canCheck ? "missions.codexSession.retry" : retryLabel);
  const quickModel = offerModel && !controls.reassign.disabled;
  const quickCancel = controls.cancel.visible && !props.modelOnly;
  const retryTask = () => {
    props.onFocusTask();
    void control("retry", captureGuard());
  };
  const retryButton = controls.retry.visible && !choosingRetry && !(props.recoveryOnly && retryUnavailable) ? (
    <button type="button" disabled={busy || controls.retry.disabled || retryUnavailable}
      className={props.office ? "office-retry-now" : undefined}
      aria-describedby={retryId ? retryModelId : undefined}
      onClick={retryTask} data-testid="task-retry">
      {props.office && <span aria-hidden="true">↻</span>}
      {props.office && !collision && !(codexReason && canCheck)
        ? t(pendingAction === "retry" ? "missions.detail.retryPending" : "missions.office.retryNow",
          { n: props.task.ordinal + 1 }) : retryButtonText}
      {props.office && needsInstallationCheck && (pendingAction !== "retry" || probeAttempt > 0) && <small>{probeAttempt
        ? t("missions.office.probeAttempt", { n: probeAttempt }) : t("missions.office.probeFirst")}</small>}
    </button>
  ) : null;
  const toggleCancel = () => {
    if (pendingCancel) dismissCancel();
    else setPendingCancel({ guard: captureGuard(), labelKey: controls.cancel.labelKey });
  };
  const toggleSwitch = () => {
    if (pendingCancel?.thenModel) dismissCancel();
    else setPendingCancel({ guard: captureGuard(), labelKey: controls.cancel.labelKey, thenModel: true });
  };
  return (
    <div className="mission-task-actions">
      {props.instructionButton}
      {props.office && retryButton}
      {props.quickHost && !props.modelOnly && !pendingCancel && !props.pickerOpen && (quickRetry || quickModel || quickCancel) &&
        createPortal(<details className="office-quick" key={props.task.id + ":" + props.task.attempt_count}>
          <summary>{t("missions.office.quick", { n: props.task.ordinal + 1 })}</summary>
          <div className="office-controls" onClick={event => {
            if ((event.target as Element).closest("button")) event.currentTarget.closest("details")!.open = false;
          }}>
            {quickRetry && <button type="button" disabled={busy} onClick={retryTask}>
              {retryButtonText}{retryModel?.model_id && " · " + retryModel.model_id}
            </button>}
            {quickModel && <button type="button" disabled={busy} onClick={() => {
              props.onFocusTask();
              props.onPickerOpenChange(true);
            }}>{t(controls.reassign.action === "reassign" ? "missions.office.assign" : reassignLabel)}</button>}
            {quickCancel && <button type="button" className="danger" disabled={busy} aria-haspopup="dialog"
              onClick={toggleCancel}>{t(controls.cancel.labelKey)}</button>}
          </div>
        </details>, props.quickHost)}
      {quotaNotice && <RateLimitNotice task={props.task}
        onChangeModel={offerModel ? () => props.onPickerOpenChange(!props.pickerOpen) : undefined}
        disabled={busy || controls.reassign.disabled} pickerId={pickerId} expanded={props.pickerOpen} />}
      {pendingAction === "retry" && !needsInstallationCheck && (
        <span role="status">{t("missions.detail.retryPending")}</span>
      )}
      {pendingAction === "cancel" && (
        <span role="status">{t(controls.hasLiveRun ? "missions.control.cancelPending" : "missions.detail.cancelPending")}</span>
      )}
      {switching && controls.hasLiveRun && <span role="status">{t("missions.cliSwitch.next")}</span>}
      {planned && !planned.error && pendingAction !== "retry" && <span role="status" data-testid="switch-planned">
        {t("missions.cliSwitch.restart", { model: modelText(planned.target) })}{" "}
        <button type="button" className="link" onClick={() => {
          dropTaskSwitch(props.task.id);
          props.onFocusTask();
        }}>{t("missions.cliSwitch.keepStopped")}</button>
      </span>}
      {failedCli && failedCli.runtime !== "fake" && (
        <StatusNotice
          key={failedRun?.id}
          testId="cli-failure"
          line={<>
            {previousCli || checked
              ? t("missions.codexSession.previous", { cli: CLI_KIND_LABELS[failedCli.runtime], model: failedCli.model_id })
              : codexReason ?? t("missions.notice.cliFailed", { cli: CLI_KIND_LABELS[failedCli.runtime] })}
            {failedRun?.retry_evidence?.basis === "request_not_submitted" && <> · {t("missions.notice.cliNotSent")}</>}
          </>}
          actions={!foldFailedSettings && failedSettings}
          details={<>
            {(previousCli || checked) && codexReason && <p>{codexReason}</p>}
            {codexReason ? <p><code>{diagnosticText}</code></p> : <p>{t("missions.notice.cliCheck")}</p>}
            {failedCli.program && <code>{failedCli.program}</code>}
            {foldFailedSettings && failedSettings}
          </>}
        />
      )}
      {controls.requiredCancelled && !planned ? (
        <p data-testid="required-cancelled-notice">{t("missions.detail.requiredCancelled")}</p>
      ) : null}
      {controls.cancel.visible && !props.modelOnly && !props.recoveryOnly ? (
        <button
          ref={cancelTrigger}
          type="button"
          className="danger"
          disabled={busy}
          aria-haspopup="dialog"
          aria-expanded={pendingCancel !== null}
          aria-controls={pendingCancel ? confirmId : undefined}
          onClick={toggleCancel}
          data-testid="task-cancel"
        >
          {t(controls.cancel.labelKey)}
        </button>
      ) : null}
      {((collision !== "workspace" && (planSetupFailure === "missions.detail.planSetupFailed" ||
        (props.task.kind === "plan" && (planSetupFailure === "missions.detail.worktreeCreationFailed" ||
          planSetupFailure === "missions.error.reason.gitWorktreesCollision")) ||
        planSetupFailure === "missions.detail.planBaseUnavailable")) ||
        (!staleRetry && failure?.error.reasonCode === "planning_base_unavailable"
        && failure.guard.taskId === props.task.id && (props.task.state === "failed" || props.task.state === "cancelled")
        && failure.guard.attemptCount === props.task.attempt_count)) && (
        <button key={draftSource} type="button" data-testid="task-choose-repository" disabled={busy}
          onClick={event => {
            const button = event.currentTarget;
            const guard = captureGuard();
            const connected = missionReadGuard(getMissionClient());
            setOpeningDraft(draftSource);
            // 관리 패널만 닫거나 같은 탭에서 다른 할 일로 이동해도 늦은 목표가 작성 화면을 열지 않는다.
            void openNewMissionFrom(props.mission, "choose-repository", () =>
              button.isConnected && connected() && taskActionGuardHolds(useMissionStore.getState(), guard)
            ).finally(() => setOpeningDraft(current => current === draftSource ? null : current));
          }}>
          {t("missions.detail.chooseRepository")}
        </button>
      )}
      {retryId && !choosingRetry && <span className="muted mission-retry-model" id={retryModelId} data-testid="task-retry-model">
        <RetryModel mission={props.mission} task={props.task} saved={retryModel} previous={failedRun?.binding_snapshot}
          catalog={catalog} busy={busy} effortRejected={retryIssue?.reasonCode === "codex_effort"} />
      </span>}
      {canCheck && <button type="button" className="link" data-testid="task-check-session" disabled={busy}
        aria-describedby={retryModelId} aria-live="polite" onClick={() => void checkOnly()}>
        {t(pendingAction === "check" ? "missions.codexSession.checking" : "missions.codexSession.checkOnly")}
      </button>}
      {canCheck && checked && (checked.error
        ? <MissionErrorNotice error={withSupportedActions(checked.error,
            ["open_settings", ...(offerModel && !controls.reassign.disabled ? ["change_model" as const] : [])])}
            heading={t("missions.codexSession.failed", { model: checked.model.model_id })}
            actionText={checked.error.reasonCode === "codex_effort" ? t("missions.decision.failure.compareEffort") : undefined}
            onAction={action => {
              if (action === "open_settings") openRetrySettings();
              if (action === "change_model") props.onPickerOpenChange(true);
            }} />
        : <span role="status" data-testid="session-verified">{t("missions.codexSession.ready", { model: checked.model.model_id })}</span>)}
      {props.office && retryUnavailable && !choosingRetry && offerModel && !controls.reassign.disabled &&
        (missingRetryTarget || retryModel || catalog.models) &&
        <span role="status">{t("missions.office.chooseRetry")}</span>}
      {!props.office && retryButton}
      {offerModel && !quotaNotice && !explainModel ? (
        <button
          type="button"
          disabled={busy || controls.reassign.disabled}
          className={props.recoveryOnly && retryUnavailable ? "primary" : undefined}
          aria-expanded={props.pickerOpen}
          aria-controls={props.pickerOpen ? pickerId : undefined}
          onClick={() => props.onPickerOpenChange(!props.pickerOpen)}
          data-testid="task-reassign"
        >
          {t(props.office && controls.reassign.action === "reassign" ? "missions.office.assign" : reassignLabel)}
        </button>
      ) : null}
      {explainModel && controls.cancel.visible && taskRunsInPhase(props.task, props.mission) && !props.recoveryOnly && <button ref={switchTrigger} type="button"
        disabled={busy || switching} aria-haspopup="dialog" aria-expanded={!!pendingCancel?.thenModel}
        aria-controls={pendingCancel?.thenModel ? confirmId : undefined} onClick={toggleSwitch} data-testid="task-switch-model">
        {t("missions.cliSwitch.action")}
      </button>}
      {reasons.map((reason) => (
        <p key={reason.key} className="mission-disabled-reason" data-testid="task-disabled-reason"
          data-model-note={explainModel || undefined}>
          {t(explainModel ? "missions.detail.modelAfterStop" : reason.key)}
          {reason.askLead && props.onOpenLead ? (
            <button type="button" className="link" onClick={props.onOpenLead} data-testid="task-ask-lead">
              {t("missions.detail.askLeadReplan")}
            </button>
          ) : null}
        </p>
      ))}
      {pendingCancel && controls.cancel.visible && !props.modelOnly ? (
        <div
          id={confirmId}
          className="mission-inline-confirm"
          role="alertdialog"
          aria-modal={false}
          aria-labelledby={`${confirmId}-title`}
          aria-describedby={props.task.required && !switchTarget ? `${confirmId}-impact ${confirmId}-required` : `${confirmId}-impact`}
          data-testid="task-cancel-confirm"
          onKeyDown={(event) => {
            if (event.key === "Tab") return cyclePanelTab(event);
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            dismissCancel();
          }}
        >
          <h4 id={`${confirmId}-title`}>{t(pendingCancel.labelKey)} · {props.task.title}</h4>
          {pendingCancel.thenModel && <SwitchTarget targets={targets} value={switchTarget?.id ?? ""} onOpenSettings={props.onOpenSettings}
            onChange={targetId => setPendingCancel({ ...pendingCancel, targetId })} />}
          <p id={`${confirmId}-impact`} aria-live="polite">
            {pendingCancel.thenModel && <>{switchTarget ? t("missions.cliSwitch.restart", { model: modelText(switchTarget) })
              : t("missions.cliSwitch.next")} {t("missions.cliSwitch.fresh")} </>}
            {dependentCount > 0
              ? t("missions.detail.actionCancelConfirm", { count: dependentCount })
              : t("missions.detail.actionCancelConfirmPlain")}
          </p>
          {props.task.required && !switchTarget ? <p id={`${confirmId}-required`}>{t("missions.detail.requiredCancelled")}</p> : null}
          <button
            type="button"
            className="danger"
            onClick={() => {
              setPendingCancel(null);
              props.onFocusTask();
              void control("cancel", pendingCancel.guard, pendingCancel.thenModel ? switchTarget ?? "choose" : undefined);
            }}
          >
            {t("missions.common.ok")}
          </button>
          <button type="button" autoFocus onClick={dismissCancel}>
            {t("missions.common.cancel")}
          </button>
        </div>
      ) : null}
      {props.pickerOpen ? (
        <ModelReassignPicker
          key={props.office ? controls.reassign.action : undefined}
          office={props.office}
          reviewingRetry={props.reviewingRetry}
          fromQueueChat={props.fromQueueChat}
          id={pickerId}
          mission={props.mission}
          task={props.task}
          action={controls.reassign.action}
          retrySession={retrySession}
          pathConflict={collision}
          workspaceError={workspaceError}
          onWorkspaceCollision={(error, guard) => setFailure({ error, guard, action: "retry", labelKey: reassignLabel })}
          onOpenSettings={retryGuard => {
            if (!retryGuard) return props.onOpenSettings();
            // 보드와 상세 모두 선택기를 열었던 실패 시도로만 새 연결을 가져온다.
            useWorkbenchStore.getState().openSettings("missions", undefined, {
              missionId: props.mission.id, taskId: props.task.id, retryGuard,
            });
          }}
          onPlanningBaseUnavailable={(error, guard) => {
            // The repository must be restored or replaced before any model can run.
            if (document.getElementById(pickerId)?.contains(document.activeElement)) props.onFocusTask();
            props.onPickerOpenChange(false);
            setFailure({ error, guard, action: "retry", labelKey: reassignLabel });
          }}
          taskControl={{ busy, begin: () => beginControl("model"), end: endControl }}
          onDone={() => {
            // 재배정 중 선택기에서 벗어난 사용자의 초점은 유지한다.
            if (document.activeElement?.id === pickerId) props.onFocusTask();
          }}
          onClose={() => props.onPickerOpenChange(false)}
        />
      ) : null}
      {failure && !staleRetry && failure.error !== retrySession?.error && !(props.pickerOpen && workspaceError) ? (
        <MissionErrorNotice
          heading={t("missions.detail.controlFailed", { task: props.task.title, action: t(failure.labelKey) })}
          actionText={failure.error.reasonCode === "codex_effort" ? t("missions.decision.failure.compareEffort") : undefined}
          actionContext={failure.action === "cancel" ? `${props.task.title} · ${t(failure.labelKey)}` : props.task.title}
          error={withSupportedActions(failure.error, ["resync", "retry", "open_settings", ...(controls.reassign.visible && !controls.reassign.disabled ? ["change_model" as const] : [])])}
          onRetry={() => {
            // 재시도하면 오류 단추가 사라져도 상세 화면에서 Escape로 돌아갈 수 있게 한다.
            props.onFocusTask();
            void control(failure.action, failure.guard);
          }}
          onAction={(action) => {
            if (action === "resync") {
              const connected = missionReadGuard(getMissionClient());
              props.onFocusTask();
              void useMissionStore.getState().syncMission(props.mission.id).then(() => {
                if (connected() && hasCurrentTaskSnapshot(props.mission.id)) {
                  setFailure(current => current === failure ? null : current);
                }
              });
            }
            else if (action === "open_settings" && failure.error.reasonCode?.startsWith("codex_")) openRetrySettings();
            else if (action === "open_settings") props.onOpenSettings();
            else if (action === "change_model") props.onPickerOpenChange(true);
          }}
        />
      ) : null}
    </div>
  );
}

/** 이 task에 의존하는(아직 끝나지 않은) task 수 — cancel 확인 문구용(05 §8). */
function useDependentCount(missionId: string, taskId: string): number {
  return useMissionStore((s) => {
    let count = 0;
    for (const task of Object.values(s.tasks)) {
      if (task.mission_id !== missionId) continue;
      if (task.id === taskId) continue;
      if (TERMINAL_TASK_STATES.has(task.state)) continue;
      if (task.depends_on.includes(taskId)) count += 1;
    }
    return count;
  });
}

/**
 * `이 담당에게 추가 지시` 입력창 — 수신자(task명·모델)가 고정되고 draft도
 * Lead composer와 분리된다(05 §4).
 */
function TaskComposer(props: { mission: Mission; task: Task; model: string | null; timing: string;
  assigned?: OfficeBinding; revealComposer?: boolean; deliveryTarget?: DeliveryTarget; onOpenInstructions?: OpenTaskInstructions }): JSX.Element {
  const { t } = useI18n();
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const next = props.assigned;
  const allowed = messageTargetAcceptsInput(props.mission, props.task);
  const needsModel = allowed && !props.task.active_run_id && !!teamBindingId(props.task, props.mission.role_bindings);
  const model = needsModel ? nextModelText(t, next) : props.model;
  const name = `#${props.task.ordinal + 1} · ${props.task.title}`;
  return <TaskInstructionStatus mission={props.mission} task={props.task} name={name} offline={offline}
    revealComposer={props.revealComposer} deliveryTarget={props.deliveryTarget} onOpenInstructions={props.onOpenInstructions}>
    <MessageComposer mission={props.mission} task={props.task} assigned={next} showEmptyDraftNotice disconnected={offline}
      deliveryHint={props.timing}
      recipient={t("missions.detail.instructRecipient", { task: name, model: model || t("missions.detail.noModel") })}
      placeholder={t("missions.detail.instructPlaceholder")} />
  </TaskInstructionStatus>;
}
