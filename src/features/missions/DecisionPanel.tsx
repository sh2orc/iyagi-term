/**
 * DecisionPanel(05-ui §8): 결정 요청 한 건.
 *
 * 형식 고정: 상황 1문장 → (판단 자료: 계획 할 일·파일 변경·충돌 파일·영향 작업·
 * 자유 입력) → 선택지 버튼(각 버튼 아래 누르면 생기는 일 1줄, 패널 하단 고정)
 * → `자세히`(긴 경고/설명·원문).
 *
 * - 답변은 mission.decision.answer(option_id, answer_ref). 자유 입력은 artifact로
 *   올린 뒤 answer_ref로 보낸다. 전송은 mutateWithResync, 오류는 MissionErrorNotice.
 * - 저장됨/전달됨을 과장하지 않는다 — mutation 성공은 `답변됨`으로만 표시한다.
 * - obsolete 질문은 버튼 disabled + 현재 질문으로 가는 링크.
 * - 낭독(aria-live)은 배너가 맡는다 — 패널은 낭독 영역을 만들지 않는다.
 */

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import "./resultI18n";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Decision } from "../../generated/Decision";
import type { DecisionOption } from "../../generated/DecisionOption";
import type { Mission } from "../../generated/Mission";
import type { Role } from "../../generated/Role";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { authRecoveryHint, mentionsSignIn } from "./authRecovery";
import { bindingSupportsTask } from "./bindingSupport";
import { DisabledConnection } from "./DisabledConnection";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { uploadTextArtifact } from "./artifactUpload";
import { getMissionClient } from "./clientAccess";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { isCostDecision } from "./costs";
import { answerBusy, updateAnswer, useDecisionAnswer } from "./decisionAnswers";
import { MissionErrorNotice, missionError, retryPathConflict, retryPathError, StaleActionError, withSupportedActions } from "./errors";
import { FileChangeApproval, fileChangeRequest, approvalText } from "./FileChangeApproval";
import { openNewMissionFrom } from "./followUp";
import { blockedReasonLabel, decisionOptionEffect, decisionOptionLabel, distinctBindingNames, nextModelText, roleLabel, runModelText, runtimeNames } from "./labels";
import { RetryModel, retryBindingUnavailable } from "./RetryModel";
import { checkCodexSession, sessionDiagnosis, sessionResult, usesCodexLogin, withSessionEffort } from "./codexSession";
import { usePendingTaskControl } from "./usePendingTaskControl";
import { canAssignReply, canChangeBlockedModel, canRetryFailureWithModel, ModelReassignPicker } from "./ModelReassignPicker";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { isFinishedMissionState } from "./missionStatus";
import { mutateWithResync } from "./mutation";
import { RecoveryCoverageNotice } from "./RecoveryNotice";
import { agentRequest, isReconciledDecision, isReturnedQuestion, isTaskFailureDecision, planningSetupFailureKey, runInputs, selectOpenDecisions, selectPreviousInternalFailure, selectPriorAuthFailure,
  selectTaskActionGuard, taskActionGuardHolds } from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";
import { assignmentKey } from "./officeAssignment";
import { matchesReviewedBinding, matchesReviewedSession, notifyBindingEdited, retryAuthStatus, reviewedCodexSubscription,
  reviewedInstallationFailed, reviewedTaskUnsupported, sameReviewedSession, subscribeBindingEdits, useBindingCatalog, usePendingBindings } from "./usePendingBinding";
import { isInternalIntegration, newRequestId, useArtifactText } from "./viewUtils";
import "./decisions.css";

export interface DecisionPanelProps {
  mission: Mission;
  decision: Decision;
  /** 같은 결정이 배경의 미션 탭에도 열려 있을 수 있다. */
  office?: boolean;
  resumeReplyFrom?: RefObject<HTMLButtonElement | null>;
  /** obsolete 안내의 이동 대상(현재 open decision). */
  currentDecisionId: string | null;
  onJumpToCurrent: () => void;
  onAnsweredFocus?: () => void;
  /** 영향 작업 제목을 누르면 해당 할 일을 연다(MissionPage가 연결). */
  onOpenTask?: (taskId: string) => void;
  onOpenAttempt?: (run: Run) => void;
}

export { isReconciledDecision, isTaskFailureDecision };

export function isReviewRepairDecision(decision: Decision | null): boolean {
  return decision?.kind === "budget" && decision.options.some(o => o.id === "stop_review_repair");
}

export function isIntegrationConflictDecision(decision: Decision | null): boolean {
  return decision?.kind === "conflict" && decision.requesting_run_id != null;
}

const LIMIT_CODES = ["active_time_limit", "automatic_start_limit"] as const;
type LimitCode = (typeof LIMIT_CODES)[number];

/** 실행 예산(활성 시간/자동 시작) 결정이면 그 code. 영향 작업의 blocked_code, 없으면 질문 원문으로 판정한다. */
export function decisionLimitCode(decision: Decision, affected: readonly Task[], questionText: string | null): LimitCode | null {
  if (decision.kind !== "budget") return null;
  for (const task of affected) {
    const code = LIMIT_CODES.find((candidate) => task.blocked_code === candidate);
    if (code) return code;
  }
  if (questionText) {
    const code = LIMIT_CODES.find((candidate) => questionText.includes(`(${candidate})`));
    if (code) return code;
  }
  return null;
}

/** 모델 변경으로 풀 수 있는 실패 code. */
const MODEL_FAILURES = ["AUTH_REQUIRED", "MODEL_UNAVAILABLE", "CAPABILITY_UNSUPPORTED", "PROVIDER_RATE_LIMITED", "PROVIDER_UNAVAILABLE"];

function conflictPaths(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const paths: unknown = JSON.parse(text)?.conflict?.paths;
    return Array.isArray(paths) && paths.every((path): path is string => typeof path === "string") ? paths : [];
  } catch { return []; }
}

export interface ProposalTaskView {
  id: string;
  title: string;
  role: Role | null;
  required: boolean;
  dependsOn: string[];
  bindingId: string | null;
  replacementOf: string | null;
}

export interface ProposalView {
  tasks: ProposalTaskView[];
  retire: string[];
  rationaleRef: ArtifactRef | null;
}

/** 계획 결정의 질문 본문(PlanProposal JSON)을 화면용으로 파싱. 형식이 아니면 null. */
export function parsePlanProposal(text: string | null | undefined): ProposalView | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as { tasks?: unknown; retire_task_ids?: unknown; rationale_ref?: unknown };
  if (!Array.isArray(record.tasks)) return null;
  const tasks: ProposalTaskView[] = [];
  for (const raw of record.tasks) {
    if (!raw || typeof raw !== "object") return null;
    const task = raw as Record<string, unknown>;
    if (typeof task.id !== "string" || typeof task.title !== "string") return null;
    tasks.push({
      id: task.id,
      title: task.title,
      role: typeof task.role === "string" ? (task.role as Role) : null,
      required: task.required !== false,
      bindingId: typeof task.binding_id === "string" ? task.binding_id : null,
      replacementOf: typeof task.replacement_of === "string" ? task.replacement_of : null,
      dependsOn: Array.isArray(task.depends_on) ? task.depends_on.filter((id): id is string => typeof id === "string") : [],
    });
  }
  const retire = Array.isArray(record.retire_task_ids)
    ? record.retire_task_ids.filter((id): id is string => typeof id === "string")
    : [];
  const ref = record.rationale_ref as Partial<ArtifactRef> | undefined;
  const rationaleRef = ref && typeof ref === "object" && typeof ref.id === "string" && typeof ref.bytes === "string"
    ? (ref as ArtifactRef)
    : null;
  return { tasks, retire, rationaleRef };
}

/** decision.answer의 answer_ref 본문 상한(01-contracts §8: UTF-8 64 KiB). */
export const DECISION_ANSWER_MAX_BYTES = 64 * 1024;

export interface ProviderBlockedView {
  taskTitle: string | null;
  code: string | null;
  reportRef: ArtifactRef | null;
  attempt: number | null;
  message: string | null;
}

/** provider `blocked` 결정의 질문 본문(`{"kind":"provider_blocked",…}`)을 파싱. 형식이 아니면 null. */
export function parseProviderBlocked(text: string | null | undefined): ProviderBlockedView | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== "provider_blocked") return null;
  const str = (field: unknown) => (typeof field === "string" && field.length > 0 ? field : null);
  const num = (field: unknown) => (typeof field === "number" && Number.isFinite(field) ? field : null);
  const ref = record.report_ref as Partial<ArtifactRef> | null | undefined;
  return {
    taskTitle: str(record.task_title),
    code: str(record.code),
    reportRef: ref && typeof ref === "object" && typeof ref.id === "string" && typeof ref.bytes === "string" ? (ref as ArtifactRef) : null,
    attempt: num(record.attempt_count),
    message: str(record.message),
  };
}

/** 실패 결과 본문의 첫 줄(비어 있지 않은 줄, 200자 제한). */
function firstLine(text: string | null): string | null {
  if (!text) return null;
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0);
  if (!line) return null;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

type TextMode = "answer" | "revise" | "instruction" | null;

// 같은 결정 ID라도 질문이나 실행이 바뀌면 이전 답변을 그대로 재사용하지 않는다.
// 미션 revision은 무관한 변경에도 증가하므로 제외한다.
function productContext(decision: Decision, task: Task | null, nextAssignment: string | null, optionId: string | null = null) {
  if (decision.kind !== "product") return undefined;
  return JSON.stringify([
    decision.mission_id, decision.question_ref.id, decision.plan_revision, decision.candidate_id,
    decision.affected_task_ids, decision.requesting_run_id, task?.id, task?.binding_id,
    task?.active_run_id, task?.attempt_count, nextAssignment,
    optionId === null ? null : decision.options.find(option => option.id === optionId)?.label,
  ]);
}

export function DecisionPanel(props: DecisionPanelProps): JSX.Element {
  const { t, language } = useI18n();
  const decision = props.decision;
  const fieldId = props.office ? `office-${decision.id}` : decision.id;
  const [questionRetry, setQuestionRetry] = useState(0);
  const question = useArtifactText(decision.question_ref, questionRetry);
  const approval = decision.kind === "approval" ? approvalText(question.text)?.trim() : null;
  const fileChange = fileChangeRequest(approval);
  const approvalUnavailable = decision.kind === "approval" && (!approval || fileChange?.details_available === false);
  const { text, draftContext, draftBinding, assignmentDraft, busy, error: answerError, lastAnswer } = useDecisionAnswer(decision);
  /** option = change_model 선택지(재배정 후 답변), remedy = 실패 결정의 모델 변경(재배정+재시도). */
  const [pickerMode, setPickerMode] = useState<"option" | "remedy" | "question" | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [moreRecoveryId, setMoreRecoveryId] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [openingDraft, setOpeningDraft] = useState<string | null>(null);
  const composingRef = useRef(false);
  const limitsTrigger = useRef<HTMLButtonElement>(null);
  const limitsRef = useRef<HTMLDivElement | null>(null);
  // 보내는 동안 보내기·선택지 단추가 비활성이 되어 브라우저가 초점을 뺀다 — 끝나고 단추가 남아 있으면(실패) 그리로 돌려준다.
  const answerFocus = useRef<HTMLElement | null>(null);
  const conflictProgress = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const retryFocus = useRef<HTMLElement | null>(null);

  const obsolete = decision.state === "obsolete";
  const closed = obsolete || decision.state === "answered";
  const failure = isTaskFailureDecision(decision);
  const cost = isCostDecision(decision);
  const reconciled = isReconciledDecision(decision);
  const reviewRepair = isReviewRepairDecision(decision);
  const integrationConflict = isIntegrationConflictDecision(decision);
  const plan = decision.kind === "plan";
  // 이전 형식의 계획은 자세히에서 원문을 검토할 수 있다. 조회 전이거나 빈 본문이면 적용을 막는다.
  const planUnavailable = plan && !question.text?.trim();
  const paths = integrationConflict ? conflictPaths(question.text) : [];
  const affected = useMissionStore(useShallow((s) =>
    decision.affected_task_ids.map((id) => s.tasks[id]).filter((task): task is Task => task !== undefined)));
  const storeTasks = useMissionStore(useShallow((s) => (plan ? Object.values(s.tasks).filter((task) => task.mission_id === decision.mission_id) : [])));
  const task = decision.affected_task_ids.length === 1 ? affected[0] ?? null : null;
  const taskControl = usePendingTaskControl((failure || reconciled) ? task?.id ?? null : null);
  const controlBusy = taskControl.pendingAction !== null;
  const run: Run | null = useMissionStore((s) => (decision.requesting_run_id ? s.runs[decision.requesting_run_id] ?? null : null));
  const integrationRecovery = reconciled && task != null && isInternalIntegration(task);
  const limitCode = decisionLimitCode(decision, affected, question.text);
  const proposal = useMemo(() => plan ? parsePlanProposal(question.text) : null, [plan, question.text]);
  const planInfo = useMemo(() => {
    if (!proposal || (!proposal.retire.length && !proposal.tasks.some(task => task.dependsOn.length || task.replacementOf))) return null;
    const titles = new Map<string, string>();
    const previous = new Map<string, string>();
    const changes = new Map<string, { from: string; to: string }>();
    // 선행·제외 작업은 제안에 나온 첫 제목을 우선하고 나머지만 현재 작업에서 찾는다.
    for (const { id, title } of proposal.tasks) {
      if (!titles.has(id)) titles.set(id, title);
    }
    for (const { id, title, binding_id } of storeTasks) {
      if (!titles.has(id)) titles.set(id, title);
      if (binding_id) previous.set(id, binding_id);
    }
    for (const item of proposal.tasks) {
      const from = item.replacementOf && previous.get(item.replacementOf);
      if (from && item.bindingId && from !== item.bindingId) changes.set(item.id, { from, to: item.bindingId });
    }
    return { titles, changes, bindingIds: [...changes.values()].flatMap(({ from, to }) => [from, to]) };
  }, [proposal, storeTasks]);
  const planBindings = usePendingBindings(planInfo?.bindingIds ?? []);
  const rationale = useArtifactText(proposal?.rationaleRef ?? null);
  const failureRef = failure && run && run.mission_id === decision.mission_id && decision.affected_task_ids.includes(run.task_id)
    ? run.result_ref : null;
  const [failureRetry, setFailureRetry] = useState(0);
  const failureResult = useArtifactText(failureRef, failureRetry);
  const failureLine = useMemo(() => firstLine(failureResult.text), [failureResult.text]);
  const diagnosis = failureRef && sessionResult(run) ? sessionDiagnosis(t, failureResult.text, run?.binding_snapshot?.effort) : null;
  const sessionReason = diagnosis?.message;
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const missingRequest = (plan || decision.kind === "approval" || decision.kind === "product") && question.text === null;
  const questionWaiting = missingRequest && (offline || !getMissionClient());
  // Agent-supplied choices belong to the question, even if their IDs match daemon actions.
  const product = decision.kind === "product";
  const hasOption = (id: string) => !product && decision.options.some((option) => option.id === id);
  const secondaryRecovery = (id: string) => id === "stop_reconciled_mission" || id === "stop_mission" || id === "replan";
  const foldRecovery = props.office && decision.kind === "recovery" &&
    (hasOption("retry_with_instruction") || hasOption("retry_reconciled_task")) &&
    decision.options.some(option => secondaryRecovery(option.id));
  const hasAdjustOption = decision.kind === "budget" && hasOption("adjust_limits");
  const limitDecision = cost || reviewRepair || (hasAdjustOption && limitCode === null);
  const blockedInfo = decision.kind === "recovery" ? parseProviderBlocked(question.text) : null;
  const providerBlocked = decision.kind === "recovery"
    && (blockedInfo !== null || hasOption("retry_with_instruction") || hasOption("change_model") || hasOption("replan"));
  const blockedReport = useArtifactText(blockedInfo?.reportRef ?? null);
  const unsent = decision.kind === "recovery" && hasOption("resume_unsent");
  const mayHaveSent = decision.kind === "recovery" && !unsent && !providerBlocked && hasOption("stop_mission") && !failure && !reconciled;
  const noOptions = decision.options.length === 0;
  // An agent's suggested options need not cover the user's intended answer.
  const returnedQuestion = !!task && !!run && isReturnedQuestion(decision, task, run);
  const askingBinding = returnedQuestion ? run.binding_snapshot : null;
  const replyId = !closed && returnedQuestion ? task.binding_id : null;
  const blockedBinding = providerBlocked && task && run?.task_id === task.id && run.mission_id === decision.mission_id
    ? run.binding_snapshot : null;
  const reassignedBlock = !closed && blockedBinding && task?.binding_id && task.binding_id !== blockedBinding.id;
  const canAssignAnswer = returnedQuestion && canAssignReply(props.mission, task, decision);
  const canRetryFailure = useMissionStore(s => failure && !closed && !!task &&
    canRetryFailureWithModel(s, props.mission, task, decision));
  const choosingFailureModel = pickerMode === "remedy" && canRetryFailure;
  // 일반 재시도는 실패 당시 스냅샷이 아니라 현재 저장된 연결을 사용한다.
  const recoveryRetry = reconciled && !closed && !integrationRecovery && task?.kind !== "verify"
    && hasOption("retry_reconciled_task");
  const showRetryModel = (canRetryFailure && !choosingFailureModel) || recoveryRetry;
  const pendingId = replyId ?? (reassignedBlock || canRetryFailure || recoveryRetry ? task?.binding_id : null);
  const catalog = useBindingCatalog(pendingId ? [pendingId] : []);
  const pending = pendingId ? catalog.models?.get(pendingId) : undefined;
  const nextBinding = replyId ? pending : undefined;
  const replyModelUnavailable = !!replyId && (!nextBinding || nextBinding.enabled === false);
  const productQuestionUnavailable = product && (question.text === null || replyModelUnavailable);
  const replyKey = assignmentKey(nextBinding);
  const retryId = showRetryModel ? task?.binding_id : null;
  // The daemon refuses this CLI until its installation is checked again. A plain retry only spends an attempt.
  const recheckInstallation = failure && !!retryId && run?.failure_code === "CAPABILITY_UNSUPPORTED" &&
    run.retry_evidence?.basis === "request_not_submitted";
  const retryUnavailable = !!retryId && (retryBindingUnavailable(pending) || (!recheckInstallation &&
    (reviewedInstallationFailed(pending) || (!!task && reviewedTaskUnsupported(pending, task.kind)))));
  const changed = !!replyId && (replyId !== askingBinding?.id || (!!nextBinding && replyKey !== assignmentKey(askingBinding)));
  // 동기화가 요청 완료 콜백보다 먼저 선택기를 제거할 수도 있다.
  useEffect(() => {
    if (choosingFailureModel || !retryFocus.current) return;
    const target = retryFocus.current;
    const question = panelRef.current?.querySelector<HTMLElement>("[data-testid=decision-question]");
    if (document.activeElement !== target && (target.isConnected || document.activeElement !== document.body)) {
      retryFocus.current = null;
      return;
    }
    if (question !== document.activeElement) question?.focus();
    retryFocus.current = closed ? null : question ?? null;
    if (closed) props.onAnsweredFocus?.();
  }, [choosingFailureModel, closed, props.onAnsweredFocus]);
  const choosingQuestionModel = pickerMode === "question" && canAssignAnswer;
  useEffect(() => {
    if (pickerMode === "question" && !canAssignAnswer) setPickerMode(null);
  }, [pickerMode, canAssignAnswer]);
  const choosingBlockedModel = pickerMode === "option" && !closed && !!task && providerBlocked && hasOption("change_model");
  const choosingModel = choosingQuestionModel || choosingFailureModel || choosingBlockedModel;
  const defaultBinding = props.mission.role_bindings.find(entry => entry.role === task?.role)?.primary_binding_id;
  const assignedRuntime = nextBinding && !replyModelUnavailable ? runtimeNames[nextBinding.runtime] : null;
  const override = !!nextBinding && !!defaultBinding && nextBinding.id !== defaultBinding;
  const mentionsConnection = (value: string) => mentionsSignIn(value) || /바인딩|재배정|binding|provider|reassign/i.test(value);
  const connectionQuestion = returnedQuestion && !!question.text &&
    (question.text.includes("연결") || mentionsConnection(question.text) ||
      decision.options.some(option => mentionsConnection(option.label)));
  const earlierAuthRuntime = useMissionStore(s => {
    if (!connectionQuestion || !nextBinding || !task || !run) return null;
    const prior = selectPriorAuthFailure(s, task, run)?.binding_snapshot;
    return prior && prior.runtime !== nextBinding.runtime ? runtimeNames[prior.runtime] : null;
  });
  // Only offer the optional routing reply for connection questions. Never infer a
  // real login failure or change a binding from the agent's wording.
  const aboutConnection = connectionQuestion && !!assignedRuntime && (changed || override || !!earlierAuthRuntime);
  const textMode: TextMode = closed ? null
    : product || noOptions ? "answer"
    : hasOption("retry_with_instruction") || hasOption("change_model") || hasOption("replan") ? "instruction"
    : hasOption("revise") ? "revise"
    : null;
  const trimmed = text.trim();
  // apply는 의견을 전송하지 않으므로 수정 초안이 있으면 이전 적용 요청의 재시도도 막는다.
  const hasRevisionDraft = plan && textMode === "revise" && !!trimmed;
  const optionBlocked = (id: string | null | undefined) =>
    ((id === "retry_failed_task" || id === "retry_reconciled_task") && (controlBusy || retryUnavailable)) ||
    (id === "apply" && (planUnavailable || hasRevisionDraft)) || (id === "accept" && approvalUnavailable);
  const tooLarge = new TextEncoder().encode(trimmed).byteLength > DECISION_ANSWER_MAX_BYTES;
  const context = productContext(decision, task, replyKey);
  const draftChanged = product && !!trimmed && draftContext !== context;
  // Consume each explicit resume once, including repeat visits to an open panel.
  const handledResume = useRef<DecisionPanelProps["resumeReplyFrom"]>(undefined);
  useEffect(() => {
    if (!props.resumeReplyFrom || handledResume.current === props.resumeReplyFrom || productQuestionUnavailable) return;
    handledResume.current = props.resumeReplyFrom;
    // 늦게 도착한 질문이 다른 입력란의 초점을 빼앗거나 변경된 배정 안내를 건너뛰지 않는다.
    if (draftChanged || !product || !trimmed || closed || busy || choosingModel ||
        document.activeElement !== props.resumeReplyFrom?.current) return;
    const field = panelRef.current?.querySelector<HTMLTextAreaElement>(".mission-decision-text textarea");
    if (field) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      field.scrollIntoView?.({ block: "nearest" });
    }
  }, [productQuestionUnavailable, draftChanged, product, trimmed, closed, busy, choosingModel, props.resumeReplyFrom]);
  const refreshDraft = draftChanged && !!assignmentDraft && draftBinding !== replyKey;
  const answerChanged = !!lastAnswer && (
    (lastAnswer.bindingId !== undefined && lastAnswer.bindingId !== task?.binding_id) ||
    lastAnswer.context !== productContext(decision, task, replyKey, lastAnswer.optionId)
  );
  const freeAnswerDisabled = busy || closed || productQuestionUnavailable || !trimmed || tooLarge || choosingModel || draftChanged;
  const retryDisabled = productQuestionUnavailable || choosingModel || (lastAnswer?.optionId === null && freeAnswerDisabled) || (lastAnswer?.withText && tooLarge)
    || answerChanged || optionBlocked(lastAnswer?.optionId)
    || (product && !!lastAnswer?.optionId && !!trimmed);
  const failureCode = failure ? run?.failure_code ?? null : null;
  const failedAttempt = failure && !closed && task && run && decision.mission_id === props.mission.id
    && task.state === "failed" && run.state === "failed"
    && task.mission_id === props.mission.id && run.mission_id === props.mission.id
    && run.task_id === task.id && run.attempt === task.attempt_count;
  const currentFailure = failedAttempt && !task.active_run_id;
  // A newer preflight supersedes the historical result. Neither belongs to a
  // different account, CLI version, model or effort after editing the connection.
  const rejected = lastAnswer?.rejectedSession;
  const error = rejected && (!currentFailure || rejected.runId !== run.id || !sameReviewedSession(rejected.model, pending) ||
    reviewedTaskUnsupported(pending, task.kind))
    ? null : answerError;
  const historicalSession = currentFailure && run.binding_snapshot && reviewedCodexSubscription(pending) &&
    matchesReviewedSession(pending, run.binding_snapshot, task.kind) ? diagnosis : null;
  const retryIssue = rejected ? error : !answerError && !busy ? historicalSession : null;
  const retrySession = canRetryFailure && pending && retryIssue &&
    (retryIssue.reasonCode === "codex_model" || retryIssue.reasonCode === "codex_effort")
    ? { model: pending, error: retryIssue } : undefined;
  const recoveryRecord = reconciled && !closed && task && run && run.reconciliation_ref
    && decision.mission_id === props.mission.id && task.mission_id === props.mission.id
    && run.mission_id === task.mission_id && run.task_id === task.id && run.attempt === task.attempt_count
    && (run.state === "unknown" || run.state === "interrupted");
  const authStatus = failedAttempt && failureCode === "AUTH_REQUIRED" && !choosingFailureModel &&
    (!task.active_run_id || task.active_run_id === run.id)
    ? retryAuthStatus(run.binding_snapshot, task.binding_id, pending) : null;
  const showLoginHelp = authStatus === "current" || authStatus === "shared";
  useEffect(() => {
    if (!showLoginHelp) setLoginOpen(false);
  }, [showLoginHelp]);
  const currentPlanFailure = (currentFailure || (recoveryRecord && !task.active_run_id &&
    task.state === "blocked" && task.blocked_code === "outcome_unknown_ended" &&
    lastAnswer?.optionId === "retry_reconciled_task")) && task.kind === "plan";
  const planSetupFailure = currentFailure && planningSetupFailureKey(task, run);
  const workspaceError = currentFailure || recoveryRecord ? retryPathError(error) : undefined;
  const collision = retryPathConflict(workspaceError, planSetupFailure);
  const internalFailure = currentFailure && !planSetupFailure && failureCode === "INTERNAL";
  const previousFailure = useMissionStore(state =>
    internalFailure ? selectPreviousInternalFailure(state, task, run) : null);
  const canChangeModel = !closed && task !== null && task.kind !== "verify"
    && (hasOption("change_model") || (canRetryFailure && (
      !!retrySession || (failureCode !== null && MODEL_FAILURES.includes(failureCode)) ||
      choosingFailureModel || (retryUnavailable && (catalog.failed || !!catalog.models)))));
  const compareEffort = retrySession?.error.reasonCode === "codex_effort";
  const footerRemedy = !!rejected && !!retrySession && error?.action === "change_model";
  const pickerAction = task?.state === "failed" || task?.state === "cancelled" ? "retry" : "reassign";

  useEffect(() => {
    if (!limitsOpen) return;
    limitsRef.current?.scrollIntoView?.({ block: "nearest" });
    // 편집기가 여는 버튼보다 앞에 있어 Tab으로 건너뛰지 않도록 한다.
    limitsRef.current?.querySelector<HTMLElement>("input:enabled, button:enabled")?.focus();
  }, [limitsOpen]);

  // ---------------------------------------------------------------- 상황 1문장
  const attemptParams = task ? { task: task.title, attempt: failure && run ? run.attempt : task.attempt_count } : null;
  let situation: string;
  if (fileChange) situation = t("missions.decision.fileChange");
  else if (integrationConflict) situation = t("missions.decision.situation.conflict");
  else if (reviewRepair) situation = t("missions.decision.situation.reviewRepair");
  else if (cost) situation = task ? t("missions.decision.situation.cost", { task: task.title }) : t("missions.cost.summary");
  else if (limitCode === "active_time_limit") situation = t("missions.decision.situation.activeTimeLimit");
  else if (limitCode === "automatic_start_limit") situation = t("missions.decision.situation.automaticStartLimit");
  else if (reconciled && attemptParams && run) {
    situation = t(integrationRecovery ? "missions.decision.situation.integrationRecovery" : "missions.decision.situation.reconciled", attemptParams);
  } else if (failure && attemptParams && run) {
    const reason = diagnosis?.reasonCode === "codex_effort" ? t("missions.detail.effortRejected")
      : diagnosis?.reasonCode === "codex_model" ? t("missions.detail.modelRejected")
      : !planSetupFailure && !internalFailure && run.failure_code ? blockedReasonLabel(t, run.failure_code) : null;
    situation = reason && reason !== blockedReasonLabel(t, null)
      ? t("missions.decision.situation.failure", { ...attemptParams, reason })
      : t("missions.decision.situation.failurePlain", attemptParams);
  } else if (providerBlocked) {
    situation = t("missions.decision.situation.providerBlocked", {
      task: blockedInfo?.taskTitle ?? task?.title ?? "",
      attempt: blockedInfo?.attempt ?? task?.attempt_count ?? 0,
    });
  } else if (planUnavailable) {
    situation = t(question.expired ? "missions.error.code.contentExpired"
      : questionWaiting ? "missions.decision.questionOffline" : question.error ? "missions.decision.planReadError"
      : question.text === null ? "missions.decision.planLoading" : "missions.decision.planEmpty");
  } else if (plan && proposal) situation = t("missions.decision.situation.plan", { count: proposal.tasks.length });
  else if (plan && question.text !== null) situation = t("missions.decision.situation.planUnparsed");
  else if (unsent) situation = t("missions.decision.situation.unsent");
  else if (mayHaveSent) situation = t("missions.decision.situation.mayHaveSent");
  else if (question.expired) situation = t("missions.error.code.contentExpired");
  else if (questionWaiting) situation = t("missions.decision.questionOffline");
  else if (question.error) situation = t("missions.decision.questionError");
  else if (decision.kind === "approval") {
    situation = approval || t(question.text === null ? "missions.decision.approvalLoading" : "missions.decision.approvalEmpty");
  } else situation = question.text ?? "…";

  // ---------------------------------------------------------------- 자세히(긴 설명 · 원문)
  const details: JSX.Element[] = [];
  if (integrationConflict) {
    details.push(<p key="conflict">{t("missions.integration.question")}</p>);
    if (hasOption("exclude_candidate")) {
      details.push(<p key="exclude" className="muted" data-testid="integration-exclusion-note">{t("missions.integration.excludeNote")}</p>);
    }
  } else if (reviewRepair) {
    details.push(<p key="review">{t("missions.requiredRepair.reviewExhausted")}</p>);
  } else if (cost && task) {
    details.push(<p key="cost">{t("missions.cost.blocked", { task: task.title })}</p>);
  } else if (reconciled && attemptParams && run) {
    details.push(<p key="recovery">{t(integrationRecovery ? "missions.integration.recoveryQuestion" : "missions.recovery.question", attemptParams)}</p>);
  } else if (failure && attemptParams && run) {
    details.push(<p key="failure">{t("missions.decision.taskFailure", { ...attemptParams, code: run.failure_code ?? "UNKNOWN" })}</p>);
  }
  if (blockedInfo) {
    if (blockedInfo.code) details.push(<p key="blocked-code">{t("missions.decision.blocked.code", { code: blockedInfo.code })}</p>);
    if (blockedInfo.message) details.push(<pre key="blocked-message">{blockedInfo.message}</pre>);
  }
  if (cost) details.push(<p key="admission">{t("missions.cost.admissionNote")}</p>);
  if (plan && proposal?.rationaleRef && rationale.text) {
    details.push(<div key="rationale"><strong>{t("missions.decision.plan.rationale")}</strong><pre>{rationale.text}</pre></div>);
  }
  const showOriginal = question.text && !fileChange && !integrationConflict && decision.kind !== "approval" && decision.kind !== "product"
    && !planUnavailable && !(plan && proposal) && blockedInfo === null && situation !== question.text;
  if (showOriginal) {
    details.push(<div key="original" data-testid="decision-original"><strong>{t("missions.decision.original")}</strong><pre>{question.text}</pre></div>);
  }

  // ---------------------------------------------------------------- 전송
  const answer = async (optionId: string | null, withText: boolean, bindingId?: string | null) => {
    const changeModel = providerBlocked && optionId === "change_model";
    if (choosingModel && !(choosingBlockedModel && changeModel && bindingId)) return;
    const retryTask = failure && task && optionId === "retry_failed_task";
    const retryReconciled = reconciled && optionId === "retry_reconciled_task";
    const retrying = retryTask || retryReconciled;
    const reviewedId = retrying ? retryId : replyId;
    if ((product || retrying || (providerBlocked && optionId === "retry_with_instruction")) &&
        bindingId === undefined) bindingId = task?.binding_id;
    if (product && optionId !== null && trimmed) return;
    if ((optionId === null && freeAnswerDisabled) || (withText && tooLarge)) return;
    if (productQuestionUnavailable || optionBlocked(optionId)) return;
    if (answerBusy(decision)) return;
    const attempt = { optionId, withText, bindingId, context: productContext(decision, task, replyKey, optionId) };
    let checkingRetrySession = false;
    let cliChanged = false;
    let assignmentEdited = false;
    let connectionTurnedOff = false;
    const client = getMissionClient();
    const sessionCurrent = missionReadGuard(client);
    // 모델을 지정하지 않는 계획 수정·승인도 업로드나 충돌 복구 중 데몬 연결이 바뀌면 전송하지 않는다.
    const canResume = () => {
      if (!sessionCurrent() || assignmentEdited) return false;
      const state = useMissionStore.getState();
      const mission = state.missions[props.mission.id];
      if (props.office && providerBlocked) {
        const current = state.decisions[decision.id];
        const recipient = task && state.tasks[task.id];
        const previous = run && state.runs[run.id];
        if (!mission || mission.archived_at || !["running", "paused", "pausing"].includes(mission.state) ||
            !current || current.state !== "open" || current.mission_id !== mission.id || current.kind !== "recovery" ||
            current.plan_revision !== mission.plan_revision || current.question_ref.id !== decision.question_ref.id ||
            (current.candidate_id && current.candidate_id !== mission.candidate_id) ||
            !current.options.some(option => option.id === optionId) ||
            !recipient || recipient.mission_id !== mission.id || recipient.state !== "blocked" || recipient.active_run_id ||
            recipient.blocked_code !== task?.blocked_code || !recipient.blocked_code?.startsWith("provider_blocked:") ||
            current.affected_task_ids.length !== 1 || current.affected_task_ids[0] !== recipient.id ||
            !previous || previous.mission_id !== mission.id || previous.task_id !== recipient.id ||
            current.requesting_run_id !== previous.id || previous.state !== "succeeded" ||
            previous.attempt !== recipient.attempt_count || previous.attempt !== run?.attempt) return false;
      }
      // 충돌 후에도 사용자가 확인한 종료 증거와 배정으로만 새 시도를 시작한다.
      if (retryReconciled) {
        const current = state.decisions[decision.id];
        const target = task && state.tasks[task.id];
        const previous = run && state.runs[run.id];
        if (!mission || !["running", "paused", "pausing"].includes(mission.state) ||
          !current || current.state !== "open" || !isReconciledDecision(current) ||
          current.mission_id !== mission.id || current.question_ref.id !== decision.question_ref.id ||
          !current.options.some(option => option.id === optionId) ||
          !target || target.mission_id !== mission.id || target.active_run_id ||
          target.state !== "blocked" || target.blocked_code !== "outcome_unknown_ended" ||
          current.affected_task_ids.length !== 1 || current.affected_task_ids[0] !== target.id ||
          !run?.reconciliation_ref || !previous || current.requesting_run_id !== previous.id ||
          previous.task_id !== target.id || previous.mission_id !== mission.id ||
          previous.attempt !== target.attempt_count || previous.attempt !== run.attempt ||
          (previous.state !== "unknown" && previous.state !== "interrupted") ||
          previous.reconciliation_ref?.id !== run.reconciliation_ref.id) return false;
      }
      if (retryTask && canRetryFailure) {
        const target = task && state.tasks[task.id];
        if (!mission || !target || !canRetryFailureWithModel(state, mission, target, decision)) return false;
      }
      // 업로드나 재동기화 후에도 사용자가 검토한 요청에만 답한다.
      if (product || plan || decision.kind === "approval") {
        const current = state.decisions[decision.id];
        if (!mission || isFinishedMissionState(mission.state) || !current || current.state !== "open" ||
          current.mission_id !== mission.id || decision.mission_id !== mission.id ||
          (optionId !== null && !current.options.some(option => option.id === optionId)) ||
          current.kind !== decision.kind || current.question_ref.id !== decision.question_ref.id ||
          current.requesting_run_id !== decision.requesting_run_id ||
          current.plan_revision !== decision.plan_revision || current.plan_revision !== mission.plan_revision ||
          current.candidate_id !== decision.candidate_id ||
          (current.candidate_id !== null && current.candidate_id !== mission.candidate_id) ||
          !selectOpenDecisions(state, mission.id).includes(current)) return false;
        // If this panel showed a run, losing its record during upload must not
        // downgrade the reply to a task-only check.
        if (props.office || (run && agentRequest(current))) {
          const recipient = task && state.tasks[task.id];
          if (!recipient || !current.requesting_run_id || current.affected_task_ids.length !== 1 ||
            mission.archived_at || mission.state === "stopping" ||
            !runInputs(recipient, state.runs[current.requesting_run_id], [current]).length) return false;
        }
        if (product) {
          const latest = current.affected_task_ids.length === 1 ? state.tasks[current.affected_task_ids[0]] : null;
          if (current.affected_task_ids.length === 1 && (!latest || latest.mission_id !== current.mission_id)) return false;
          if (productContext(current, latest, replyKey, optionId) !== attempt.context) return false;
        }
      }
      if (!changeModel && bindingId === undefined) return true;
      if (!task || !mission || state.tasks[task.id]?.binding_id !== bindingId) return false;
      return !changeModel || (!!bindingId && canChangeBlockedModel(state, mission, task, decision, bindingId));
    };
    if (!client) {
      updateAnswer(decision, { error: missionError(t, new Error(t("missions.sync.noClient"))), lastAnswer: attempt });
      return;
    }
    if (retrying && !taskControl.beginControl("retry")) return;
    const stopWatching = reviewedId ? subscribeBindingEdits(id => {
      if (id === reviewedId) assignmentEdited = true;
    }) : undefined;
    answerFocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    updateAnswer(decision, { busy: true, error: null, lastAnswer: null });
    try {
      if (!canResume()) throw new StaleActionError();
      // 본문은 한 번만 올린다 — CAS 재시도는 같은 불변 artifact를 다시 가리킨다.
      const answerRef = withText && trimmed ? await uploadTextArtifact(client, trimmed, { missionId: props.mission.id }) : null;
      if (retryTask && recheckInstallation && reviewedId) {
        const { installation, binding } = await client.bindingProbe({ binding_id: reviewedId });
        if (installation !== "verified") throw new Error(t(`missions.settings.probeStatus.${installation}`));
        if (!bindingSupportsTask(binding, task.kind)) throw new Error(t("missions.compatibility.recheckUnsupported"));
      }
      const result = await mutateWithResync(props.mission.id, async (latest) => {
        if (!canResume()) throw new StaleActionError();
        // A settings edit in another window need not change the mission revision.
        let bindingRevision: string | undefined;
        if (reviewedId) {
          const { bindings } = await client.bindingList();
          if (!canResume()) throw new StaleActionError();
          const fresh = bindings.find(binding => binding.id === reviewedId);
          // Codex can gain or lose an effort level when the CLI changes without a model edit.
          const matches = fresh && matchesReviewedBinding(pending, fresh, retrying ? task?.kind : undefined);
          cliChanged = !!(fresh && matches && retrying && !recheckInstallation && task && usesCodexLogin(fresh) &&
            !matchesReviewedSession(pending, fresh, task.kind));
          if (!fresh || !matches || cliChanged) {
            connectionTurnedOff = fresh?.enabled === false;
            notifyBindingEdited(client, reviewedId);
            throw new StaleActionError();
          }
          bindingRevision = fresh.revision;
          if (retrying && task && usesCodexLogin(fresh)) {
            checkingRetrySession = !!retryTask;
            await checkCodexSession(client, fresh, [task.kind], latest.policy);
            checkingRetrySession = false;
            if (!canResume() || useMissionStore.getState().missions[latest.id]?.revision !== latest.revision) {
              throw new StaleActionError();
            }
          }
        }
        const store = useMissionStore.getState();
        const current = store.decisions[decision.id];
        if (!canResume() || (current && current.state !== "open")) throw new StaleActionError();
        return client.missionDecisionAnswer({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          decision_id: decision.id,
          option_id: optionId,
          answer_ref: answerRef,
          ...(bindingRevision !== undefined && { expected_binding_revision: bindingRevision }),
        });
      });
      // 오피스에는 미션 탭이 없을 수 있다. 다음 주기까지 이미 처리한 요청을 남겨 두지 않는다.
      if (props.office && sessionCurrent()) await syncMissionFromHint(props.mission.id, result.event_seq);
      updateAnswer(decision, { busy: false, ...(withText ? { text: "" } : {}) });
    } catch (cause) {
      const error = withSessionEffort(t, missionError(t, cause, props.mission.id), checkingRetrySession ? pending?.effort : undefined);
      const revisionChanged = error.reasonCode === "binding_revision_changed";
      if (reviewedId && revisionChanged && sessionCurrent()) notifyBindingEdited(client, reviewedId);
      const staleCheck = checkingRetrySession && !canResume();
      const issue = assignmentEdited && (staleCheck || cause instanceof StaleActionError || revisionChanged)
        ? { message: t(connectionTurnedOff ? "missions.detail.connectionTurnedOff"
            : cliChanged ? "missions.decision.failure.cliChanged"
            : retrying ? "missions.detail.retryModelChanged" : "missions.composer.modelChanged"),
            code: null, reasonCode: null, detail: null, action: null }
        : staleCheck ? missionError(t, new StaleActionError()) : error;
      const rejectedSession = checkingRetrySession && pending && run && !staleCheck &&
        (issue.reasonCode === "codex_effort" || issue.reasonCode === "codex_model")
        ? { runId: run.id, model: pending } : undefined;
      updateAnswer(decision, { busy: false, error: issue, lastAnswer: { ...attempt, rejectedSession } });
    } finally {
      stopWatching?.();
      if (retrying) taskControl.endControl();
    }
  };

  useEffect(() => {
    const target = answerFocus.current;
    if (!target) return;
    if (decision.state === "answered") {
      answerFocus.current = null;
      if (document.activeElement === document.body || panelRef.current?.contains(document.activeElement)) {
        props.onAnsweredFocus?.();
      }
      return;
    }
    if (busy) {
      if (document.activeElement === document.body || document.activeElement === target) conflictProgress.current?.focus();
      return;
    }
    if (!error) return;
    answerFocus.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    // 오류 알림의 다시 시도는 보내는 동안 알림째 사라진다 — 또 실패하면 새 알림의 행동 단추로 옮긴다.
    (target.isConnected ? target
      : panelRef.current?.querySelector<HTMLElement>('[data-testid="decision-footer"] > [data-testid="mission-error"] [data-testid="mission-error-action"]'))?.focus();
  }, [busy, error, decision.state, props.onAnsweredFocus]);

  const chooseOption = (option: DecisionOption) => {
    if (product) {
      void answer(option.id, false);
      return;
    }
    if (option.id === "change_model" && task) {
      // 계약: 먼저 task.control reassign으로 다른 연결을 지정한 뒤 답한다(그대로면 model_not_changed).
      setPickerMode("option");
      return;
    }
    if (option.id === "adjust_limits" && hasAdjustOption) {
      // UI 동선 전용 — 답하면 policy_update_required. policy.update로 한도를 올리면 결정이 obsolete된다.
      setLimitsOpen(true);
      return;
    }
    const withText = ["revise", "retry_with_instruction", "replan"].includes(option.id);
    void answer(option.id, withText);
  };

  const optionDisabled = (option: DecisionOption) =>
    busy || closed || productQuestionUnavailable || choosingModel
    || (product && !!trimmed)
    || optionBlocked(option.id)
    || (["revise", "retry_with_instruction", "replan", "change_model"].includes(option.id) && tooLarge)
    || (!product && option.id === "change_model" && !task);

  const optionLabel = (option: DecisionOption) =>
    integrationConflict && option.id === "stop_mission" ? t("missions.integration.stop")
      : integrationRecovery && option.id === "retry_reconciled_task" ? t("missions.integration.rebuild")
      : collision && (option.id === "retry_failed_task" || option.id === "retry_reconciled_task")
        ? t("missions.detail.actionRetryAfterMove")
      : option.id === "retry_failed_task" && recheckInstallation ? t("missions.compatibility.recheckRetry")
      : option.id === "retry_failed_task" && (historicalSession || retrySession)
        ? t("missions.codexSession.retry")
      : decisionOptionLabel(t, option, decision.kind);

  const submitText = () => {
    if (busy || tooLarge) return;
    if (textMode === "answer" && trimmed) void answer(null, true);
    else if (textMode === "instruction" && hasOption("retry_with_instruction")) void answer("retry_with_instruction", true);
    else if (textMode === "revise") void answer("revise", true);
  };

  const openSettings = () => useWorkbenchStore.getState().openSettings("missions");
  const titleOf = (id: string) => planInfo?.titles.get(id) ?? null;
  const planConnectionName = distinctBindingNames(planBindings ? [...planBindings.values()] : []);
  const connectionName = (id: string) => {
    const binding = planBindings?.get(id);
    return binding ? planConnectionName(binding)
      : t("missions.office.modelUnknown");
  };
  const resetAt = run?.rate_limit ? new Date(Number(run.rate_limit.resets_at_unix_ms)) : null;
  const resetText = resetAt && Number.isFinite(resetAt.getTime()) ? resetAt.toLocaleString(language) : t("missions.quota.unknownReset");
  const requester = !closed && (decision.kind === "product" || decision.kind === "approval") &&
    task && run && task.mission_id === decision.mission_id && run.mission_id === decision.mission_id &&
    run.task_id === task.id ? task : null;
  const taskLink = (item: Task) => props.onOpenTask ? (
    <button type="button" className="link" aria-label={t("missions.decision.openTask", { task: item.title })}
      data-testid="decision-affected-task" onClick={() => props.onOpenTask?.(item.id)}>
      {item.title}
    </button>
  ) : <span data-testid="decision-affected-task">{item.title}</span>;

  return (
    <section
      ref={panelRef}
      onFocusCapture={event => {
        if (choosingFailureModel && event.target.closest(".mission-reassign-picker")) retryFocus.current = event.target;
      }}
      className={`mission-decision mission-decision-bounded${obsolete ? " obsolete" : ""}${decision.blocking ? " blocking" : ""}`}
      aria-labelledby={`decision-question-${fieldId}`}
      data-testid="decision-panel"
      data-decision-kind={decision.kind}
    >
      <header className="mission-decision-header">
        <h3>{t("missions.decision.title")}</h3>
        {requester && <div className="mission-decision-affected mission-decision-requester"
          id={`decision-requester-${fieldId}`} data-testid="decision-affected">
          <strong>{roleLabel(t, requester.role)}</strong>
          {taskLink(requester)}
        </div>}
        {!closed && changed && run && <span className="muted" data-testid="decision-question-model">
          {t("missions.decision.questionModel", { model: runModelText(run) || t("missions.office.modelUnknown") })}
        </span>}
        {decision.blocking ? <span className="mission-decision-blocking">{t("missions.decision.blocking")}</span> : null}
        {decision.state === "answered" ? <span className="mission-decision-answered">{t("missions.decision.answered")}</span> : null}
      </header>
      <p id={`decision-question-${fieldId}`} tabIndex={-1} className="mission-decision-situation" data-testid="decision-question"
        aria-describedby={requester ? `decision-requester-${fieldId}` : undefined}>
        {situation}
      </p>
      {(internalFailure || planSetupFailure || (recoveryRecord && props.onOpenAttempt)) && run && (
        <div>
          {internalFailure && !workspaceError && <p>{t(previousFailure
            ? "missions.detail.repeatedInternal" : "missions.detail.internalFailure")}</p>}
          {planSetupFailure && !workspaceError && (
            <p>{t(planSetupFailure, {
              missionId: props.mission.id, path: props.mission.repository_path, commit: props.mission.base_oid.slice(0, 12),
            })}</p>
          )}
          {props.onOpenAttempt && (
            <button type="button" onClick={() => props.onOpenAttempt?.(run)} data-testid="decision-open-attempt">
              {previousFailure && <>{t("missions.team.attempt", { n: run.attempt })} · </>}
              {t("missions.detail.tab.activity")}
            </button>
          )}
          {props.onOpenAttempt && previousFailure && (
            <button type="button" onClick={() => props.onOpenAttempt?.(previousFailure)} data-testid="decision-open-previous-attempt">
              {t("missions.talk.previousRun")} · {t("missions.team.attempt", { n: previousFailure.attempt })} · {t("missions.detail.tab.activity")}
            </button>
          )}
        </div>
      )}
      {currentPlanFailure && collision !== "workspace"
        && (planSetupFailure === "missions.detail.planSetupFailed" || planSetupFailure === "missions.detail.planBaseUnavailable"
          || planSetupFailure === "missions.detail.worktreeCreationFailed"
          || planSetupFailure === "missions.error.reason.gitWorktreesCollision"
          || error?.reasonCode === "planning_base_unavailable")
        && !busy && !choosingModel && (
        <button key={decision.id} type="button" data-testid="decision-choose-repository"
          disabled={openingDraft === decision.id}
          onClick={event => {
            const button = event.currentTarget;
            const connected = missionReadGuard(getMissionClient());
            const guard = selectTaskActionGuard(useMissionStore.getState(), task);
            setOpeningDraft(decision.id);
            void openNewMissionFrom(props.mission, "choose-repository", () => {
              const state = useMissionStore.getState();
              const current = state.decisions[decision.id];
              return button.isConnected && connected() && current?.state === "open"
                && (!recoveryRecord || (state.runs[run.id]?.reconciliation_ref?.id === run.reconciliation_ref?.id
                  && state.tasks[task.id]?.blocked_code === "outcome_unknown_ended"))
                && current.requesting_run_id === run.id && taskActionGuardHolds(state, guard);
            }).finally(() => setOpeningDraft(id => id === decision.id ? null : id));
          }}>
          {t("missions.detail.chooseRepository")}
        </button>
      )}
      {missingRequest && question.error && !question.expired && !questionWaiting && !closed ? (
        <div className="mission-error-actions">
          <button type="button" aria-describedby={`decision-question-${fieldId}`} data-testid="decision-question-retry"
            disabled={busy} onClick={() => {
              panelRef.current?.querySelector<HTMLElement>('[data-testid="decision-question"]')?.focus();
              setQuestionRetry(attempt => attempt + 1);
            }}>
            {t(plan ? "missions.decision.reloadPlan"
              : decision.kind === "approval" ? "missions.decision.reloadApproval" : "missions.error.action.retry")}
          </button>
        </div>
      ) : null}

      {blockedBinding && run && <p className="muted" data-testid="decision-blocked-model">
        {t("missions.decision.blocked.model", { model: runModelText(run) })}
        {reassignedBlock && task && <> → {t("missions.decision.nextAssignment", { role: roleLabel(t, task.role),
          model: nextModelText(t, pending, blockedBinding?.provider_id) })}</>}
      </p>}
      {failure && run?.binding_snapshot && run.task_id === task?.id && run.mission_id === decision.mission_id &&
        <p className="muted" data-testid="decision-failed-model">
          {t("missions.decision.failure.model", { model: runModelText(run) })}
        </p>}
      {failureRef && !(choosingFailureModel && retrySession && sessionReason) &&
        (failureResult.expired ? (
        <p role="status">{t("missions.error.code.contentExpired")}</p>
      ) : failureResult.text === null && (offline || !getMissionClient()) ? (
        <p role="status">{t("missions.board.runResultOffline")}</p>
      ) : failureResult.error ? (
        <div role="alert" className="mission-error-actions">
          {t("missions.board.runResultError")}
          <button type="button" data-testid="decision-failure-reload" onClick={() => {
            panelRef.current?.querySelector<HTMLElement>('[data-testid="decision-question"]')?.focus();
            setFailureRetry(attempt => attempt + 1);
          }}>{t("missions.decision.failure.reload")}</button>
        </div>
      ) : failureResult.text === null ? (
        <p role="status">{t("missions.result.candidateLoading")}</p>
      ) : (
        <p role="status" className="mission-decision-failure-line" data-testid="decision-failure-message">
          {sessionReason && (!historicalSession || rejected) && <>{t("missions.detail.reviewPrevious")} · </>}
          {sessionReason ?? (failureLine ? t("missions.decision.failure.message", { line: failureLine }) : t("missions.board.runResultEmpty"))}
        </p>
      ))}
      {failure && failureCode === "PROVIDER_RATE_LIMITED" ? (
        <p className="muted" data-testid="decision-rate-limit-reset">{t("missions.decision.failure.reset", { time: resetText })}</p>
      ) : null}
      {!closed && controlBusy && (
        <p role="status">{t(taskControl.pendingAction === "check" ? "missions.codexSession.checking"
          : taskControl.pendingAction === "cancel" ? "missions.detail.cancelPending"
          : reconciled && taskControl.pendingAction === "model" ? "missions.detail.reassignPending"
          : "missions.detail.retryPending")}</p>
      )}
      {(authStatus === "changed" || authStatus === "shared") && run?.binding_snapshot &&
        <p role="status">{t(authStatus === "shared" ? "missions.error.sharedAuthSettings" : "missions.error.previousConnection",
          { runtime: runtimeNames[run.binding_snapshot.runtime] })}</p>}
      {failure && !closed && (showLoginHelp || (canChangeModel && !footerRemedy)) ? (
        <div className="mission-error-actions" data-testid="decision-remedies">
          {showLoginHelp ? (
            <>
              <button type="button" aria-expanded={loginOpen} onClick={() => setLoginOpen(!loginOpen)} data-testid="decision-login-help">
                {t("missions.error.action.login")}
              </button>
              <button type="button" data-testid="decision-open-settings" onClick={() => {
                if (!currentFailure) return openSettings();
                useWorkbenchStore.getState().openSettings("missions", task.binding_id ?? run.binding_snapshot?.id, {
                  missionId: props.mission.id, taskId: task.id,
                  retryGuard: { ...selectTaskActionGuard(useMissionStore.getState(), task), failureDecisionId: decision.id },
                });
              }}>
                {t("missions.error.action.openSettings")}
              </button>
            </>
          ) : null}
          {canChangeModel && !footerRemedy && !hasOption("change_model") ? (
            <button type="button" disabled={busy || controlBusy} aria-expanded={choosingFailureModel} onClick={() => {
              if (choosingFailureModel) {
                panelRef.current?.querySelector<HTMLElement>(".mission-reassign-picker")?.focus();
                return;
              }
              setLoginOpen(false);
              setPickerMode("remedy");
            }} data-testid="decision-change-model">
              {t(collision ? "missions.detail.actionReassignAfterMove"
                : compareEffort ? "missions.decision.failure.compareEffort"
                : "missions.detail.actionReassign")}
            </button>
          ) : null}
        </div>
      ) : null}
      {loginOpen && showLoginHelp ? (
        <p className="muted" data-testid="decision-login-text">
          {authRecoveryHint(run?.binding_snapshot ?? null, language)}
        </p>
      ) : null}

      {providerBlocked && blockedInfo ? (
        <div data-testid="decision-blocked">
          <strong>{t("missions.detail.blockedReport")}</strong>
          {blockedInfo.reportRef === null || blockedReport.error ? (
            <p className="muted">{t("missions.decision.blocked.reportMissing")}</p>
          ) : blockedReport.text ? (
            <pre className="mission-blocked-report" data-testid="decision-blocked-report">{blockedReport.text}</pre>
          ) : (
            <p className="muted">…</p>
          )}
        </div>
      ) : null}
      {reconciled ? <RecoveryCoverageNotice run={run} /> : null}
      {fileChange ? <FileChangeApproval request={fileChange} /> : null}
      {paths.length > 0 ? (
        <div className="mission-conflict-paths" data-testid="integration-conflict-paths"
          tabIndex={0} role="region" aria-label={t("missions.integration.paths")}>
          <strong>{t("missions.integration.paths")}</strong>
          <ul>{paths.map((path, index) => <li key={index}><code>{path}</code></li>)}</ul>
        </div>
      ) : null}
      {integrationConflict && question.error ? <p className="mission-area-error">{t("missions.decision.questionError")}</p> : null}

      {proposal && (proposal.tasks.length > 0 || proposal.retire.length > 0) ? (
        <div data-testid="decision-plan">
          {proposal.tasks.length > 0 ? <>
            <strong>{t("missions.decision.plan.tasks")}</strong>
            <ol className="mission-decision-plan">
              {proposal.tasks.map((item) => {
                const deps = item.dependsOn.map(titleOf).filter((title): title is string => title !== null);
                const change = planInfo?.changes.get(item.id);
                return (
                  <li key={item.id} data-testid="decision-plan-task">
                    <span>{item.title}</span>{" "}
                    <span className="mission-plan-meta">
                      · {roleLabel(t, item.role)}
                      {item.required ? null : ` · ${t("missions.decision.plan.optional")}`}
                      {deps.length > 0 ? ` · ${t("missions.decision.plan.dependsOn", { titles: deps.join(", ") })}` : null}
                    </span>
                    {change && <div className="mission-plan-model-change">
                      {t("missions.decision.plan.changeModel")} · <bdi>{connectionName(change.from)}</bdi> → <bdi>{connectionName(change.to)}</bdi>
                    </div>}
                  </li>
                );
              })}
            </ol>
          </> : null}
          {proposal.retire.length > 0 ? (
            <p className="muted">
              {t("missions.decision.plan.retire", { titles: proposal.retire.map(titleOf).filter((title): title is string => title !== null).join(", ") || String(proposal.retire.length) })}
            </p>
          ) : null}
        </div>
      ) : null}

      {!requester && decision.affected_task_ids.length > 0 ? (
        <div className="mission-decision-affected-wrap" data-testid="decision-affected">
          <span className="muted">{t("missions.decision.affected", { count: decision.affected_task_ids.length })}</span>
          {affected.length > 0 ? (
            <ul className="mission-decision-affected">
              {affected.map(item => <li key={item.id}>{taskLink(item)}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}

      {textMode ? (
        <div className="mission-decision-text">
          {task && (replyId || canAssignAnswer || refreshDraft) && <div className="mission-decision-assignment">
            {aboutConnection && earlierAuthRuntime &&
              <span>{t("missions.decision.previousAuth", { runtime: earlierAuthRuntime })}</span>}
            {assignedRuntime && aboutConnection && !changed && override && !earlierAuthRuntime &&
              <span>{t("missions.decision.currentAssignment", { role: roleLabel(t, task.role), runtime: assignedRuntime })}</span>}
            {nextBinding?.enabled === false ? <DisabledConnection task={task} binding={nextBinding}
              busy={busy || choosingModel} previousProvider={askingBinding?.provider_id} /> : replyModelUnavailable
              ? <span role="status">{t(catalog.failed ? "missions.detail.reassignLoadFailed"
                : catalog.models ? "missions.decision.replyModelMissing" : "missions.detail.reassignLoading")}</span>
              : <span>{t("missions.decision.nextAssignment", { role: roleLabel(t, task.role),
                model: nextModelText(t, nextBinding, askingBinding?.provider_id) })}</span>}
            {replyModelUnavailable && !nextBinding && (catalog.failed || catalog.models) && <button type="button" disabled={busy} onClick={catalog.retry}>
              {t("missions.detail.refreshBindings")}</button>}
            {(aboutConnection || refreshDraft) && assignedRuntime && <button type="button" data-testid="decision-assignment-draft"
              disabled={busy || productQuestionUnavailable || (!!text && !refreshDraft) || choosingModel} onClick={() => {
                updateAnswer(decision, { draftContext: context, draftBinding: replyKey, assignmentDraft: true, text: t("missions.decision.assignmentDraft", {
                  role: roleLabel(t, task.role), runtime: assignedRuntime,
                }) });
                panelRef.current?.querySelector("textarea")?.focus();
              }}>{t(refreshDraft ? "missions.decision.refreshAssignment" : "missions.decision.useAssignment")}</button>}
            {canAssignAnswer && <button type="button" disabled={busy || choosingModel} data-testid="decision-next-model"
              onClick={() => setPickerMode("question")}>{t("missions.decision.nextModel")}</button>}
          </div>}
          {draftChanged && !replyModelUnavailable && <div className="mission-decision-assignment">
            <span role="status">{t(refreshDraft ? "missions.decision.staleAssignment" : "missions.decision.checkDraft")}</span>
            {!refreshDraft && <button type="button" disabled={busy || productQuestionUnavailable || choosingModel} data-testid="decision-keep-draft"
              onClick={() => updateAnswer(decision, { draftContext: context, draftBinding: replyKey })}>
              {t("missions.decision.keepDraft")}
            </button>}
          </div>}
          <label htmlFor={`decision-text-${fieldId}`}>{t(product && !noOptions ? "missions.decision.otherAnswer" : textMode === "answer" ? "missions.decision.text.answer" : textMode === "instruction" ? "missions.decision.text.instruction" : "missions.decision.text.revise")}</label>
          <textarea
            id={`decision-text-${fieldId}`}
            aria-describedby={tooLarge || (textMode === "answer" && !trimmed) ? `decision-hint-${fieldId}` : undefined}
            value={text}
            rows={3}
            // 보내는 동안은 읽기 전용만 — disabled면 브라우저가 초점을 빼서 Ctrl+Enter로 보낸 뒤 이어 쓰거나 다시 보낼 수 없었다.
            readOnly={busy || choosingBlockedModel}
            placeholder={t("missions.decision.text.placeholder")}
            data-testid="decision-text"
            onChange={(event) => updateAnswer(decision, {
              text: event.target.value, assignmentDraft: false,
              draftContext: draftChanged && productQuestionUnavailable ? draftContext : context,
              draftBinding: product ? replyKey : undefined,
            })}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onBlur={() => { composingRef.current = false; }}
            onKeyDown={(event) => {
              // 조합 중 Enter는 IME 확정이다 — 전송하지 않는다. 일반 Enter는 줄바꿈.
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
              if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat) submitText();
            }}
          />
          {tooLarge ? <span id={`decision-hint-${fieldId}`} className="mission-area-error">{t("missions.error.reason.answerTooLarge")}</span> : null}
          {textMode === "answer" ? (
            <span>
              <button type="button" className="primary" disabled={freeAnswerDisabled} onClick={() => void answer(null, true)} data-testid="decision-text-send">
                {t(busy ? "missions.decision.pending" : "missions.decision.text.send")}
              </button>
              {!trimmed ? <span id={`decision-hint-${fieldId}`} className="muted"> {t("missions.decision.text.required")}</span> : null}
            </span>
          ) : null}
        </div>
      ) : null}

      {pickerMode !== null && task && (pickerMode !== "option" || choosingBlockedModel) && (pickerMode !== "question" || choosingQuestionModel) &&
        (pickerMode !== "remedy" || !failure || choosingFailureModel) ? (
        <ModelReassignPicker
          key={decision.id}
          office={props.office && choosingBlockedModel}
          questionId={choosingQuestionModel ? decision.id : undefined}
          taskControl={choosingFailureModel ? {
            busy: controlBusy,
            begin: () => {
              if (!taskControl.beginControl("model")) return false;
              if (workspaceError) updateAnswer(decision, { error: null, lastAnswer: null });
              return true;
            },
            end: taskControl.endControl,
          } : undefined}
          failureDecision={choosingFailureModel ? decision : undefined}
          retrySession={choosingFailureModel ? retrySession : undefined}
          pathConflict={choosingFailureModel ? collision : undefined}
          workspaceError={choosingFailureModel ? workspaceError : undefined}
          onWorkspaceCollision={choosingFailureModel ? failureError => {
            updateAnswer(decision, { error: failureError, lastAnswer: null });
          } : undefined}
          onPlanningBaseUnavailable={choosingFailureModel ? failureError => {
            setPickerMode(null);
            updateAnswer(decision, { error: failureError, lastAnswer: null });
          } : undefined}
          onOpenSettings={choosingModel ? retryGuard => useWorkbenchStore.getState().openSettings("missions", undefined, {
            missionId: props.mission.id, taskId: task.id, ...(choosingFailureModel && retryGuard && { retryGuard }),
          }) : undefined}
          blockedDecision={choosingBlockedModel ? decision : undefined}
          mission={props.mission}
          task={task}
          action={pickerMode === "option" ? "reassign" : pickerAction}
          onClose={() => {
            setPickerMode(null);
            if (choosingQuestionModel && panelRef.current?.querySelector(".mission-reassign-picker")?.contains(document.activeElement)) {
              panelRef.current.querySelector("textarea")?.focus();
            }
          }}
          onDone={choosingBlockedModel ? id => void answer("change_model", true, id) : undefined}
        />
      ) : null}
      {limitsOpen && !closed ? (
        <div ref={limitsRef}>
          <PolicyLimitsEditor key={decision.id} mission={props.mission} onClose={() => {
            setLimitsOpen(false);
            limitsTrigger.current?.focus();
          }} />
        </div>
      ) : null}

      <div className="mission-decision-footer" data-testid="decision-footer">
        {integrationConflict && busy && (
          <span ref={conflictProgress} role="status" tabIndex={-1}>{t("missions.decision.pending")}</span>
        )}
        {decision.options.length > 0 || (limitDecision && !hasAdjustOption && !closed) ? (
          <div className="mission-decision-options">
            {decision.options.map((option) => {
              if (foldRecovery && moreRecoveryId !== decision.id && secondaryRecovery(option.id)) return null;
              if (limitCode !== null && option.id === "adjust_limits") return null;
              const effectId = `decision-effect-${fieldId}-${option.id}`;
              return (
                <div className="mission-decision-option" key={option.id}>
                  <button
                    type="button"
                    ref={hasAdjustOption && option.id === "adjust_limits" ? limitsTrigger : undefined}
                    disabled={optionDisabled(option)}
                    aria-describedby={effectId}
                    data-testid="decision-option"
                    data-option-id={option.id}
                    onClick={() => chooseOption(option)}
                  >
                    {optionLabel(option)}
                  </button>
                  <p className="mission-decision-effect" id={effectId}>
                    {hasRevisionDraft && option.id === "apply"
                      ? t("missions.decision.planDraftHint", { action: t("missions.decision.option.revise") })
                      : decisionOptionEffect(t, option, decision.kind)}
                    {(option.id === "retry_failed_task" || option.id === "retry_reconciled_task") && retryId && task && !choosingFailureModel && <>{" "}
                      <RetryModel mission={props.mission} task={task} saved={pending} previous={run?.binding_snapshot}
                        catalog={catalog} busy={busy || controlBusy} effortRejected={compareEffort} failureDecisionId={decision.id} />
                    </>}
                  </p>
                </div>
              );
            })}
            {foldRecovery && <button type="button" aria-expanded={moreRecoveryId === decision.id}
              onClick={() => setMoreRecoveryId(moreRecoveryId === decision.id ? null : decision.id)}>
              {t("missions.office.otherRecovery")}
            </button>}
            {limitDecision && !hasAdjustOption && !closed ? (
              <div className="mission-decision-option">
                <button
                  type="button"
                  ref={limitsTrigger}
                  aria-expanded={limitsOpen}
                  aria-describedby={`decision-effect-${fieldId}-limits`}
                  data-testid="decision-adjust-limits"
                  onClick={() => setLimitsOpen(!limitsOpen)}
                >
                  {t("missions.decision.limits.open")}
                </button>
                <p className="mission-decision-effect" id={`decision-effect-${fieldId}-limits`}>
                  {decisionOptionEffect(t, { id: "adjust_limits", label: "" })}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
        {obsolete ? (
          <p className="mission-decision-obsolete">
            {t("missions.decision.obsolete")}{" "}
            {props.currentDecisionId ? (
              <button type="button" className="link" onClick={props.onJumpToCurrent}>
                {t("missions.decision.goToCurrent")}
              </button>
            ) : null}
          </p>
        ) : null}
        {error && !closed && product && answerChanged && lastAnswer?.optionId &&
          <p role="status">{t("missions.decision.chooseAgain")}</p>}
        {error && !closed && !(choosingFailureModel && (workspaceError || rejected)) ? (
          <MissionErrorNotice
            actionText={footerRemedy && compareEffort ? t("missions.decision.failure.compareEffort") : undefined}
            error={error.action === "retry" && retryDisabled
              ? { ...error, action: null }
              : withSupportedActions(error, task && (product ? canAssignAnswer : !failure || canRetryFailure)
                ? ["resync", "open_settings", "retry", "change_model"] : ["resync", "open_settings", "retry"])}
            onRetry={retryDisabled ? undefined : () => {
              if (lastAnswer) void answer(lastAnswer.optionId, lastAnswer.withText, lastAnswer.bindingId);
            }}
            onAction={(action) => {
              if (action === "resync") void useMissionStore.getState().syncMission(props.mission.id);
              else if (action === "open_settings" && error.reasonCode?.startsWith("codex_") && task && retryId) {
                useWorkbenchStore.getState().openSettings("missions", retryId, {
                  missionId: props.mission.id, taskId: task.id, retryAttempt: task.attempt_count,
                });
              }
              else if (action === "open_settings") openSettings();
              else if (action === "change_model" && task) setPickerMode(product ? "question" : hasOption("change_model") ? "option" : "remedy");
            }}
          />
        ) : null}
      </div>

      {details.length > 0 ? (
        <details className="mission-decision-details" data-testid="decision-details">
          <summary>{t("missions.common.details")}</summary>
          <div>{details}</div>
        </details>
      ) : null}
    </section>
  );
}
