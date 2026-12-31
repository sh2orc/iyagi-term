/**
 * 모델 재배정 선택기 — RunDetail과 DecisionPanel(실패 결정)이 같이 쓴다.
 *
 * - 목록: 활성 + 작업 정책이 허용한 모델 연결만. 이 할 일 종류를 지원하지 않는
 *   연결은 비활성 + 이유(툴팁). 동의는 연결당 한 번이라 버전이 달라졌다는 이유로
 *   막지 않는다(11 §3.4 — 버전이 바뀌면 설정에서 `지금 확인`을 다시 누른다).
 * - 재시도와 오피스 배정은 선택 후 별도 확정한다. action=retry는 모델 변경과 재시도 승인을
 *   한 CAS로, action=reassign은 배정만 저장한다(시작은 예약 검사가 한다).
 * - 선택기를 연 순간의 할 일 전제(상태·배정·실행·시도 수)를 기억해 두고, 전송과
 *   재동기화 뒤 재전송 모두 그 전제가 그대로일 때만 보낸다(아니면 StaleActionError).
 * - 전송은 mutateWithResync, 오류는 MissionErrorNotice.
 */

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import type { Binding } from "../../generated/Binding";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { MutationResult } from "../../generated/MutationResult";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { modelEfforts } from "../codexModels";
import { useObservedUsage } from "../subscriptions/observedUsage";
import { useLivenessNow } from "./lastOutput";
import { recommendModel } from "./modelRecommendation";
import { bindingSupportsRole, canAssignTask, installationCheckFailed, sameBindingSelection, validResourcePolicy } from "./bindingSupport";
import { sameModelVersion, sameLaunchSettings, sameCostAndResources, effortVariants, isFailureAlternative } from "./retryBindings";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { microsToDollars } from "./costs";
import { retryResourceChanges, useRetryCostHint } from "./RetryModel";
import { MissionErrorNotice, missionError, retryPathConflict, retryPathError, StaleActionError, type MissionUiError } from "./errors";
import { blockedByBinding, canAssignBeforeDispatch, isDeterministicIntegration } from "./executionKind";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { mutateWithResync } from "./mutation";
import { checkCodexSession, usesCodexLogin, withSessionEffort } from "./codexSession";
import { assignmentKey, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { requiredRepairOwner } from "./RequiredRepairNotice";
import { currentFailedRun, isReturnedQuestion, matchesFailureDecision, selectPrimaryRun, selectTaskActionGuard, taskActionGuardHolds, type TaskActionGuard } from "./selectors";
import { syncMissionFromHint, useMissionStore, type MissionStoreState } from "./store";
import { blockedReasonLabel, distinctBindingNames, explicitEffort, matchesModelTerm, modelText, roleLabel, runModelText, runtimeNames } from "./labels";
import { useMissionUiStore } from "./uiStore";
import { matchesReviewedSession, notifyBindingEdited, retryRouteChanges, sameAuthSettings, subscribeBindingCatalog } from "./usePendingBinding";
import { newRequestId } from "./viewUtils";

export type ReassignAction = "retry" | "reassign";

function isTransientRequestError(error: MissionUiError | null | undefined) {
  return error?.action === "retry" && (error.code === "INTERNAL" || error.code === "PROVIDER_UNAVAILABLE");
}

function rejectsBinding(error: MissionUiError | undefined) {
  return error?.action === "change_model" || error?.action === "login";
}

// 자동 갱신으로 다른 연결이 추가돼도 같은 설정으로 거절된 연결을 다시 추천하지 않는다.
function retainedRejections(errors: Map<Binding, MissionUiError>, bindings: Binding[]) {
  if (!errors.size) return errors;
  const retained = new Map<Binding, MissionUiError>();
  const byId = new Map(bindings.map(binding => [binding.id, binding]));
  for (const [previous, failure] of errors) {
    const current = byId.get(previous.id);
    if (current && rejectsBinding(failure) && sameBindingSelection(previous, current)) {
      retained.set(current, failure);
    }
  }
  return retained;
}

// A returned question can only resume under the plan and candidate that produced it.
export function canAssignReply(mission: Mission, task: Task, question: Decision) {
  return question.state === "open" && question.mission_id === mission.id &&
    question.plan_revision === mission.plan_revision &&
    (!question.candidate_id || question.candidate_id === mission.candidate_id) &&
    !mission.archived_at && task.kind !== "verify" && !task.integration &&
    (mission.state === "running" || mission.state === "paused" ||
      (mission.state === "pausing" && mission.policy.allowed_binding_ids.some(id => id !== task.binding_id)));
}

function findTeamBlocker(mission: Mission, bindings: Binding[]) {
  for (const { role, primary_binding_id, fallback_binding_ids } of mission.role_bindings) {
    for (const id of [primary_binding_id, ...fallback_binding_ids]) {
      const binding = bindings.find(item => item.id === id);
      if (!binding || !bindingSupportsRole(binding, role)) return { binding, role, primary: id === primary_binding_id };
    }
  }
}

function taskSyncState(state: MissionStoreState, missionId: string): "ready" | "checking" | "required" {
  const sync = state.sync[missionId];
  // 모델 목록만 먼저 갱신되어도 이전 연결의 할 일로 허용·재시도하지 않는다.
  const source = sync?.snapshotConnection;
  if (source && (source.clientVersion !== getMissionClientVersion() ||
    source.reconnects !== useMissionConnectionStore.getState().reconnects)) return "required";
  if (sync?.loading) return "checking";
  return sync && (sync.hasSnapshot === false || sync.dirty || sync.error !== null ||
    sync.revision !== state.missions[missionId]?.revision) ? "required" : "ready";
}

// Approval, reassignment and answering must refer to the same blocked attempt.
function matchesBlockedAttempt(state: MissionStoreState, mission: Mission, task: Task, decision: Decision, bindingId: string) {
  const current = state.decisions[decision.id];
  const target = state.tasks[task.id];
  if (!current || current.kind !== "recovery" || current.state !== "open" || current.mission_id !== mission.id ||
    current.requesting_run_id !== decision.requesting_run_id || current.affected_task_ids.length !== 1 ||
    current.affected_task_ids[0] !== task.id || !current.options.some(o => o.id === "change_model") ||
    mission.archived_at || !["running", "paused", "pausing"].includes(mission.state) ||
    !target || target.mission_id !== mission.id || target.blocked_code !== task.blocked_code ||
    target.state !== "blocked" || !target.blocked_code?.startsWith("provider_blocked:") || target.active_run_id ||
    target.attempt_count !== task.attempt_count) return false;
  const run = selectPrimaryRun(state, target);
  return !!run && run.id === current.requesting_run_id && run.mission_id === mission.id && run.task_id === task.id &&
    run.state === "succeeded" && run.attempt === target.attempt_count && run.binding_snapshot?.id !== bindingId;
}

export function canChangeBlockedModel(state: MissionStoreState, mission: Mission, task: Task, decision: Decision, bindingId: string) {
  return mission.policy.allowed_binding_ids.includes(bindingId) &&
    matchesBlockedAttempt(state, mission, task, decision, bindingId);
}

// 실패 결정에서 바로 재시도하면 해당 결정도 종료된다. 재동기화 후 같은 실패인지 다시 확인한다.
export function canRetryFailureWithModel(state: MissionStoreState, mission: Mission, task: Task, decision: Decision, binding?: Binding) {
  const current = state.decisions[decision.id];
  if (!current || !matchesFailureDecision(current, mission, task, decision.requesting_run_id) || mission.archived_at ||
      !["running", "paused", "pausing"].includes(mission.state) || task.mission_id !== mission.id ||
      task.state !== "failed" || task.active_run_id || task.kind === "verify" || isDeterministicIntegration(task)) return false;
  const run = selectPrimaryRun(state, task);
  return !!run && run.id === current.requesting_run_id && run.mission_id === mission.id && run.task_id === task.id &&
    run.state === "failed" && run.attempt === task.attempt_count &&
    (!binding || isFailureAlternative(binding, task.binding_id, run.binding_snapshot)) &&
    (mission.state !== "pausing" || (binding
      ? mission.policy.allowed_binding_ids.includes(binding.id)
      : mission.policy.allowed_binding_ids.some(id => id !== task.binding_id || id === run.binding_snapshot?.id))) &&
    !requiredRepairOwner(state, task);
}

const interruptedActionLabels = {
  retry: "missions.detail.retryNotStarted",
  allow: "missions.detail.allowInterrupted",
  reassign: "missions.detail.reassignInterrupted",
} as const;

type PreviousAssignments = Map<string, Binding>;
function availableAssignments(bindings: Binding[], kind: Task["kind"], allowed?: string[]): PreviousAssignments {
  return new Map(bindings.filter(binding => binding.enabled && (!allowed || allowed.includes(binding.id)) &&
    canAssignTask(binding, kind)).map(binding => [binding.id, binding]));
}

type CatalogState =
  | { status: "loading" }
  | { status: "failed"; cause: unknown; beforeRefresh?: PreviousAssignments }
  | { status: "ready"; bindings: Binding[]; current: () => boolean; beforeRefresh?: PreviousAssignments };

export interface ModelReassignPickerProps {
  office?: boolean;
  fromQueueChat?: boolean;
  reviewingRetry?: boolean;
  /** Change only the next assignment while a completed run waits for an answer. */
  questionId?: string;
  failureDecision?: Decision;
  blockedDecision?: Decision;
  id?: string;
  mission: Mission;
  task: Task;
  action: ReassignAction;
  pathConflict?: ReturnType<typeof retryPathConflict>;
  workspaceError?: MissionUiError;
  retrySession?: { model: OfficeBinding; error: Pick<MissionUiError, "message" | "reasonCode"> };
  onWorkspaceCollision?: (error: MissionUiError, guard: TaskActionGuard) => void;
  taskControl?: { busy: boolean; begin: () => boolean; end: () => void };
  onOpenSettings?: (retryGuard?: TaskActionGuard) => void;
  onPlanningBaseUnavailable?: (error: MissionUiError, guard: TaskActionGuard) => void;
  onClose: () => void;
  onDone?: (bindingId: string) => void;
}

export function ModelReassignPicker(props: ModelReassignPickerProps): JSX.Element {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<CatalogState>({ status: "loading" });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [catalogChanged, setCatalogChanged] = useState(false);
  // 목록 재조회가 연속으로 실패해도 제출 전에 중단된 사실은 같은 할 일에 남긴다.
  const [interruptedAction, setInterruptedAction] = useState<keyof typeof interruptedActionLabels>();
  useEffect(() => setInterruptedAction(undefined), [props.mission.id, props.task.id, props.action]);
  const refreshHintId = useId();
  const beforeRefresh = useRef<PreviousAssignments | undefined>(undefined);
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cliRef = useRef<HTMLSelectElement>(null);
  const clearSearchRef = useRef<HTMLButtonElement>(null);
  const unavailableRef = useRef<HTMLDetailsElement>(null);
  const searchStatusId = useId();
  useEffect(() => {
    if (props.questionId || props.failureDecision || props.blockedDecision) pickerRef.current?.focus();
  }, [props.questionId, props.failureDecision?.id, props.blockedDecision?.id]);
  // 연 단추를 기억해 두고 취소하면 돌려준다 — 선택기가 사라지며 초점이 문서 맨 앞으로 빠졌다.
  // 열 때 초점을 옮기지는 않는다: RunDetail은 할 일이 바뀔 때 선택기를 한 번 그렸다 닫으므로 방금 누른 행의 초점을 빼앗는다.
  const [opener] = useState(() => document.activeElement);
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const previousRunId = props.blockedDecision?.requesting_run_id;
  const previousBinding = useMissionStore(s => previousRunId ? s.runs[previousRunId]?.binding_snapshot?.id : undefined);
  const failedRun = useMissionStore(s => {
    if (props.action !== "retry" || props.task.state !== "failed" || props.task.mission_id !== props.mission.id) return null;
    return currentFailedRun(props.task, selectPrimaryRun(s, props.task));
  });
  const failedBinding = failedRun?.binding_snapshot ?? null;
  const repeatsAuth = (binding: Binding) => failedRun?.failure_code === "AUTH_REQUIRED" &&
    !!failedBinding && sameAuthSettings(failedBinding, binding) === true;
  // The new task has no attempt yet. Only the exact retired predecessor can
  // explain its inherited assignment, even when several Builders ran in parallel.
  const repairHold = props.action === "reassign" && blockedByBinding(props.task) &&
    props.task.blocked_code === "binding_changed" && props.task.attempt_count === 0 &&
    !!props.task.replacement_of && props.task.mission_id === props.mission.id;
  const replacedRun = useMissionStore(state => {
    const task = props.task;
    if (!repairHold || !task.replacement_of || !task.binding_id) return null;
    const old = state.tasks[task.replacement_of];
    if (!old || old.state !== "superseded" || old.active_run_id || old.mission_id !== task.mission_id ||
        old.kind !== task.kind || old.role !== task.role || old.binding_id !== task.binding_id) return null;
    const run = selectPrimaryRun(state, old);
    return run?.state === "failed" && run.ended_at && run.attempt === old.attempt_count &&
      run.mission_id === task.mission_id && run.task_id === old.id && run.binding_snapshot?.id === task.binding_id
      ? run : null;
  });
  // 데몬의 연결 ID는 그대로 구분하되, 모델이 명시된 경우 다른 ID의 같은 실행 설정도 안내한다.
  const repeatsFailure = (binding: Binding) =>
    failedBinding != null && (failedBinding.id === binding.id || !!binding.model_id.trim()) &&
    sameLaunchSettings(binding, failedBinding);
  const titleId = useId();
  const scopeId = useId();
  const comparisonId = useId();
  const errorId = useId();
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const pendingErrorFocus = useRef<MissionUiError | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef<(() => boolean) | null>(null);
  // 선택기를 열 때가 아니라 실제 목록을 읽은 연결에 선택과 제출을 묶는다.
  const sessionCurrent = () => catalog.status === "ready" && catalog.current();
  const [selected, setSelected] = useState<Binding | null>(null);
  // Only an explicit row choice disambiguates a level. Preserve it across
  // effort comparisons, never across a different row or catalog snapshot.
  const [namedChoice, setNamedChoice] = useState<Binding>();
  const [selectionNotice, setSelectionNotice] = useState<"policy" | { removed: Binding } | { updatedId: string; cleared?: boolean }>();
  // 목록이 줄어든 뒤 검색어를 지워도 입력창과 키보드 초점을 유지한다.
  const [filters, setFilters] = useState<{ query: string; runtime?: Binding["runtime"]; effort?: string; keepSearch?: boolean }>();
  const { query = "", runtime, effort } = filters ?? {};
  const filteredBySetting = runtime !== undefined || effort !== undefined;
  useEffect(() => setFilters(undefined), [props.task.id, props.mission.id, props.action, clientVersion]);
  const [additionalExpanded, setAdditionalExpanded] = useState<boolean | null>(null);
  const [grant, setGrant] = useState<{ binding: Binding; revision: string; changed: boolean } | null>(null);
  useEffect(() => setGrant(null), [props.mission.id, props.task.id, props.action, clientVersion, reconnects, disconnected]);
  const addedButton = useRef<HTMLButtonElement>(null);
  const revealedGrant = useRef<typeof grant>(null);
  const awaitingPolicy = grant !== null && BigInt(props.mission.revision) < BigInt(grant.revision);
  const refreshing = useMissionStore(s => s.sync[props.mission.id]?.loading === true);
  const reconciledAssignment = props.action === "reassign" && props.task.state === "blocked" &&
    props.task.blocked_code === "outcome_unknown_ended" && !props.task.active_run_id;
  const recoveringBinding = reconciledAssignment || (props.action === "reassign" && blockedByBinding(props.task));
  const waitingAssignment = props.action === "reassign" && !props.task.active_run_id &&
    canAssignBeforeDispatch(props.task) &&
    props.task.kind !== "verify" && !isDeterministicIntegration(props.task);
  const manageBindings = props.action === "retry" || recoveringBinding || waitingAssignment ||
    !!props.questionId || !!props.blockedDecision;
  const taskSync = useMissionStore(s => manageBindings ? taskSyncState(s, props.mission.id) : "ready");
  // 정상적인 백그라운드 조회 중에는 기존 선택을 유지하고 제출을 막는다.
  const checking = taskSync === "checking";
  const needsSync = awaitingPolicy || taskSync === "required";
  const locked = busy || props.taskControl?.busy || checking || grant?.changed;
  const [pickerError, setPickerError] = useState<(MissionUiError & {
    requestBinding?: Binding; policyUpdate?: boolean; selectionChanged?: boolean;
  }) | null>(null);
  // 같은 ID의 연결도 새 목록에서는 설정이 다를 수 있으므로 현재 목록의 객체에만 오류를 연결한다.
  const [bindingErrors, setBindingErrors] = useState(() => new Map<Binding, MissionUiError>());
  useEffect(() => setBindingErrors(new Map()), [props.mission.id, props.task.id, props.action, clientVersion, reconnects, disconnected]);
  // Keep the actual error on the rejected connection. Siblings only share a sign-in hint.
  const loginFailures = props.action === "retry"
    ? [...bindingErrors].filter(([, failure]) => failure.action === "login") : [];
  const reusesAuth = (binding: Binding) =>
    repeatsAuth(binding) || loginFailures.some(([previous]) => sameAuthSettings(previous, binding));
  const selectBinding = (binding: Binding, keepNamedChoice = false) => {
    if (!keepNamedChoice) setNamedChoice(binding);
    setSelectionNotice(undefined);
    // 추가 허용 실패 후 기존 연결을 다시 선택하면 해당 연결의 복구 안내로 돌아간다.
    if (pickerError?.selectionChanged || (pickerError?.policyUpdate && bindingErrors.has(binding)) ||
      (pickerError?.requestBinding && pickerError.requestBinding !== binding)) {
      setPickerError(null);
    }
    setSelected(binding);
  };
  const origin = useMissionUiStore(s => s.perMission[props.mission.id]?.retryBindingHint);
  // 선택기를 연 순간(할 일이 바뀌면 그 순간)의 전제 — 사용자는 이 상태를 보고 모델을 바꾸기로 했다.
  const guardRef = useRef<TaskActionGuard | null>(null);
  if (guardRef.current === null || guardRef.current.taskId !== props.task.id) {
    guardRef.current = props.reviewingRetry && origin?.guard.taskId === props.task.id ? origin.guard : {
      ...selectTaskActionGuard(useMissionStore.getState(), props.task),
      ...(props.failureDecision && { failureDecisionId: props.failureDecision.id, requireFailureAlternative: true }),
    };
  }
  // 재시도 대상이나 한도 대기 시간이 바뀌면 기존 선택으로 제출할 수 없다.
  const guard = guardRef.current;
  const acceptsModel = (binding: Binding) => !guard.requireFailureAlternative ||
    isFailureAlternative(binding, props.task.binding_id, failedBinding);
  // 전체 목록에서 다시 고른 후보는 이 확인 화면에만 둔다. 취소하면 배정과 설정 출처를 그대로 둔다.
  const [choice, setChoice] = useState<{ origin: NonNullable<typeof origin>; hint: NonNullable<typeof origin> }>();
  const hint = props.reviewingRetry && choice && choice.origin === origin ? choice.hint : origin;
  const sameAttempt = useMissionStore(s => props.action === "retry" && hint?.guard.taskId === props.task.id &&
    taskActionGuardHolds(s, hint.guard));
  const fromSettings = sameAttempt && hint && catalog.status === "ready"
    ? catalog.bindings.find(binding => binding.id === hint.id && binding.revision === hint.revision &&
      canAssignTask(binding, props.task.kind)) : undefined;
  // While returning from settings, don't offer a one-click retry on a different connection.
  const [expandedHint, setExpandedHint] = useState<typeof hint>(undefined);
  const reviewing = props.reviewingRetry && (!hint || expandedHint !== hint);
  const browsing = props.reviewingRetry && !reviewing;
  const inlineRetry = props.action === "retry" && !props.office && !props.reviewingRetry;
  const confirmAssignment = !!props.fromQueueChat && props.action === "reassign";
  const trackSelection = props.office || inlineRetry || confirmAssignment;
  const confirmBeforeSubmit = trackSelection || repairHold;
  const canAddBindings = manageBindings && !props.mission.archived_at && ["running", "paused"].includes(props.mission.state);
  const eligibleConnection = (binding: Binding) => (!reviewing || binding === fromSettings) &&
    binding.enabled && binding.id !== previousBinding &&
    (!props.questionId || binding.id !== props.task.binding_id) &&
    acceptsModel(binding);
  const bindings = catalog.status === "ready" ? catalog.bindings.filter((binding) =>
    eligibleConnection(binding) && props.mission.policy.allowed_binding_ids.includes(binding.id)
  ) : [];
  // Keep a confirmed rejection on its exact settings while comparing other candidates.
  const session = props.action === "retry" && !needsSync && !disconnected && !catalogChanged &&
    !reviewing && !browsing && catalog.status === "ready" ? props.retrySession : undefined;
  // A failure decision excludes the failed model from selectable alternatives.
  // Keep it as evidence only, so its rejection can still guide the comparison.
  const checkedBinding = session && catalog.status === "ready" ? catalog.bindings.find(item =>
    item.id === session.model.id && props.mission.policy.allowed_binding_ids.includes(item.id) &&
    matchesReviewedSession(session.model, item, props.task.kind)) : undefined;
  const rejection = (binding: Binding) => {
    const reason = (bindingErrors.get(binding) ?? (binding === checkedBinding ? session?.error : undefined))?.reasonCode;
    return reason === "codex_effort" || reason === "codex_model" ? reason : undefined;
  };
  // An effort-only change cannot fix an unavailable model. Leave siblings
  // selectable, but don't suggest them as a recovery or mark them as tested.
  const rejectedModels = [...bindingErrors.keys()].filter(binding => rejection(binding) === "codex_model");
  if (checkedBinding && !bindingErrors.has(checkedBinding) && rejection(checkedBinding) === "codex_model") {
    rejectedModels.push(checkedBinding);
  }
  const modelUnavailable = (binding: Binding) => rejectedModels.some(item =>
    binding === item || (!!item.model_id.trim() && sameModelVersion(item, binding)));
  const assigned = recoveringBinding || waitingAssignment ? bindings.find(binding => binding.id === props.task.binding_id) : undefined;
  // 새로고침 뒤에도 허용 당시와 같은 실행 설정인 경우에만 표시와 순서를 유지한다.
  const granted = grant && !grant.changed && catalog.status === "ready"
    ? catalog.bindings.find(binding => binding.id === grant.binding.id && binding.enabled &&
      sameBindingSelection(grant.binding, binding) && canAssignTask(binding, props.task.kind))
    : undefined;
  const added = !needsSync && granted && bindings.includes(granted) ? granted : undefined;
  if (failedBinding || added || assigned) {
    // 허용 후 선택기로 초점이 돌아오므로 다음 Tab이 방금 허용한 연결로 이어지게 한다.
    const rank = (binding: Binding) => {
      if (!canAssignTask(binding, props.task.kind)) return 3;
      if (binding === added) return -2;
      if (binding === assigned) return waitingAssignment ? 1 : -1;
      return repeatsFailure(binding) ? 2 : repeatsAuth(binding) ? 1 : 0;
    };
    bindings.sort((a, b) => rank(a) - rank(b));
  }
  const selectionAvailable = !needsSync && selected !== null && bindings.includes(selected);
  const selectionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectionAvailable && pickerRef.current?.contains(document.activeElement)) {
      selectionRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [selected, selectionAvailable]);
  useEffect(() => {
    if (!reviewing || !fromSettings || needsSync) return;
    const picker = pickerRef.current;
    if (picker && !picker.contains(document.activeElement)) {
      if (document.activeElement === document.body) picker.focus({ preventScroll: true });
      picker.scrollIntoView?.({ block: "nearest" });
    }
  }, [reviewing, fromSettings, needsSync]);
  // 목록 아래에서 허용한 모델은 동기화 후 맨 위로 이동한다. 포커스는 옮기지 않는다.
  useEffect(() => {
    if (!grant || !added || locked || !addedButton.current || revealedGrant.current === grant) return;
    revealedGrant.current = grant;
    if (document.activeElement === pickerRef.current) {
      addedButton.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [grant, added, locked]);
  const additional: Binding[] = [];
  const unavailable: Binding[] = [];
  if (catalog.status === "ready" && canAddBindings) {
    for (const binding of catalog.bindings) {
      if (!eligibleConnection(binding) || props.mission.policy.allowed_binding_ids.includes(binding.id)) continue;
      if (canAssignTask(binding, props.task.kind)) additional.push(binding);
      else unavailable.push(binding);
    }
  }
  const unavailableReason = (binding: Binding) => t(!binding.enabled
    ? "missions.detail.disabledFailedBinding"
    : installationCheckFailed(binding)
    ? "missions.compatibility.installationFailed"
    : validResourcePolicy(binding.resource_policy) ? "missions.compatibility.unsupported" : "missions.blocked.resourcePolicy");
  const previousAssignments = catalog.status === "ready" ? catalog.beforeRefresh : undefined;
  const changedBindings = useMemo(() => {
    if (!previousAssignments || catalog.status !== "ready") return;
    const changes = new Map<Binding, "missions.detail.newlyAvailable" | "missions.detail.connectionUpdated">();
    for (const binding of catalog.bindings) {
      const previous = previousAssignments.get(binding.id);
      if (!binding.enabled || (previous && sameLaunchSettings(previous, binding)) ||
        !canAssignTask(binding, props.task.kind)) continue;
      changes.set(binding, previous && assignmentKey(previous) === assignmentKey(binding)
        ? "missions.detail.connectionUpdated" : "missions.detail.newlyAvailable");
    }
    return changes;
  }, [previousAssignments, catalog, props.task.kind]);
  const newlyAvailable = (binding: Binding) => changedBindings?.has(binding) ?? false;
  // 바로 실행되는 목록은 그대로 두고, 허용이 필요한 연결에서만 새 모델을 앞에 둔다.
  if (failedBinding || previousAssignments || loginFailures.length) additional.sort((a, b) =>
    Number(reusesAuth(a)) - Number(reusesAuth(b)) ||
    Number(repeatsFailure(a)) - Number(repeatsFailure(b)) || Number(newlyAvailable(b)) - Number(newlyAvailable(a)));
  // The daemon validates all primary and fallback assignments on policy updates.
  const hasSupportedBinding = bindings.some(binding => canAssignTask(binding, props.task.kind));
  const teamBlocker = catalog.status === "ready" && manageBindings &&
    (additional.length > 0 || !hasSupportedBinding)
    ? findTeamBlocker(props.mission, catalog.bindings)
    : undefined;
  const blockingBinding = teamBlocker?.binding;
  // A task can be assigned a connection outside the team's primary/fallback list.
  // Restoring it is optional and must not prevent adding a different model.
  const disabledAssignment = catalog.status === "ready" && (recoveringBinding || waitingAssignment)
    ? catalog.bindings.find(binding => !binding.enabled && binding.id === props.task.binding_id)
    : undefined;
  const invalidAssignment = assigned && !validResourcePolicy(assigned.resource_policy) ? assigned : undefined;
  // 허용 중이나 재시도 확인 중 비활성화된 연결은 원본 목록에서 복구 대상을 찾는다.
  const updateNotice = typeof selectionNotice === "object" && "updatedId" in selectionNotice ? selectionNotice : undefined;
  const updatedId = updateNotice?.updatedId;
  const updatedGrant = updatedId && catalog.status === "ready"
    ? catalog.bindings.find(binding => binding.id === updatedId) : undefined;
  const missingGrant = !reviewing && catalog.status === "ready" && !!updatedId && !updatedGrant;
  const disabledGrant = !reviewing && updatedGrant && !updatedGrant.enabled ? updatedGrant : undefined;
  const settingsTarget = disabledAssignment ?? blockingBinding ?? invalidAssignment ?? disabledGrant;
  // 팀 배정과 별도로 미션에 허용한 연결도 비활성 상태에서는 설정으로만 안내한다.
  const teamIds = new Set<string>();
  let hasDisabledAlternative = false;
  if (props.action === "retry" && catalog.status === "ready") {
    for (const role of props.mission.role_bindings) {
      teamIds.add(role.primary_binding_id);
      for (const id of role.fallback_binding_ids) teamIds.add(id);
    }
    for (const binding of catalog.bindings) {
      if (binding.enabled || binding === settingsTarget) continue;
      // 복구 결정의 모델 변경 목록에는 다시 활성화한 뒤 선택할 수 있는 대안만 표시한다.
      if (!acceptsModel(binding)) continue;
      if (teamIds.has(binding.id) || binding.id === failedBinding?.id ||
        props.mission.policy.allowed_binding_ids.includes(binding.id)) {
        if (reviewing) hasDisabledAlternative = true;
        else unavailable.push(binding);
      }
    }
  }
  const canExpandReview = reviewing && sameAttempt && !disconnected && !needsSync && catalog.status === "ready" &&
    ((hasDisabledAlternative && !!props.onOpenSettings) || catalog.bindings.some(binding => binding.enabled &&
      binding !== fromSettings && acceptsModel(binding) &&
      (canAddBindings || props.mission.policy.allowed_binding_ids.includes(binding.id))));
  const additionsBlocked = !!teamBlocker;
  const missingTeamWarning = teamBlocker && !blockingBinding
    ? t(teamBlocker.primary ? "missions.detail.missingTeamPrimary" : "missions.detail.missingTeamFallback", {
      role: roleLabel(t, teamBlocker.role), action: t("missions.control.team"),
    }) : null;
  // Keep the same identifier when an additional connection moves into the allowed list.
  const availableToAdd = additionsBlocked ? [] : additional;
  const options = [...bindings, ...additional, ...unavailable];
  // 별도로 안내하는 비활성 연결도 검색하되 실행·허용 후보에는 넣지 않는다.
  if (settingsTarget && !settingsTarget.enabled) options.push(settingsTarget);
  const nameFor = distinctBindingNames(options);
  const terms = query.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
  const defaultEffortLabel = t("missions.settings.effortDefault");
  const defaultEffort = defaultEffortLabel.normalize("NFC").toLowerCase();
  // “Effort 기본값”을 입력하는 도중에도 다른 강도가 없는 모델이 검색에서 빠지지 않게 한다.
  const searchingDefault = effort === "" || terms.includes("effort") || terms.includes(defaultEffort);
  const searchable = options.length > 4 || !!query || !!filters?.keepSearch;
  const runtimes = [...new Set(options.map(binding => binding.runtime))].sort();
  // 빈 문자열은 연결에 저장된 기본 강도다. 전체 선택과 구분하고 목록 갱신 뒤에도 조건을 유지한다.
  const efforts = [...new Set(options.map(binding => binding.effort ?? ""))];
  const showRuntime = runtimes.length > 1 || runtime !== undefined;
  const showEffort = efforts.length > 1 || effort !== undefined;
  const showProvider = searchable || new Set(options.map(binding => binding.provider_id)).size > 1;
  const connectionLabel = (binding: Binding, showDefaultEffort = false) => {
    let name = nameFor(binding);
    const provider = binding.provider_id.trim();
    const changedProvider = failedBinding?.id === binding.id && failedBinding.provider_id !== provider;
    if ((showProvider || changedProvider) && provider && !name.toLowerCase().split(" · ").includes(provider.toLowerCase())) {
      name += " · " + provider;
    }
    if (!binding.effort && (showDefaultEffort || searchingDefault || showEffort || failedBinding?.effort)) {
      name += " · Effort " + defaultEffortLabel;
    }
    return name;
  };
  // Search the display text only. Keep the full, unfiltered lists for all eligibility checks.
  const filtering = filteredBySetting || terms.length > 0;
  // “Effort low”는 연결 이름의 “flow”나 모델 이름의 “low”와 구분한다.
  const effortTerm = explicitEffort(terms, term =>
    term === defaultEffort || options.some(binding => binding.effort?.toLowerCase() === term));
  const matchesQuery = (binding: Binding) => {
    if (effortTerm && (binding.effort?.toLowerCase() || defaultEffort) !== effortTerm) return false;
    const name = connectionLabel(binding).normalize("NFC").toLowerCase();
    return terms.every(term => matchesModelTerm(name, term));
  };
  const matchesRuntime = (binding: Binding) => !runtime || binding.runtime === runtime;
  const matchesEffort = (binding: Binding) => effort === undefined || (binding.effort ?? "") === effort;
  const matches = (binding: Binding) => matchesRuntime(binding) && matchesEffort(binding) && matchesQuery(binding);
  const visibleBindings = filtering ? bindings.filter(matches) : bindings;
  const hiddenGrant = updatedGrant && filtering && bindings.includes(updatedGrant) &&
    !visibleBindings.includes(updatedGrant) ? updatedGrant : undefined;
  const visibleAdditional = filtering ? availableToAdd.filter(matches) : availableToAdd;
  let selectableCount = 0;
  let sharedAuthCount = 0;
  if (filtering) {
    for (const binding of visibleBindings) {
      if (!canAssignTask(binding, props.task.kind)) continue;
      selectableCount++;
      if (reusesAuth(binding)) sharedAuthCount++;
    }
    for (const binding of visibleAdditional) {
      if (reusesAuth(binding)) sharedAuthCount++;
    }
  }
  const visibleSupported = filtering ? selectableCount > 0 : hasSupportedBinding;
  const blockedAdditions = additionsBlocked ? (filtering ? additional.filter(matches) : additional) : [];
  const visibleUnavailable = filtering ? unavailable.filter(matches) : unavailable;
  const unavailableCount = visibleUnavailable.length + blockedAdditions.length;
  const recoveryMatch = filtering && !!settingsTarget && !settingsTarget.enabled && matches(settingsTarget);
  // 이미 하단에 설정 버튼이 있는 연결은 검색에서도 같은 버튼으로 이동한다.
  const recoverVisibleTarget = settingsTarget && visibleBindings.includes(settingsTarget) &&
    !canAssignTask(settingsTarget, props.task.kind);
  const matchCount = visibleBindings.length + visibleAdditional.length + unavailableCount + Number(recoveryMatch);
  const noMatches = catalog.status === "ready" && filtering && matchCount === 0;
  const retryIssue = (binding: Binding) => repeatsFailure(binding) || reusesAuth(binding) || modelUnavailable(binding) ||
    !!rejection(binding) || rejectsBinding(bindingErrors.get(binding));
  const providers = useObservedUsage(state => state.providers);
  const history = useMissionStore(state => props.office && catalog.status === "ready" ? state.runs : null);
  const now = useLivenessNow(!!history);
  const recommended = history && !reviewing && visibleBindings.length
    ? recommendModel(props.task, visibleBindings.filter(binding => !retryIssue(binding)), Object.values(history), providers, now)
    : undefined;
  // 실패 설정을 피할 수 있는 목록을 우선하고, 두 목록의 조건이 같으면 현재 CLI를 유지한다.
  const bestMatch = (matches: Binding[]) => {
    let rank = 0;
    for (const binding of matches) {
      if (!binding.enabled || (additionsBlocked && !bindings.includes(binding)) ||
        !canAssignTask(binding, props.task.kind)) continue;
      if (props.action !== "retry" || !retryIssue(binding)) return 2;
      rank = 1;
    }
    return rank;
  };
  const queryMatches = noMatches && filteredBySetting && !hiddenGrant ? options.filter(matchesQuery) : [];
  const effortMatches = effort !== undefined ? queryMatches.filter(matchesRuntime) : [];
  const effortRank = bestMatch(effortMatches);
  const runtimeMatches = runtime && effortRank < 2 ? queryMatches.filter(matchesEffort) : [];
  const runtimeRank = bestMatch(runtimeMatches);
  // 한 조건만 풀면 사용 불가 또는 같은 실패 후보만 남는 경우 검색어에 맞는 대안도 비교한다.
  const singleRank = Math.max(effortRank, runtimeRank);
  const clearBoth = terms.length > 0 && !!runtime && effort !== undefined && queryMatches.length > 0 &&
    ((!effortMatches.length && !runtimeMatches.length) || (singleRank < 2 && bestMatch(queryMatches) > singleRank));
  const otherRuntimes = !clearBoth && (!effortMatches.length || runtimeRank > effortRank) ? runtimeMatches.length : 0;
  const otherEfforts = clearBoth || otherRuntimes ? 0 : effortMatches.length;
  const clearQueryOnly = noMatches && filteredBySetting && !hiddenGrant && terms.length > 0 &&
    !queryMatches.length && options.some(binding => matchesRuntime(binding) && matchesEffort(binding));
  const emptyLabel = props.questionId || props.blockedDecision || props.failureDecision
    ? "missions.decision.blocked.noAlternative" : "missions.detail.reassignEmpty";
  const unavailableOnly = filtering && matchCount > 0 && !visibleSupported && !visibleAdditional.length;
  const matchSummary = () => {
    if (unavailableOnly) return t("missions.detail.modelMatchesUnavailable", { count: matchCount });
    if (selectableCount === matchCount) return t("missions.detail.modelMatches", { count: matchCount });
    return t("missions.detail.modelMatchesByStatus", {
      count: matchCount, selectable: selectableCount, additional: visibleAdditional.length,
      unavailable: matchCount - selectableCount - visibleAdditional.length,
    });
  };
  // 검색 중 직접 접은 사유는 같은 검색에서는 유지하되, 새 검색의 유일한 결과를 숨기지 않는다.
  useEffect(() => {
    if (unavailableOnly && unavailableRef.current) unavailableRef.current.open = true;
  }, [query, runtime, effort, unavailableOnly]);
  const optionButton = (binding: Binding) => {
    const options = pickerRef.current?.querySelectorAll<HTMLButtonElement>("button[data-model-option]:not(:disabled)");
    return options && [...options].find(button => button.dataset.modelOption === binding.id);
  };
  const focusMatch = () => {
    const picker = pickerRef.current;
    if (!picker || locked) return;
    if (catalog.status === "failed") {
      picker.querySelector<HTMLButtonElement>('button[data-catalog-reload]:not(:disabled), button[data-action="retry"]:not(:disabled)')?.focus();
      return;
    }
    // 검색 결과가 모두 사용 불가라면 아래의 설정·사유 안내로 이동한다.
    if (filtering && props.action === "retry" && !unavailableOnly) {
      if (hiddenAlternative) return clearSearchRef.current?.focus();
      const target = visibleAlternative && optionButton(visibleAlternative);
      if (target) return target.focus();
    }
    const option = picker.querySelector<HTMLButtonElement>("button[data-model-option]:not(:disabled)");
    if (option) return option.focus();
    if (!unavailableOnly) return;
    const target = picker.querySelector<HTMLButtonElement>("button[data-model-recovery]:not(:disabled)")
      ?? picker.querySelector<HTMLElement>("[data-model-reason]");
    const details = target?.closest("details") ?? picker.querySelector("summary[data-model-reason]")?.closest("details");
    if (details && !details.open) details.open = true;
    target?.focus();
  };
  const search = (value: string, settings = { runtime, effort }) => {
    setFilters({ query: value, ...settings, keepSearch: searchable });
    if (updatedGrant?.enabled) setSelectionNotice(undefined);
    setSelected(null);
  };
  const clearSearch = () => {
    (searchRef.current ?? cliRef.current ?? pickerRef.current)?.focus();
    search("", { runtime: undefined, effort: undefined });
  };
  const resetSearch = () => {
    if (!clearQueryOnly && !otherEfforts && !otherRuntimes && !clearBoth) return clearSearch();
    (searchRef.current ?? cliRef.current ?? pickerRef.current)?.focus();
    if (clearQueryOnly) return search("");
    search(query, { runtime: otherEfforts ? runtime : undefined, effort: otherRuntimes ? effort : undefined });
  };
  // A changed effort can hide the exact connection even when other models still match.
  // Move focus only on request. The new settings still need an explicit selection.
  const revealOption = (binding: Binding) => {
    flushSync(() => {
      if (availableToAdd.includes(binding)) setAdditionalExpanded(true);
      if (filtering && !visibleBindings.includes(binding) && !visibleAdditional.includes(binding)) {
        if (binding === hiddenAlternative && filteredBySetting && matchesQuery(binding)) {
          search(query, {
            runtime: matchesRuntime(binding) ? runtime : undefined,
            effort: matchesEffort(binding) ? effort : undefined,
          });
        } else search("", { runtime: undefined, effort: undefined });
      } else setSelected(null);
    });
    (optionButton(binding) ?? searchRef.current ?? cliRef.current ?? pickerRef.current)?.focus();
  };
  const failureMarker = (binding: Binding) => t(failedBinding?.id === binding.id
    ? "missions.detail.lastFailedBinding" : "missions.detail.sameFailedSettings");
  const retryLabel = (binding: Binding, showDefaultEffort = false) => repeatsFailure(binding)
    ? connectionLabel(binding, showDefaultEffort) + " · " + failureMarker(binding)
      + (failedRun?.dispatch_state === "unsent" ? " · " + t("missions.notice.cliNotSent") : "")
    : connectionLabel(binding, showDefaultEffort);
  const optionHint = (binding: Binding) => {
    const rejected = rejection(binding);
    if (rejected) return " · " + t(rejected === "codex_effort"
      ? "missions.detail.effortRejected" : "missions.detail.modelRejected");
    const failure = bindingErrors.get(binding);
    if (!failure || !rejectsBinding(failure)) {
      return reusesAuth(binding) ? " · " + t("missions.detail.sharedAuthOption") : "";
    }
    const reason = failure.reasonCode === "model_not_changed" ? t("missions.error.reason.modelNotChanged")
      : failure.reasonCode === "model_unavailable" || failure.reasonCode === "capability_unsupported"
        ? blockedReasonLabel(t, failure.reasonCode.toUpperCase())
        : blockedReasonLabel(t, failure.code);
    return " · " + reason;
  };
  const optionLabel = (binding: Binding) => {
    const change = changedBindings?.get(binding);
    const label = binding === fromSettings
      ? retryLabel(binding) + " · " + t(hint === origin ? "missions.detail.fromSettings" : "missions.detail.reviewNext")
      : binding !== added && change
        ? retryLabel(binding, true) + " · " + t(change) : retryLabel(binding);
    return label + optionHint(binding);
  };
  const roleWarning = teamBlocker?.binding?.enabled ? t("missions.detail.unsupportedTeamBinding", {
    model: connectionLabel(teamBlocker.binding), role: roleLabel(t, teamBlocker.role),
  }) : null;
  // 질문과 실패 결정에서는 기존 모델을 제외하면 허용된 대안이 없을 수 있다.
  const approvalNeeded = !!(reviewing || props.questionId || props.failureDecision || props.blockedDecision) && !additionsBlocked &&
    additional.length > 0 && !hasSupportedBinding;
  const directApproval = !!(reviewing || props.questionId || props.blockedDecision) && approvalNeeded && !needsSync && visibleAdditional.length > 0;
  // The suggested connection is still a proposal. Compare it with the actual attempt,
  // or the current assignment when there is no saved run snapshot.
  const reviewTarget = reviewing && !disconnected && !needsSync && fromSettings &&
    (visibleBindings.includes(fromSettings) || (directApproval && visibleAdditional.includes(fromSettings)))
    ? fromSettings : undefined;
  // 설정 복귀 화면은 목록 선택 없이도 확인 중인 연결이 있다.
  const errorTarget = reviewTarget ?? selected;
  const bindingError = errorTarget && bindingErrors.get(errorTarget);
  const error = pickerError ?? bindingError ?? props.workspaceError;
  const requestBinding = pickerError ? pickerError.requestBinding : bindingError ? errorTarget : null;
  const loginBinding = error?.action === "login" && !needsSync ? requestBinding : null;
  useEffect(() => {
    const picker = pickerRef.current;
    if (!error) return;
    // 새로 실패한 확정 요청에만 적용한다. 다른 모델의 이전 오류를 다시 볼 때는 선택을 유지한다.
    const focusMessage = pendingErrorFocus.current === error;
    pendingErrorFocus.current = null;
    if (picker && document.activeElement === picker) {
      if (focusMessage) errorMessage.current?.focus({ preventScroll: true });
      picker.querySelector('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [error]);
  const comparing = !!reviewTarget || selectionAvailable;
  const costTarget = props.action === "retry" && comparing ? reviewTarget ?? selected : null;
  const costHintId = useId();
  const costHint = useRetryCostHint(props.mission, costTarget?.estimated_run_cost_usd_micros);
  // Only unassigned, unstarted tasks can inherit the role default. It says nothing about a past attempt.
  const assignedId = props.action === "reassign" ? teamBindingId(props.task, props.mission.role_bindings) : props.task.binding_id;
  const previousAttempt = failedRun ?? replacedRun;
  const before = previousAttempt?.binding_snapshot ?? (!repairHold && comparing && catalog.status === "ready"
    ? catalog.bindings.find(binding => binding.id === assignedId) : undefined);
  const officeComparison = props.office && selectionAvailable && before &&
    (!sameCostAndResources(before, selected) || (failedBinding ? !repeatsFailure(selected) : before.id !== selected.id));
  const compareEffort = selectionAvailable && confirmBeforeSubmit && !reviewing && !modelUnavailable(selected);
  // Resolve duplicate levels before search. Hiding a namesake must not turn
  // a level into a shortcut to a particular account or saved connection.
  const allVariants = compareEffort ? effortVariants(selected, bindings, props.task, namedChoice) : [];
  const visibleVariants = filtering ? allVariants.filter(matches) : allVariants;
  const variants = visibleVariants.length > 1 ? visibleVariants : [];
  const showVariantLabels = variants.some(item => item.label.trim() !== variants[0].label.trim());
  const effortLabel = (item: Binding) => {
    const level = item.effort || defaultEffortLabel;
    const label = item.label.trim();
    return nameFor(item, showVariantLabels && label ? level + " · " + label : level);
  };
  const selectedSharesAuth = selectionAvailable && reusesAuth(selected);
  const hiddenLevels = filtering && !catalogChanged && !disconnected && !selectedSharesAuth
    ? allVariants.length - visibleVariants.length : 0;
  const effortQuery = (choices: Binding[]) => {
    if (choices.every(matchesQuery)) return query;
    // Keep the user's model name and casing when removing a level like “Effort high”.
    const names = choices.map(item => connectionLabel(item).normalize("NFC").toLowerCase());
    return query.trim().split(/\s+/).filter((_, index) => {
      const term = terms[index];
      if (term === "effort" || (terms[index - 1] === "effort" && term === effortTerm)) return false;
      return names.every(name => matchesModelTerm(name, term));
    }).join(" ");
  };
  const retryEffortSettings = props.action === "retry" && props.task.state === "failed" &&
    !props.task.active_run_id && !!props.onOpenSettings && !props.reviewingRetry && !needsSync &&
    !disconnected && !catalogChanged;
  const offerEffortSettings = compareEffort && retryEffortSettings && !error && !selectedSharesAuth &&
    !rejection(selected) &&
    !hiddenLevels && !!selected.model_id.trim() && (
      (!!selected.effort && !variants.some(item => !item.effort)) ||
      modelEfforts(selected.runtime, selected.provider_id, selected.model_id).some(level =>
        level !== selected.effort && !variants.some(item => item.effort === level))
    );
  const showComparison = !!reviewTarget || inlineRetry || confirmAssignment || officeComparison || repairHold || variants.length > 0 ||
    hiddenLevels > 0 || offerEffortSettings || (selectedSharesAuth && !rejectsBinding(bindingError ?? undefined));
  const effortSelect = useRef<HTMLSelectElement>(null);
  const beforeLabel = replacedRun ? "missions.detail.replacedAttempt" : failedBinding ? "missions.detail.reviewPrevious"
    : props.task.binding_id ? "missions.detail.reviewAssigned" : "missions.crew.default";
  // 설정에서 돌아오면 후보 하나만 표시하므로 이전 연결도 이름 중복 검사에 포함한다.
  const reviewName = comparing && before && !options.some(item => item.id === before.id)
    ? distinctBindingNames([...options, before]) : nameFor;
  const reviewDetails = (binding: Binding, description = modelText(binding)) => (
    <>
      <dd>{reviewName(binding, [description, !binding.effort && "Effort " + t("missions.settings.effortDefault"),
        binding.provider_id].filter(Boolean).join(" · "))}</dd>
      {binding.label && !description.includes(binding.label) &&
        <dd className="muted">{t("missions.settings.label")} · {binding.label}</dd>}
    </>
  );
  const estimate = (binding: Binding) => binding.estimated_run_cost_usd_micros == null
    ? t("missions.detail.noEstimate") : "$" + microsToDollars(BigInt(binding.estimated_run_cost_usd_micros));
  const showAuthWarning = (target: Binding) => reusesAuth(target) && !rejectsBinding(bindingErrors.get(target));
  const comparison = (target: Binding) => (
    <dl className="mission-retry-compare" id={comparisonId} data-testid="retry-comparison">
      {before && <div>
        <dt>{t(beforeLabel)}</dt>
        {reviewDetails(before, previousAttempt?.binding_snapshot ? runModelText(previousAttempt) : undefined)}
        {previousAttempt?.binding_snapshot && previousAttempt.dispatch_state === "unsent" &&
          <dd>{t("missions.notice.cliNotSent")}</dd>}
      </div>}
      <div>
        <dt>{t(props.action === "retry" ? "missions.detail.reviewNext" : "missions.detail.reviewAssignment")}</dt>
        {reviewDetails(target)}
        {costHint && <dd role="status" data-testid="retry-cost-hint">{costHint}</dd>}
        {repeatsFailure(target) && <dd><strong>{failureMarker(target)}</strong></dd>}
        {showAuthWarning(target) &&
          <dd data-testid="retry-shared-auth">{t("missions.error.sharedAuthSettings", { runtime: runtimeNames[target.runtime] })}</dd>}
        {before && before.estimated_run_cost_usd_micros !== target.estimated_run_cost_usd_micros &&
          <dd>{t("missions.detail.estimateChanged", { before: estimate(before), after: estimate(target) })}</dd>}
        {before && !shallow(before.resource_policy, target.resource_policy) &&
          <dd>{retryResourceChanges(t, before.resource_policy, target.resource_policy)}</dd>}
        {before && retryRouteChanges(t, before, target).map(change => <dd key={change}>{change}</dd>)}
      </div>
    </dl>
  );
  // 이번 선택기에서 인증·모델 오류로 거절된 연결도 남은 대안으로 세지 않는다.
  const isAlternative = (binding: Binding) =>
    (!(waitingAssignment || reconciledAssignment) || binding !== assigned) &&
    !retryIssue(binding) && canAssignTask(binding, props.task.kind);
  const firstAlternative = bindings.find(isAlternative);
  const visibleAlternative = visibleBindings.find(isAlternative) ?? visibleAdditional.find(isAlternative);
  // 검색 결과가 없을 때와 같이 CLI, 강도 순으로 유지한다. 같은 조건이면 이미 허용된 연결을 우선한다.
  const findHiddenAlternative = () => {
    if (filteredBySetting) {
      let sameEffort: Binding | undefined;
      let firstMatch: Binding | undefined;
      for (const group of [bindings, availableToAdd]) {
        for (const binding of group) {
          if (!matchesQuery(binding) || !isAlternative(binding)) continue;
          if (runtime && matchesRuntime(binding)) return binding;
          if (effort !== undefined && matchesEffort(binding)) sameEffort ??= binding;
          firstMatch ??= binding;
        }
      }
      if (firstMatch) return sameEffort ?? firstMatch;
    }
    return firstAlternative ?? availableToAdd.find(isAlternative);
  };
  const hiddenAlternative = filtering && props.action === "retry" && !hiddenGrant &&
    (unavailableOnly || visibleBindings.some(retryIssue) || visibleAdditional.some(retryIssue)) &&
    !visibleAlternative
    ? findHiddenAlternative() : undefined;
  const revealTarget = hiddenGrant && canAssignTask(hiddenGrant, props.task.kind) ? hiddenGrant : hiddenAlternative;
  const searchAuthShortcut = !selectionAvailable && sharedAuthCount > 0;
  const otherAuth = (selectedSharesAuth || searchAuthShortcut) && !revealTarget && !reviewing ? visibleAlternative : undefined;
  const otherAuthButton = otherAuth && <button type="button" className="link" data-testid="retry-other-auth"
    title={connectionLabel(otherAuth, true)} disabled={locked}
    onClick={() => revealOption(otherAuth)}>{t("missions.detail.otherAuth")}</button>;
  // 수동 갱신으로 새로 허용할 수 있게 된 연결은 기존 대안이 있어도 바로 보여 준다.
  const showAdditional = additionalExpanded ?? (!firstAlternative || additional.some(newlyAvailable) ||
    (!!fromSettings && additional.includes(fromSettings)));
  // 다른 창에서 연결을 추가·복구했을 때 실패한 모델을 다시 실행하지 않고 목록만 갱신한다.
  const canRefreshBindings = catalog.status === "ready" && !needsSync && !disconnected &&
    (catalogChanged || missingGrant || disabledGrant || error?.action === "change_model" || loginBinding ||
      (props.action === "retry" && isTransientRequestError(error)) ||
      (manageBindings && !error && (!firstAlternative || unavailable.length > 0 || additionsBlocked ||
        (props.action === "retry" && !selectionAvailable))));
  useEffect(() => {
    // 허용 목록에서 빠진 모델은 다시 허용되더라도 이전 선택을 복원하지 않는다.
    if (!selected || selectionAvailable) return;
    if (!busy && !needsSync && !props.mission.policy.allowed_binding_ids.includes(selected.id)) {
      setSelectionNotice("policy");
    }
    setSelected(null);
  }, [selected, selectionAvailable, busy, needsSync, props.mission.policy.allowed_binding_ids]);
  const removed = typeof selectionNotice === "object" && "removed" in selectionNotice ? selectionNotice.removed : undefined;
  const allowedIds = props.mission.policy.allowed_binding_ids;
  useEffect(() => {
    if (removed && allowedIds.includes(removed.id)) setSelectionNotice(undefined);
    if (updatedId && !allowedIds.includes(updatedId)) setSelectionNotice(undefined);
    if (!grant || awaitingPolicy || busy) return;
    // 허용 응답보다 최신 정책이 먼저 도착할 수 있다. 이전 허용을 자동으로 복원하지 않는다.
    if (!allowedIds.includes(grant.binding.id)) {
      if (!selected) setSelectionNotice({ removed: grant.binding });
      setGrant(null);
    } else if (catalog.status === "ready" && !granted && !grant.changed) {
      setGrant(null);
    }
  }, [removed, updatedId, allowedIds, grant, awaitingPolicy, selected, busy, catalog.status, granted]);
  useEffect(() => setSelectionNotice(undefined), [props.mission.id, props.task.id, props.action, clientVersion, reconnects, disconnected]);
  const loadError = catalog.status === "failed"
    ? missionError(t, catalog.cause ?? new Error(t("missions.sync.noClient")))
    : null;
  const targetChanged = useMissionStore(state =>
    (props.action === "retry" || reconciledAssignment || guard.quotaReset !== undefined || (guard.state === "blocked" && !!props.task.replacement_of)) &&
      !taskActionGuardHolds(state, guard));
  // Another window can reassign an unanswered question without changing its ID.
  useEffect(() => {
    if (props.questionId && !busy && guardRef.current?.bindingId !== props.task.binding_id) props.onClose();
  }, [props.questionId, props.task.binding_id, busy, props.onClose]);

  useEffect(() => {
    let alive = true;
    if (submitting.current && !submitting.current()) {
      submitting.current = null;
      setBusy(false);
    }
    const picker = pickerRef.current;
    // 다른 창에서 목록을 갱신해도 검색 중인 입력과 IME 조합은 그대로 둔다.
    const focused = document.activeElement;
    if (picker?.contains(focused) && focused !== searchRef.current) {
      // 갱신 중 잠기는 필터나 사라지는 초기화 버튼에서는 검색란으로 돌아간다.
      const input = searchRef.current;
      const target = input && !input.disabled && focused?.closest(".mission-model-search") ? input : picker;
      target.focus({ preventScroll: true });
    }
    const priorAssignments = beforeRefresh.current;
    beforeRefresh.current = undefined;
    setCatalogChanged(false);
    setCatalog({ status: "loading" });
    setSelected(null);
    setAdditionalExpanded(null);
    setPickerError(null);
    const client = getMissionClient();
    if (!client || disconnected) {
      setCatalog({ status: "failed", cause: null });
      return;
    }
    const connected = missionReadGuard(client);
    const current = () => alive && connected();
    client.bindingList().then(
      (result) => {
        if (!current()) return;
        setInterruptedAction(undefined);
        setBindingErrors(errors => props.action === "retry" ? retainedRejections(errors, result.bindings) : new Map());
        setCatalog({ status: "ready", bindings: result.bindings, current, beforeRefresh: priorAssignments });
      },
      (cause: unknown) => {
        if (current()) setCatalog({ status: "failed", cause, beforeRefresh: priorAssignments });
      },
    );
    return () => {
      alive = false;
    };
  }, [props.mission.id, props.task.id, props.action, loadAttempt, clientVersion, reconnects, disconnected]);

  const refreshCatalog = useCallback(() => {
    if (catalog.status === "failed") {
      // 목록 조회를 다시 시도할 때만 마지막 비교 기준을 이어 쓴다. 이전 연결은 선택할 수 없다.
      beforeRefresh.current = catalog.beforeRefresh;
    } else if (props.action === "retry" && catalog.status === "ready") {
      // 팀 연결이 정책 변경을 막는 동안에는 이미 허용된 모델만 사용할 수 있다.
      beforeRefresh.current = availableAssignments(catalog.bindings, props.task.kind,
        additionsBlocked ? props.mission.policy.allowed_binding_ids : undefined);
    }
    setLoadAttempt(attempt => attempt + 1);
  }, [catalog, props.action, props.task.kind, additionsBlocked, props.mission.policy.allowed_binding_ids]);

  // 허용은 연결 ID에 적용된다. 정책 동기화를 마친 뒤 변경된 모델을 다시 읽는다.
  useEffect(() => {
    if (grant?.changed && !awaitingPolicy && !disconnected) {
      if (allowedIds.includes(grant.binding.id)) setSelectionNotice({ updatedId: grant.binding.id });
      setGrant(null);
      refreshCatalog();
    }
  }, [grant, awaitingPolicy, disconnected, refreshCatalog, allowedIds]);

  // 다른 화면에서 저장된 연결을 다시 읽되 이미 보낸 요청이나 허용 동기화는 중단하지 않는다.
  useEffect(() => {
    if (disconnected || catalog.status === "failed") return;
    return subscribeBindingCatalog(id => {
      if (submitting.current || (catalog.status === "ready" && !catalog.current())) return;
      if (awaitingPolicy) {
        if (grant?.binding.id === id) setGrant(previous => previous?.binding.id === id ? { ...previous, changed: true } : previous);
        else setCatalogChanged(true);
        return;
      }
      // 다른 연결의 변경으로 사용자가 확정하려던 선택을 지우지 않는다.
      if (selected && selected.id !== id) {
        setCatalogChanged(true);
        return;
      }
      if (selected) setSelectionNotice({ updatedId: selected.id, cleared: true });
      refreshCatalog();
    });
  }, [catalog, selected, disconnected, awaitingPolicy, grant?.binding.id, refreshCatalog]);

  const pick = async (binding: Binding, allowOnly = false) => {
    if (submitting.current || locked || targetChanged || needsSync || !sessionCurrent()) return;
    if (browsing) {
      if (!origin || !sameAttempt || !canAssignTask(binding, props.task.kind)) return;
      pickerRef.current?.focus();
      setFilters(undefined);
      setPickerError(null);
      setAdditionalExpanded(null);
      setExpandedHint(undefined);
      setChoice({ origin, hint: { ...origin, id: binding.id, revision: binding.revision } });
      return;
    }
    const client = getMissionClient();
    if (!client) {
      setPickerError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const connected = missionReadGuard(client);
    if (props.taskControl && !props.taskControl.begin()) return;
    setSelectionNotice(undefined);
    submitting.current = connected;
    // 단추가 비활성화되기 전에 초점을 보존한다. 응답을 기다리며 이동한 초점은 되돌리지 않는다.
    const picker = pickerRef.current;
    if (picker?.contains(document.activeElement)) picker.focus({ preventScroll: true });
    setBusy(true);
    setPickerError(null);
    if (bindingErrors.has(binding)) {
      const remaining = new Map(bindingErrors);
      remaining.delete(binding);
      setBindingErrors(remaining);
    }
    // 허용 응답과 미션 동기화를 기다리는 동안에도 선택한 연결의 편집을 추적한다.
    let edited = false;
    const unsubscribe = subscribeBindingCatalog(id => {
      if (id === binding.id) edited = true;
      else if (allowOnly && sessionCurrent()) setCatalogChanged(true);
    });
    try {
      const submit = (latest: Mission, bindingRevision = binding.revision) => {
        if (manageBindings && taskSyncState(useMissionStore.getState(), latest.id) !== "ready") return null;
        if (recoveringBinding || waitingAssignment) {
          const state = useMissionStore.getState();
          const task = state.tasks[guard.taskId];
          if (guard.holdingRunId || !task || task.mission_id !== latest.id || task.blocked_code !== props.task.blocked_code ||
            latest.archived_at || !["running", "paused", "pausing"].includes(latest.state)) return null;
          // A resync can change a queued task's inherited model without changing
          // its own binding_id. Keep the comparison tied to the original chat.
          if (confirmAssignment) {
            const chat = useMissionUiStore.getState().getUi(latest.id).teamChat;
            if (!chat?.expanded || chat.target !== task.id || task.role !== props.task.role ||
                task.dispatch_after_unix_ms || task.active_run_id ||
                teamBindingId(task, latest.role_bindings) !== teamBindingId(props.task, props.mission.role_bindings)) return null;
          }
          // 추가 허용도 정책을 변경하므로 최신 시도의 종료 확인이 유지될 때만 보낸다.
          if (reconciledAssignment) {
            const run = selectPrimaryRun(state, task);
            if (!run?.reconciliation_ref || run.mission_id !== latest.id || run.task_id !== task.id ||
              run.attempt !== task.attempt_count || (run.state !== "unknown" && run.state !== "interrupted")) return null;
          }
        }
        // 추가 허용도 미션을 변경하므로 충돌 후 원래 실패 결정이 유효한지 먼저 확인한다.
        if (guard.requireFailureAlternative) {
          const state = useMissionStore.getState();
          const task = state.tasks[guard.taskId];
          const decision = props.failureDecision ?? (guard.failureDecisionId && state.decisions[guard.failureDecisionId]);
          if (props.action !== "retry" || !task || !decision ||
            !canRetryFailureWithModel(state, latest, task, decision, binding)) return null;
        }
        // 질문이 이미 닫혔다면 미션의 허용 목록도 변경하지 않는다.
        if (props.questionId) {
          const state = useMissionStore.getState();
          const question = state.decisions[props.questionId];
          const run = question?.requesting_run_id ? state.runs[question.requesting_run_id] : null;
          const task = state.tasks[guard.taskId];
          if (props.action !== "reassign" || guard.holdingRunId || !task || !question || !run ||
            !isReturnedQuestion(question, task, run) || !canAssignReply(latest, task, question) ||
            task.binding_id === binding.id) return null;
        }
        if (props.blockedDecision && (props.action !== "reassign" ||
          !matchesBlockedAttempt(useMissionStore.getState(), latest, props.task, props.blockedDecision, binding.id))) return null;
        // 허용 목록 변경과 실제 재시도를 분리한다. 충돌 후에도 최신 팀과 정책을 그대로 유지한다.
        if (allowOnly) {
          if (!sessionCurrent() || !pickerRef.current || additionsBlocked || !additional.includes(binding) ||
            guard.holdingRunId || useMissionStore.getState().tasks[guard.taskId]?.mission_id !== latest.id ||
            latest.archived_at || !["running", "paused"].includes(latest.state) ||
            latest.policy.allowed_binding_ids.includes(binding.id) ||
            !taskActionGuardHolds(useMissionStore.getState(), guard)) return null;
          return client.missionPolicyUpdate({
            request_id: newRequestId(), mission_id: latest.id, expected_revision: latest.revision,
            policy: { ...latest.policy, allowed_binding_ids: [...latest.policy.allowed_binding_ids, binding.id] },
            role_bindings: latest.role_bindings,
          });
        }
        // 할 일이 사라졌거나 연 순간과 상태·배정·실행·시도 수가 달라졌으면 요청하지 않는다.
        if (!sessionCurrent() || !pickerRef.current ||
          useMissionStore.getState().tasks[guard.taskId]?.mission_id !== latest.id ||
          !bindings.includes(binding) || !canAssignTask(binding, props.task.kind)) return null;
        if (!latest.policy.allowed_binding_ids.includes(binding.id)) return null;
        if (!taskActionGuardHolds(useMissionStore.getState(), guard)) return null;
        return client.missionTaskControl({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          task_id: props.task.id,
          action: props.action,
          binding_id: binding.id,
          expected_binding_revision: bindingRevision,
        });
      };
      // 미션 revision과 별개로 연결 설정이 바뀔 수 있다. 충돌 후 재전송도 다시 확인한다.
      const checkedSelection = async (latest: Mission) => {
        let fresh: Binding[];
        // 조회를 시작한 뒤 저장된 연결은 응답 내용이 이전 선택과 같아도 확정하지 않는다.
        try {
          fresh = (await client.bindingList()).bindings;
        } catch (cause) {
          if (sessionCurrent() && pickerRef.current) {
            setSelected(null);
            setInterruptedAction(allowOnly ? "allow" : props.action);
            setCatalog({ status: "failed", cause });
          }
          return;
        }
        if (catalog.status !== "ready" || !catalog.current() || !pickerRef.current) return;
        if (edited) {
          if (selected === binding) setSelectionNotice({ updatedId: binding.id, cleared: true });
          refreshCatalog();
          return;
        }
        const showFreshCatalog = () => {
          setSelected(null);
          setCatalogChanged(false);
          setCatalog({ ...catalog, bindings: fresh, beforeRefresh: props.action === "retry"
            ? availableAssignments(catalog.bindings, props.task.kind) : undefined });
          setBindingErrors(errors => props.action === "retry" ? retainedRejections(errors, fresh) : new Map());
        };
        const current = fresh.find(item => item.id === binding.id);
        if (!current || !sameBindingSelection(binding, current) || !canAssignTask(current, props.task.kind)) {
          // The task and its binding ID can stay unchanged while another window edits the model.
          notifyBindingEdited(client, binding.id);
          showFreshCatalog();
          if (!allowOnly && (selected === binding || (props.action === "retry" && !current?.enabled))) {
            setSelectionNotice({ updatedId: binding.id });
          }
          setPickerError({ code: null, reasonCode: null, detail: null, action: null, selectionChanged: true,
            message: t("missions.detail.bindingChanged") });
          return;
        }
        if (useMissionStore.getState().missions[latest.id]?.revision !== latest.revision) throw new StaleActionError();
        // 다른 창에서 팀 연결의 지원 기능이 바뀌어도 정책 변경은 거절된다. 최신 목록에서 복구 대상을 보여 준다.
        if (allowOnly && findTeamBlocker(latest, fresh)) {
          showFreshCatalog();
          return;
        }
        if (!allowOnly && usesCodexLogin(current)) {
          await checkCodexSession(client, current, [props.task.kind], latest.policy);
          if (edited || !sessionCurrent() || !pickerRef.current ||
              useMissionStore.getState().missions[latest.id]?.revision !== latest.revision) throw new StaleActionError();
        }
        const request = submit(latest, current.revision);
        if (!request) throw new StaleActionError();
        return request;
      };
      if (!manageBindings && usesCodexLogin(binding)) {
        await checkCodexSession(client, binding, [props.task.kind], props.mission.policy);
        if (edited || !sessionCurrent() || !pickerRef.current) throw new StaleActionError();
      }
      const result = await mutateWithResync<MutationResult | undefined>(
        props.mission.id, manageBindings ? checkedSelection : submit, sessionCurrent,
      );
      // 선택기를 닫았어도 같은 연결에 저장된 변경은 관제 목록에 반영한다.
      if (!result || !connected()) return;
      await syncMissionFromHint(props.mission.id, result.event_seq);
      if (allowOnly) {
        if (sessionCurrent() && pickerRef.current) {
          setAdditionalExpanded(null);
          setSelected(null);
          setGrant({ binding, revision: result.revision, changed: edited });
        }
        return;
      }
      // 재시도가 성공하면 할 일 상태와 함께 action이 바뀌어 연결 목록을 새로 읽는다. 목록 세션으로 판단하면 선택기가 남는다.
      if (!connected() || !pickerRef.current) return;
      props.onDone?.(binding.id);
      // 할 일을 바꾸면 이전 선택기는 사라지지만 RunDetail의 열림 상태는 공유된다.
      // 늦게 끝난 배정이 새로 연 선택기를 닫지 않도록 요청한 선택기가 남아 있을 때만 닫는다.
      if (pickerRef.current) props.onClose();
    } catch (cause) {
      if (sessionCurrent()) {
        const failure = withSessionEffort(t, missionError(t, cause, props.mission.id), allowOnly ? undefined : binding.effort);
        if (retryPathError(failure) && props.action === "retry"
          && !allowOnly && pickerRef.current && taskActionGuardHolds(useMissionStore.getState(), guard)) {
          props.onWorkspaceCollision?.(failure, guard);
        }
        if (failure.reasonCode === "planning_base_unavailable" && props.action === "retry"
          && props.onPlanningBaseUnavailable && pickerRef.current) {
          if (taskActionGuardHolds(useMissionStore.getState(), guard)) {
            props.onPlanningBaseUnavailable(failure, guard);
          }
          return;
        }
        if (failure.reasonCode === "binding_revision_changed" || failure.reasonCode === "unsupported_binding_revision") {
          if (failure.reasonCode === "binding_revision_changed") notifyBindingEdited(client, binding.id);
          setSelected(null);
          setCatalog({ status: "failed", cause });
        } else {
          // 선택 후 확정하는 재시도에서는 일시적 오류도 해당 연결에만 표시한다.
          const transient = isTransientRequestError(failure);
          const forBinding = !allowOnly && (rejectsBinding(failure) || (trackSelection && transient));
          if (forBinding) {
            if (trackSelection) pendingErrorFocus.current = failure;
            // 마지막 대안까지 거절되면 사용자가 이전에 접어 둔 추가 연결도 다시 보여 준다.
            if (props.action === "retry" && rejectsBinding(failure) &&
              !bindings.some(other => other !== binding && isAlternative(other) &&
                !(failure.action === "login" && sameAuthSettings(binding, other)))) {
              setAdditionalExpanded(null);
            }
            setBindingErrors(previous => new Map(previous).set(binding, failure));
            // 거절된 연결의 '방금 허용' 안내는 새로고침으로 거절 표시를 지워도 되살리지 않는다.
            if (rejectsBinding(failure)) setGrant(current => current?.binding.id === binding.id ? null : current);
          }
          // 정책 변경은 팀 전체를 검사하므로 선택한 연결의 인증 문제로 단정하지 않는다.
          if (!trackSelection || !forBinding) {
            const notice = allowOnly ? { ...failure, policyUpdate: true }
              : forBinding || transient ? { ...failure, requestBinding: binding } : failure;
            if (props.action === "retry") pendingErrorFocus.current = notice;
            setPickerError(notice);
          }
        }
      }
    } finally {
      unsubscribe();
      props.taskControl?.end();
      // 재연결 뒤 시작한 새 요청의 잠금은 이전 응답이 해제하지 않는다.
      if (submitting.current === connected) {
        submitting.current = null;
        setBusy(false);
      }
    }
  };

  const reloadBindings = () => {
    // 로그인 등 외부 조치 후 사용자가 직접 새로고침하면 이전 거절 표시도 초기화한다.
    setBindingErrors(new Map());
    // 검색 중이면 다시 입력하거나 아래쪽 방향키로 갱신된 결과를 탐색할 수 있게 한다.
    (searchRef.current ?? cliRef.current ?? pickerRef.current)?.focus();
    refreshCatalog();
  };

  const openBindingSettings = (target: Binding, focusEffort = false) => {
    props.onClose();
    useWorkbenchStore.getState().openSettings("missions", target.id, {
      missionId: props.mission.id, taskId: props.task.id,
      // 설정이 열리기 전에 다른 창에서 재시도해도 원래 실패만 검토한다.
      ...(props.action === "retry" && { retryGuard: guard }),
      ...(focusEffort && { retryAttempt: guard.attemptCount, focusEffort: true }),
    });
  };
  const authSettingsButton = (binding: Binding) => props.onOpenSettings && manageBindings && (
    <button type="button" disabled={locked} onClick={() => openBindingSettings(binding)}>
      {t("missions.detail.openAuthBinding", { model: connectionLabel(binding) })}
    </button>
  );

  const cancel = () => {
    if (busy) return;
    props.onClose();
    if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) opener.focus();
  };

  const resync = () => {
    cancel();
    void useMissionStore.getState().syncMission(props.mission.id);
  };

  const conflict = props.action === "retry" ? retryPathConflict(pickerError) ?? props.pathConflict : undefined;
  const retryHint = conflict === "git" ? "missions.detail.retryGitConflict"
    : conflict === "workspace" ? "missions.detail.retryOnPickAfterMove" : "missions.detail.retryOnPick";
  const inlineError = trackSelection && selectionAvailable && !pickerError && !!bindingError;
  const confirmSelection = (target: Binding, allowOnly = false) => (
    <button type="button" className="primary" key={allowOnly ? "allow" : "retry"}
      ref={target === reviewTarget && target === added ? addedButton : undefined}
      aria-describedby={[showComparison ? comparisonId : costHint && costHintId,
        (inlineError || (target === reviewTarget && requestBinding === target)) && errorId].filter(Boolean).join(" ") || undefined}
      data-model-option={target === reviewTarget ? target.id : undefined}
      data-from-settings={target === reviewTarget ? "" : undefined}
      data-testid={allowOnly ? "allow-retry-model" : props.action === "retry" ? "confirm-model-retry" : "confirm-model-assignment"}
      disabled={locked} onClick={event => {
        // 목록 선택이나 허용을 더블클릭한 경우 두 번째 클릭으로 재시도하지 않는다.
        if (event.detail <= 1) void pick(target, allowOnly);
      }}>
      {t(allowOnly ? "missions.detail.allowBinding" : conflict ? "missions.detail.actionRetryAfterMove"
        : props.action === "reassign" ? "missions.office.assign" : "missions.detail.retryWithSelected")}
      {!showComparison && <> · {retryLabel(target, true)}</>}
    </button>
  );
  const editHint = reviewing && sameAttempt && !needsSync && !disconnected && catalog.status === "ready" ? hint : undefined;
  const renderPicker = (content: JSX.Element) => (
    <div className="mission-inline-confirm mission-reassign-picker" data-testid="reassign-picker"
      data-retry-review={reviewTarget ? "" : undefined}
      id={props.id} ref={pickerRef} role="group" aria-labelledby={titleId} aria-describedby={scopeId} tabIndex={-1}
      onKeyDown={event => {
        // 검색창에서 Enter를 길게 눌러도 이동한 버튼을 실행하거나 방금 펼친 사유를 접지 않는다.
        if (event.key === "Enter" && event.repeat && event.target instanceof Element &&
          event.target.matches("button, summary[data-model-reason]")) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.target === clearSearchRef.current) return resetSearch();
        if (!event.repeat) cancel();
      }}>
      {content}
    </div>
  );

  if (targetChanged && !busy && !disconnected) {
    return renderPicker(<>
      <MissionErrorNotice messageId={titleId} error={missionError(t, new StaleActionError())} onAction={resync} />
      <button type="button" aria-keyshortcuts="Escape" onClick={cancel}>{t("missions.common.close")}</button>
    </>);
  }

  // 연결별 오류는 확정 버튼에 연결하고, 정책·동기화 등 공통 안내는 목록 끝에 둔다.
  const retryModel = props.action === "retry" && requestBinding ? connectionLabel(requestBinding) : undefined;
  const prior = !error && (!selectionAvailable || selected === checkedBinding) ? session : undefined;
  const editEffortButton = (target: Binding) => <button type="button" className="link"
    data-testid="edit-retry-effort" disabled={locked} onClick={event => {
      if (event.detail > 1 || locked || !sessionCurrent() || !taskActionGuardHolds(useMissionStore.getState(), guard)) return;
      openBindingSettings(target, true);
    }}>{t("missions.detail.editRetryEffort")}</button>;
  const rejected = error?.reasonCode === "codex_effort" ? requestBinding
    : prior?.error.reasonCode === "codex_effort" ? checkedBinding : null;
  const editReviewedEffort = !!reviewTarget && rejected === reviewTarget && usesCodexLogin(reviewTarget) && !catalogChanged;
  const repairTarget = rejected && usesCodexLogin(rejected) && confirmBeforeSubmit &&
    !reviewing && !browsing && !disconnected && !needsSync && !catalogChanged ? rejected : null;
  // A filter can hide the default or the only other saved level. Compare only
  // permitted, unambiguous choices. This path never probes, grants or dispatches.
  const comparisonPool = repairTarget && !bindings.includes(repairTarget) ? [repairTarget, ...bindings] : bindings;
  const alternatives = repairTarget ? effortVariants(repairTarget, comparisonPool, props.task).filter(item =>
    item.effort !== repairTarget.effort && isAlternative(item) && !bindingErrors.has(item)) : [];
  const fallback = alternatives.find(item => !item.effort);
  const single = fallback ?? (alternatives.length === 1 ? alternatives[0] : undefined);
  const replacingEffortMenu = !fallback && alternatives.length > 0 && repairTarget === selected;
  const compareEffortChoice = (choice: Binding) => {
    if (!repairTarget || locked || !sessionCurrent() || !taskActionGuardHolds(useMissionStore.getState(), guard)) return;
    flushSync(() => {
      if (!visibleBindings.includes(choice)) {
        setFilters({ query: effortQuery([repairTarget, choice]), runtime: matchesRuntime(choice) ? runtime : undefined });
      }
      // A rejection supplied by the failed run is not a user selection.
      selectBinding(choice, repairTarget === selected);
    });
    (effortSelect.current ?? optionButton(choice) ?? pickerRef.current)?.focus();
  };
  const effortRepair = repairTarget && <>
    {single ? <button type="button" data-testid={fallback ? "compare-default-effort" : "compare-saved-effort"}
      disabled={locked} onClick={event => {
        if (event.detail <= 1) compareEffortChoice(single);
      }}>{fallback ? t("missions.detail.compareDefaultEffort")
        : t("missions.detail.compareSavedEffort", { effort: single.effort ?? defaultEffortLabel })}</button>
      : alternatives.length > 1 && <label className="mission-retry-effort">
        {t("missions.detail.sameModelEffort")}
        <select data-testid="compare-saved-effort" disabled={locked} value="" onChange={event => {
          const next = alternatives.find(item => item.id === event.target.value);
          if (next) compareEffortChoice(next);
        }}>
          <option value="" disabled>{t("missions.detail.chooseEffortToCompare")}</option>
          {alternatives.map(item => <option key={item.id} value={item.id}>{item.effort}</option>)}
        </select>
      </label>}
    {!fallback && (retryEffortSettings ? editEffortButton(repairTarget)
      : props.action === "reassign" && props.onOpenSettings && manageBindings &&
        <button type="button" disabled={locked} onClick={() => openBindingSettings(repairTarget)}>
          {t("missions.detail.editEffort")}
        </button>)}
  </>;
  const recoveryActions = (
    <>
      {error && !needsSync ? <MissionErrorNotice key={pickerError ? "picker" : selected?.id} error={error} messageId={errorId}
        heading={pickerError?.policyUpdate ? t("missions.detail.allowBindingFailed")
          : retryModel ? t("missions.detail.retryRequestFailed", { model: retryModel }) : undefined}
        actionContext={retryModel}
        messageRef={inlineError || props.action === "retry" ? errorMessage : undefined} loginBinding={loginBinding}
        onAction={error.action === "resync" ? resync : undefined} /> : null}
      {requestBinding && error && effortRepair}
      {loginBinding && authSettingsButton(loginBinding)}
      {canRefreshBindings && (!reviewTarget || catalogChanged || error) && <>
        {catalogChanged && (
          <p role="status" id={refreshHintId}>
            {t(selectionAvailable ? "missions.detail.otherBindingChanged" : "missions.detail.catalogChanged")}
          </p>
        )}
        <button type="button" disabled={locked} onClick={reloadBindings}
          data-model-recovery={missingTeamWarning && blockedAdditions.length ? "refresh" : undefined}
          aria-describedby={catalogChanged ? refreshHintId : undefined}>
          {t("missions.detail.refreshBindings")}
        </button>
      </>}
    </>
  );

  return renderPicker(
    <>
      <p id={titleId}>{t(reviewTarget ? "missions.detail.reviewRetry"
        : browsing ? "missions.detail.chooseForReview"
        : reviewing ? "missions.settings.retryTitle"
        : directApproval ? (props.questionId ? "missions.decision.allowForReply" : "missions.decision.blocked.allowFirst")
        : filtering && !visibleSupported ? "missions.detail.reassignPick"
        : props.questionId ? "missions.decision.reassignHint"
        : props.blockedDecision ? "missions.decision.blocked.pickModel"
        : repairTarget && retryEffortSettings && !bindings.length ? "missions.detail.sameModelEffort"
        : approvalNeeded && !needsSync ? "missions.decision.failure.allowFirst"
        : props.failureDecision ? (conflict === "workspace" ? retryHint : conflict ? "missions.detail.reassignPick" : "missions.decision.failure.retryHint")
        : repairHold ? "missions.detail.reviewRepair"
        : confirmAssignment ? "missions.detail.compareAssignment"
        : !props.office && props.action === "reassign" && !disconnected && !needsSync && !checking && visibleSupported
          ? "missions.detail.assignOnPick" : "missions.detail.reassignPick")}</p>
      {replacedRun && !selectionAvailable && !needsSync && !disconnected &&
        <p className="muted">{t("missions.detail.replacedAttempt")} · {runModelText(replacedRun)}</p>}
      <p className="muted" id={scopeId} title={props.task.title}>
        #{props.task.ordinal + 1} · {t("missions.detail.reassignScope", { role: roleLabel(t, props.task.role) })}
        {conflict === "git" && <> · {t(retryHint)}</>}
      </p>
      {prior && checkedBinding && <>
        <p className="muted" role="status" data-testid="retry-session-issue">
          {connectionLabel(checkedBinding)} · {prior.error.message}
        </p>
        {effortRepair}
      </>}
      {(removed || selectionNotice === "policy" || (updateNotice?.cleared && !hiddenGrant && !missingGrant && !disabledGrant)) &&
        !selectionAvailable && catalog.status === "ready" && !needsSync && !disconnected &&
        <p role="status">{removed
          ? t("missions.detail.bindingPermissionRemoved", { model: connectionLabel(removed) })
          : t(selectionNotice === "policy" ? "missions.detail.selectionClearedByPolicy" : "missions.detail.selectionCleared")}</p>}
      {reviewTarget && <>
        {comparison(reviewTarget)}
        {!error && showAuthWarning(reviewTarget) && authSettingsButton(reviewTarget)}
        {directApproval && <p>{t("missions.settings.retryAllowHint")}</p>}
      </>}
      {reviewing && catalog.status === "ready" && !fromSettings && !needsSync && !pickerError &&
        <p role="alert">{t("missions.detail.reviewBindingUnavailable")}</p>}
      {reviewing && fromSettings && !acceptsModel(fromSettings) && !needsSync && !disconnected &&
        <p role="alert">{t("missions.detail.reviewChangeRequired")}</p>}
      {reviewing && fromSettings && acceptsModel(fromSettings) && !canAddBindings && !needsSync && !disconnected &&
        !props.mission.policy.allowed_binding_ids.includes(fromSettings.id) &&
        <p role="status">{t("missions.detail.reviewAllowPaused")}</p>}
      {added && visibleBindings.includes(added) && !error && !selectionAvailable && !busy && !checking &&
        <p role="status">{t("missions.detail.bindingAllowed", { model: connectionLabel(added) })}</p>}
      {checking && !needsSync && <p role="status">{t("missions.sync.loading")}</p>}
      {!checking && !needsSync && !props.office && !browsing && props.action === "retry" && !props.failureDecision && visibleSupported &&
        conflict !== "git" && (!reviewTarget || conflict === "workspace") &&
        <p className="muted">{t(retryHint)}</p>}
      {!needsSync && !disconnected && (searchable || runtimes.length > 0 || showRuntime || showEffort) &&
        <div className="mission-model-search">
          {(showRuntime || runtimes.length === 1) && <label className="mission-model-cli">
            AI CLI
            {showRuntime ? <select ref={cliRef} aria-label={t("missions.detail.filterCli")} value={runtime ?? ""}
              aria-describedby={filtering && catalog.status === "ready" ? searchStatusId : undefined}
              disabled={busy || props.taskControl?.busy || catalog.status !== "ready"}
              onChange={event => search(query, { runtime: runtimes.find(item => item === event.target.value), effort })}>
              <option value="">{t("missions.detail.allCli")}</option>
              {runtime && !runtimes.includes(runtime) && <option value={runtime} disabled>{runtimeNames[runtime]}</option>}
              {runtimes.map(item => <option key={item} value={item}>{runtimeNames[item]}</option>)}
            </select> : <strong>{runtimeNames[runtimes[0]]}</strong>}
          </label>}
          {showEffort && <select aria-label={t("missions.detail.filterEffort")} value={effort ?? "*"}
            aria-describedby={filtering && catalog.status === "ready" ? searchStatusId : undefined}
            disabled={busy || props.taskControl?.busy || catalog.status !== "ready"}
            onChange={event => search(query, { runtime, effort: event.target.value === "*" ? undefined : event.target.value })}>
            <option value="*">{t("missions.detail.allEfforts")}</option>
            {effort !== undefined && !efforts.includes(effort) &&
              <option value={effort} disabled>Effort {effort || defaultEffortLabel}</option>}
            {efforts.map(item => <option key={item} value={item}>Effort {item || defaultEffortLabel}</option>)}
          </select>}
          {searchable && <input ref={searchRef} type="search" disabled={busy || props.taskControl?.busy} value={query} autoComplete="off"
            onFocus={() => setFilters(current => ({ ...current, query: current?.query ?? "", keepSearch: true }))}
            aria-label={t("missions.detail.modelSearch")} placeholder={t("missions.detail.modelSearch")}
            aria-describedby={catalog.status === "ready" && filtering ? searchStatusId : undefined}
            onChange={event => search(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Escape" && (query || filteredBySetting)) {
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat) return;
                if (query) search("");
                else clearSearch();
              } else if (event.key === "Enter" || event.key === "ArrowDown") {
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat) return;
                if (noMatches && event.key === "ArrowDown") clearSearchRef.current?.focus();
                else focusMatch();
              }
            }} />}
          {(filteredBySetting || noMatches || hiddenGrant || hiddenAlternative) && <button type="button" ref={clearSearchRef}
            aria-describedby={hiddenAlternative && catalog.status === "ready" ? searchStatusId : undefined}
            onClick={() => revealTarget ? revealOption(revealTarget) : resetSearch()}
            disabled={busy || props.taskControl?.busy}>{hiddenAlternative
              ? t("missions.detail.revealAlternative") : revealTarget
              ? t("missions.detail.revealUpdated") : otherEfforts
              ? t("missions.detail.clearEffortFilter", { count: otherEfforts })
              : otherRuntimes ? t("missions.detail.clearCliFilter", { count: otherRuntimes })
              : clearBoth ? t("missions.detail.clearModelFilters", { count: queryMatches.length })
              : t(filteredBySetting && !clearQueryOnly ? "missions.list.resetFilters" : "missions.groups.clearSearch")}</button>}
          {catalog.status === "ready" && filtering && <small id={searchStatusId} className="muted" role="status" tabIndex={unavailableOnly ? -1 : undefined}
            data-model-reason={unavailableOnly && !unavailableCount && !recoveryMatch ? "" : undefined}>
            {matchCount ? matchSummary() : otherEfforts ? (runtime
                ? t("missions.detail.noCliEffort", { cli: runtimeNames[runtime] })
                : t("missions.detail.noMatchingEffort"))
                : otherRuntimes && runtime ? t("missions.detail.noMatchingCli", { cli: runtimeNames[runtime] })
                : clearBoth ? t("missions.detail.modelFiltersHideMatches")
                : filteredBySetting && !clearQueryOnly && options.length ? t("missions.detail.noFilteredModels")
                : <>{t(options.length ? "missions.detail.noModelMatches" : emptyLabel)} {t("missions.groups.clearSearchHint")}</>}
            {sharedAuthCount > 0 && <> · {t("missions.detail.sharedAuthMatches", { count: sharedAuthCount })}</>}
            {hiddenGrant && <> {t("missions.detail.updatedBindingHidden", { model: connectionLabel(hiddenGrant, true) })}</>}
            {hiddenAlternative && <><br />
              {t(availableToAdd.includes(hiddenAlternative)
                ? "missions.detail.alternativeNeedsApproval" : "missions.detail.alternativeAllowed")}
              {" · "}<bdi style={{ overflowWrap: "anywhere" }}>{connectionLabel(hiddenAlternative, true)}</bdi>
            </>}
          </small>}
          {searchAuthShortcut && otherAuthButton}
        </div>}
      {!needsSync && props.office && visibleSupported && <div className="office-drag"
        draggable={!locked} onDragStart={event => {
          event.dataTransfer.setData("application/x-iyagi-task", props.task.id);
          event.dataTransfer.effectAllowed = "copy";
        }}>{props.task.title} · {t("missions.office.drag")}</div>}
      {disconnected ? (
        <p role="status">{t("missions.control.offline")}</p>
      ) : needsSync ? (
        <div>
          <p role="status">{t(refreshing ? "missions.sync.loading"
            : awaitingPolicy ? "missions.detail.bindingSyncPending" : "missions.detail.reassignSyncRequired")}</p>
          <button type="button" disabled={refreshing} data-testid="reassign-sync"
            onClick={() => {
              pickerRef.current?.focus();
              setPickerError(null);
              void useMissionStore.getState().syncMission(props.mission.id);
            }}>{t("missions.error.action.resync")}</button>
        </div>
      ) : catalog.status === "loading" ? (
        <p className="muted" role="status">{t("missions.detail.reassignLoading")}</p>
      ) : loadError?.reasonCode === "unsupported_binding_revision" ? (
        <MissionErrorNotice error={loadError} />
      ) : loadError?.reasonCode === "binding_revision_changed" ? (
        <div role="alert">
          <p>{t("missions.detail.bindingRevisionChanged")}</p>
          <button type="button" data-catalog-reload="" onClick={reloadBindings}>{t("missions.detail.refreshBindings")}</button>
        </div>
      ) : loadError ? (
        <MissionErrorNotice
          heading={interruptedAction ? t(interruptedActionLabels[interruptedAction]) : undefined}
          error={{ ...loadError, message: t("missions.detail.reassignLoadFailed"), action: "retry" }}
          actionContext={t("missions.detail.refreshBindings")}
          retryLabel={t("missions.detail.refreshBindings")}
          onRetry={reloadBindings}
        />
      ) : reviewTarget ? (
        confirmSelection(reviewTarget, directApproval)
      ) : !reviewing && !filtering && bindings.length === 0 && !approvalNeeded ? (
        repairTarget && retryEffortSettings ? null : <p className="muted" role="status">{t(emptyLabel)}</p>
      ) : (
        visibleBindings.map((binding) => {
          const supported = canAssignTask(binding, props.task.kind);
          const unavailable = supported ? "" : unavailableReason(binding);
          const option = (
            <button
              key={binding.id}
              data-model-option={binding.id}
              data-from-settings={binding === fromSettings || undefined}
              ref={binding === added ? addedButton : undefined}
              type="button"
              aria-pressed={confirmBeforeSubmit ? selected === binding : undefined}
              aria-controls={showComparison && selectionAvailable && binding === selected ? comparisonId : undefined}
              onDragOver={event => {
                if (props.office && supported && !event.currentTarget.disabled &&
                  event.dataTransfer.types.includes("application/x-iyagi-task")) event.preventDefault();
              }}
              onDrop={event => {
                if (!props.office || !supported || event.currentTarget.disabled ||
                  event.dataTransfer.getData("application/x-iyagi-task") !== props.task.id) return;
                event.preventDefault();
                selectBinding(binding);
              }}
              disabled={locked || !supported}
              title={supported
                ? props.office ? t("missions.office.drag")
                  : confirmAssignment ? t("missions.detail.compareAssignment")
                  : repairHold ? t("missions.detail.reviewRepair")
                  : browsing ? t("missions.detail.chooseForReview")
                  : props.questionId ? t("missions.decision.reassignHint")
                  : props.blockedDecision ? t("missions.decision.blocked.pickModel")
                  : conflict ? t(retryHint)
                  : t(props.action === "retry" ? "missions.detail.reassignRetryTitle" : "missions.detail.reassignOnlyTitle", { model: binding.model_id })
                : unavailable}
              onClick={event => {
                if (confirmBeforeSubmit) {
                  event.currentTarget.focus({ preventScroll: true });
                  selectBinding(binding);
                  return;
                }
                void pick(binding);
              }}
            >
              {props.office && <svg width="44" height="36" viewBox="80 0 56 46" aria-hidden="true">
                <use href="#office-bot" width="160" height="100" />
              </svg>}
              {optionLabel(binding)}
              {recommended?.binding === binding && <small className="office-recommendation">
                {t("missions.office.recommended")}
                {recommended.remaining !== undefined && <> · {t("missions.office.remaining", { percent: Math.floor(recommended.remaining * 100) / 100 })}</>}
                {!!recommended.recent && <> · {t("missions.office.succeededHere")}</>}
                {!recommended.recent && recommended.successes > 0 && <> · {t("missions.office.successCount", { count: recommended.successes })}</>}
              </small>}
              {binding === assigned && <> · {t("missions.detail.assignedConnection")}</>}
              {binding === added && <> · {t("missions.detail.newlyAllowed")}</>}
              {!supported ? <> — {unavailable}</> : null}
            </button>
          );
          // 선택한 모델 바로 다음에 강도 조정과 확정을 둔다.
          return (
            <Fragment key={binding.id}>
              {option}
              {showComparison && selectionAvailable && binding === selected && (
                <div className="mission-retry-selection" ref={selectionRef}>
                  {comparison(binding)}
                  {otherAuthButton}
                  {selectedSharesAuth && !error && !reviewing && !revealTarget && !visibleAlternative &&
                    authSettingsButton(binding)}
                  {variants.length > 0 && !replacingEffortMenu && <label className="mission-retry-effort">
                    {t("missions.detail.sameModelEffort")}
                    <select ref={effortSelect} disabled={locked} value={binding.id}
                      aria-describedby={comparisonId} onChange={event => {
                        const next = variants.find(item => item.id === event.target.value);
                        if (!next || locked || !sessionCurrent() || !taskActionGuardHolds(useMissionStore.getState(), guard)) return;
                        flushSync(() => selectBinding(next, true));
                        (effortSelect.current ?? optionButton(next) ?? pickerRef.current)?.focus();
                      }}>
                      {variants.map(item => <option key={item.id} value={item.id}>
                        {effortLabel(item)}{repeatsFailure(item) && " · " + failureMarker(item)}{optionHint(item)}
                      </option>)}
                    </select>
                  </label>}
                  {hiddenLevels > 0 && !replacingEffortMenu && <button type="button" className="link" data-testid="show-retry-efforts"
                    disabled={locked} onClick={event => {
                      if (event.detail > 1 || locked || !sessionCurrent() || !taskActionGuardHolds(useMissionStore.getState(), guard)) return;
                      // Relax only the filters that hide levels. The choice and its error stay attached.
                      flushSync(() => setFilters({ runtime, query: effortQuery(allVariants) }));
                      (effortSelect.current ?? optionButton(binding))?.focus();
                    }}>{t("missions.detail.showHiddenEfforts", { count: hiddenLevels })}</button>}
                  {offerEffortSettings && editEffortButton(binding)}
                  {confirmSelection(binding)}
                  {inlineError && recoveryActions}
                </div>
              )}
              {!showComparison && selectionAvailable && binding === selected && (
                <>
                  {costHint && <p role="status" id={costHintId} data-testid="retry-cost-hint">{costHint}</p>}
                  {otherAuthButton}
                  {confirmSelection(binding)}
                  {inlineError && recoveryActions}
                </>
              )}
              {!supported && binding !== settingsTarget && manageBindings && props.onOpenSettings && (
                <button type="button" data-model-recovery={binding.id} disabled={locked} onClick={() => openBindingSettings(binding)}>
                  {t("missions.detail.openAuthBinding", { model: connectionLabel(binding) })}
                </button>
              )}
            </Fragment>
          );
        })
      )}
      {!needsSync && missingTeamWarning && <p role="status">{missingTeamWarning}</p>}
      {!needsSync && !disconnected && missingGrant &&
        <p role="status">{t("missions.settings.bindingGone")}</p>}
      {!needsSync && settingsTarget && <p role="status" tabIndex={recoveryMatch ? -1 : undefined}
        data-model-reason={recoveryMatch ? "" : undefined}>
        {settingsTarget === blockingBinding && roleWarning ? roleWarning
          : settingsTarget === invalidAssignment ? t("missions.team.repairConnection", { model: connectionLabel(settingsTarget) })
          : settingsTarget === disabledGrant ? t("missions.detail.disabledGrant", { model: connectionLabel(settingsTarget) })
          : t(settingsTarget === disabledAssignment ? "missions.detail.disabledAssignment" : "missions.detail.disabledTeamBinding",
          { model: connectionLabel(settingsTarget) })}
      </p>}
      {!needsSync && !reviewTarget && visibleAdditional.length > 0 && <>
        {!directApproval && !filtering && <button type="button" disabled={locked} aria-expanded={showAdditional}
          onClick={() => setAdditionalExpanded(!showAdditional)}>
          {t(showAdditional ? "missions.detail.hideBindings" : "missions.detail.moreBindings", { count: additional.length })}
        </button>}
        {(directApproval || filtering || showAdditional) && <div>
          {!directApproval && !browsing && <p>{t("missions.detail.allowBindingHint")}</p>}
          {visibleAdditional.map(binding => <button type="button" key={binding.id} data-model-option={binding.id}
            data-from-settings={binding === fromSettings || undefined}
            disabled={locked} onClick={() => void pick(binding, true)}>
            {t(browsing ? "missions.detail.allowNeeded" : "missions.detail.allowBinding")} · {optionLabel(binding)}
          </button>)}
        </div>}
      </>}
      {!needsSync && !disconnected && unavailableCount > 0 && <details ref={unavailableRef} data-testid="unavailable-bindings"
        key={filtering ? "filtered" : "all"} open={filtering || browsing || undefined}>
        <summary data-model-reason="">{t("missions.detail.unavailableBindings", { count: unavailableCount })}</summary>
        {blockedAdditions.length > 0 && <div>
          <p>{!blockingBinding ? t("missions.detail.addRequiresTeam")
            : roleWarning ? t("missions.detail.addRequiresRoleSupport", { model: connectionLabel(blockingBinding) })
            : t("missions.detail.addBlockedByTeam", { model: connectionLabel(blockingBinding) })}</p>
          <ul>{blockedAdditions.map(binding => <li key={binding.id}>{connectionLabel(binding)}</li>)}</ul>
          {props.onOpenSettings && blockingBinding && settingsTarget !== blockingBinding &&
            <button type="button" data-model-recovery={blockingBinding.id} disabled={locked}
              onClick={() => openBindingSettings(blockingBinding)}>
              {t("missions.detail.openAuthBinding", { model: connectionLabel(blockingBinding) })}
            </button>}
        </div>}
        {visibleUnavailable.map(binding => <div key={binding.id}>
          <p>{!binding.enabled && binding.id !== failedBinding?.id
            ? t(teamIds.has(binding.id) ? "missions.detail.disabledTeamBinding" : "missions.detail.disabledGrant",
              { model: connectionLabel(binding) })
            : <>{connectionLabel(binding)} · {unavailableReason(binding)}</>}</p>
          {props.onOpenSettings && <button type="button" data-model-recovery={binding.id} disabled={locked} onClick={() => openBindingSettings(binding)}>
            {t("missions.detail.openAuthBinding", { model: connectionLabel(binding) })}
          </button>}
        </div>)}
      </details>}
      {editHint && <button type="button" disabled={locked} data-testid="retry-edit-selection" onClick={() => {
        if (!sessionCurrent() || !taskActionGuardHolds(useMissionStore.getState(), editHint.guard)) return;
        props.onClose();
        useWorkbenchStore.getState().openSettings("missions", editHint.id, {
          missionId: props.mission.id, taskId: props.task.id,
          retryAttempt: editHint.guard.attemptCount, retryGuard: editHint.guard,
          ...(editReviewedEffort && { focusEffort: true }),
        });
      }}>{t(editReviewedEffort ? "missions.detail.editRetryEffort" : "missions.detail.editRetryModel")}</button>}
      {canExpandReview && <button type="button" disabled={locked} onClick={() => {
        pickerRef.current?.focus();
        setAdditionalExpanded(true);
        setExpandedHint(hint);
      }}>{t("missions.detail.showAllBindings")}</button>}
      {props.onOpenSettings && manageBindings && loadError?.reasonCode !== "unsupported_binding_revision" && <>
        {settingsTarget && <button type="button"
          data-model-recovery={recoveryMatch || recoverVisibleTarget || (blockedAdditions.length > 0 && settingsTarget === blockingBinding)
            ? settingsTarget.id : undefined}
          disabled={busy || props.taskControl?.busy} onClick={() => openBindingSettings(settingsTarget)}>
          {t(settingsTarget.enabled ? "missions.error.action.openSettings" : "missions.detail.openDisabledBinding")}
        </button>}
        {(!editHint || (canAddBindings && !canExpandReview)) && (props.action === "retry" || (!settingsTarget && !loginBinding)) &&
          <button type="button" disabled={busy || props.taskControl?.busy} onClick={() => {
            props.onClose();
            props.onOpenSettings?.(props.action === "retry" ? guard : undefined);
          }}>
            {t("missions.detail.manageBindings")}
          </button>}
      </>}
      {/* Closing mid-request would not stop it: the "cancelled" change would still land. */}
      <button type="button" disabled={busy} aria-keyshortcuts="Escape" onClick={cancel}>
        {t("missions.common.cancel")}
      </button>
      {!inlineError && recoveryActions}
    </>
  );
}
