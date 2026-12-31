/**
 * 자동 입력 규칙 스토어 + 이벤트 동기화.
 *
 * 실행과 승인의 원본은 데몬이다. 승인 대기 중 새로고침에는 탭의 폼만 복원한다.
 * `startAutomationSync`가 `automation.changed`를 구독해 목록을 다시 가져오고,
 * 사람이 봐야 하는 변화(보류·멈춤·실패·끝)만 토스트·알림 센터로 흘린다 —
 * 보낸 것(fired)은 반복마다 오므로 목록·기록에만 남긴다.
 */
import { create } from "zustand";
import { maskEntry, maskReview } from "./auditMask";
import { isRestorableAiDraft, isUnsavedAiDraft, needsApprovalConfirmation, restoreReviewDraft, saveReviewReload, takeReviewReload } from "./reviewReload";
import { appReloading } from "../app/appReload";
import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { lastTransportStatus, subscribeTransportStatus } from "../daemon/transportFeed";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { isAwaitingAnswer, maybeDesktopNotify, useNotificationStore, type NotificationItem } from "../notifications/notificationStore";
import { resolveLanguage, t, useI18nStore } from "../../i18n";
import { automationFailureText } from "./automationLoopStatus";
import { automationReasonText, contextFailureText, holdNeedsAttention, isLiveRule } from "./automationSpec";
import { unsentFireWatch } from "./unsentFire";
import { noticeTerminal } from "../notifications/terminalNames";
import { liveTerminals, restartableRules, restartedSpec, type AutomationFormState } from "./automationForm";

/** 스토어가 쓰는 클라이언트 계약(시험 주입용 좁힘). */
export type AutomationListClient = Pick<DaemonClient, "automationList">;
export type AutomationPauseClient = Pick<DaemonClient, "automationUpdate">;

/** 다음 목록 응답까지 표시할 접수 상태. 데몬이 실제 작성을 시작했는지는 in_flight로 구분한다. */
export type CachedTarget = AutomationTargetState & { retryQueued?: true; retryUnconfirmed?: true };

// 상단 버튼과 워크벤치 동기화가 함께 마운트될 때만 조회를 공유한다.
// 응답이 늦어도 다음 이벤트나 재연결의 조회는 기다리지 않는다.
const initialProviderReads = new WeakMap<DaemonClient, Promise<AutomationProviderReport>>();
export function readInitialProviders(client: DaemonClient): Promise<AutomationProviderReport> {
  const pending = initialProviderReads.get(client);
  if (pending) return pending;
  const request = client.automationProviders!({ action: "read" });
  initialProviderReads.set(client, request);
  queueMicrotask(() => initialProviderReads.delete(client));
  return request;
}

/** 같은 데몬의 최신 전체 실행 제어 응답만 반영한다. */
export function confirmProviderPause(report: Pick<AutomationProviderReport, "paused" | "revision">): void {
  const state = useAutomationStore.getState();
  if (state.providerRevision !== null && report.revision < state.providerRevision) return;
  if (state.providerPaused === report.paused && state.providerRevision === report.revision) return;
  useAutomationStore.setState({ providerPaused: report.paused, providerRevision: report.revision });
}

/**
 * 목록 조회가 끊겨도 데몬이 확인한 멈춤·재개와 대상 상태를 바로 보여 준다. `restart`는 끝난 규칙을 다시 켤
 * 정의다 — 데몬은 끝난 규칙에 정의를 받으면 그 대상으로 다시 돌린다.
 */
async function sendRuleStatus(client: AutomationPauseClient, ruleId: string, action: "pause" | "resume",
  restart?: AutomationRule["spec"]) {
  const connection = connectionSeq;
  const before: AutomationRuleSnapshot | undefined = useAutomationStore.getState().rules.find(rule => rule.rule_id === ruleId);
  const updated = await client.automationUpdate({ rule_id: ruleId, ...(restart ? { spec: restart } : { action }),
    ...(before?.execution_revision != null ? { expected_execution_revision: before.execution_revision } : {}),
  });
  if (!before || connection !== connectionSeq || !Object.is(client, refreshClient)) return;
  if (updated?.rule_id !== ruleId) throw new Error(t("automation.provider.invalid_response"));
  const { rules } = useAutomationStore.getState();
  const index = rules.findIndex(rule => rule.rule_id === ruleId);
  const current = rules[index];
  // 이벤트로 더 최근 상태가 이미 도착했거나 삭제된 규칙은 되돌리지 않는다.
  if (!current || (current !== before && (before.execution_revision != null || current.updated_at_ms >= updated.updated_at_ms))) return;
  confirmRule(rules, index, updated);
}

/**
 * 멈춤·재개를 보낸다. 재개가 거절된 이유는 그 규칙에 남겨(`resumeFailures`) 화면을 떠났다 돌아와도 왜 멈춰
 * 있는지 보이게 하고, 재개되면 치운다 — 멈춤의 `pauseFailures`와 같다. 이전 연결의 응답은 적지 않는다.
 */
export async function changeRuleStatus(client: AutomationPauseClient, ruleId: string, action: "pause" | "resume",
  restart?: AutomationRule["spec"]) {
  const connection = connectionSeq;
  const note = (refused: boolean, reason?: unknown) => {
    if (action !== "resume" || connection !== connectionSeq || !Object.is(client, refreshClient)) return;
    useAutomationStore.setState(state => {
      if (!refused && !state.resumeFailures?.has(ruleId)) return state;
      const resumeFailures = new Map(state.resumeFailures);
      if (refused) resumeFailures.set(ruleId, reason);
      else resumeFailures.delete(ruleId);
      return { resumeFailures };
    });
  };
  try {
    await sendRuleStatus(client, ruleId, action, restart);
  } catch (error) {
    note(true, error);
    throw error;
  }
  note(false);
}

/** 편집이 저장된 규칙의 지난 재개 거절 이유를 지운다 — 고친 설정에는 맞지 않을 수 있다. 지운 것이 있으면 true. */
export function forgetResumeFailure(ruleId: string): boolean {
  const { resumeFailures } = useAutomationStore.getState();
  if (!resumeFailures?.has(ruleId)) return false;
  useAutomationStore.setState({ resumeFailures: new Map([...resumeFailures].filter(([id]) => id !== ruleId)) });
  return true;
}

/** 탭 간 알림 전에 시작한 목록 응답은 이 규칙의 이전 버튼을 복원할 수 없다. */
export function invalidateRuleReads(client: AutomationListClient, ids: ReadonlySet<string>) {
  if (client !== refreshClient) return;
  for (const rule of useAutomationStore.getState().rules) {
    if (ids.has(rule.rule_id)) confirmedAt.set(rule, refreshSeq);
  }
}

export async function resolveInterruptedTurn(client: AutomationPauseClient & AutomationListClient,
  request: AutomationUpdateParams & { action: "resume_interrupted" | "cancel_interrupted"; review_id: string }) {
  const before: AutomationRuleSnapshot | undefined =
    useAutomationStore.getState().rules.find(rule => rule.rule_id === request.rule_id);
  if (client !== refreshClient || !before || before.status !== "active" ||
      before.rule_revision !== request.expected_rule_revision ||
      !before.targets.some(target => target.session_id === request.session_id && target.review_id === request.review_id)) return;
  const updated = await client.automationUpdate(request);
  const { rules } = useAutomationStore.getState();
  const index = rules.indexOf(before);
  if (client === refreshClient && index >= 0 && updated.rule_id === before.rule_id && updated.execution_revision != null) {
    confirmRule(rules, index, updated);
  }
}

type ReviewCommand = AutomationUpdateParams & {
  action: "approve" | "reject" | "undo"; session_id: string; review_id: string;
};
type ReviewRequest = {
  ruleId: string; sessionId: string; reviewId: string;
  action: ReviewCommand["action"]; phase: "pending" | "failed" | "conflict";
  blockedExecution?: string;
};

// 진행 횟수·시간이나 다른 대상의 상태는 이 승인에 영향을 주지 않는다.
// 원문이 포함된 비교값은 요청 안에서만 사용하고 스토어에 넣지 않는다.
function approvalPlan(rule: AutomationRuleSnapshot, sessionId: string) {
  const target = rule.targets.find(item => item.session_id === sessionId);
  return JSON.stringify([rule.rule_id, rule.rule_revision, rule.spec, target?.review_id, target?.manual_fire?.request_id,
    target?.pending_text, target?.pending_submit, target?.fields_applied, target?.draft_stale,
    target?.config_version, target?.risk_confirmation_required, target?.safety]);
}

export function reviewRequestFor(state: AutomationState, ruleId: string, sessionId: string, reviewId: string) {
  return state.reviewRequests.find(item =>
    item.ruleId === ruleId && item.sessionId === sessionId && item.reviewId === reviewId);
}

/** 화면이 바뀌어도 같은 검토본의 결정은 결과 조회까지 하나만 허용한다. 원문과 오류는 저장하지 않는다. */
export async function submitReview(client: AutomationPauseClient & AutomationListClient, request: ReviewCommand,
  displayed?: AutomationRuleSnapshot):
  Promise<"confirmed" | "changed" | "superseded" | "unconfirmed" | "busy" | "conflict" | "retry"> {
  const { rule_id, session_id, review_id, action } = request;
  const state = useAutomationStore.getState();
  if (client !== refreshClient || state.reviewSyncRequired) return "superseded";
  const previous = reviewRequestFor(state, rule_id, session_id, review_id);
  if (previous?.phase === "pending") return "busy";
  if (previous?.blockedExecution != null) return "conflict";
  if (previous && state.error !== null) return "unconfirmed";
  if (fieldMutationFor(state, rule_id, session_id, review_id) ||
    state.regenerations.some(item => item.ruleId === rule_id && item.sessionId === session_id &&
      item.reviewId === review_id && item.phase !== "failed")) return "changed";
  const rule: AutomationRuleSnapshot | undefined = state.rules.find(item => item.rule_id === rule_id);
  const before = rule?.targets.find(target => target.session_id === session_id);
  if (!rule || before?.review_id !== review_id || before.in_flight) return "changed";
  if (action === "undo") {
    // 멈춘 규칙도 Enter 전송이 중단된 한 줄은 데몬의 안전 확인을 거쳐 복구할 수 있다.
    if (rule.status === "ended" || before.review_status !== "partial" || before.phase !== "paused" ||
        before.reason_code !== "left-unsent" || before.pending_text == null || /[\r\n]/.test(before.pending_text)) return "changed";
  } else if (rule.status !== "active" || before.review_status !== "pending" || (action === "approve" && before.draft_stale)) {
    return "changed";
  }
  const plan = action === "approve" ? approvalPlan(rule, session_id) : undefined;
  const revision = rule.rule_revision;
  const receipt = before.manual_fire?.request_id;
  if (plan && request.request_id != null && request.request_id !== receipt) return "changed";
  if (plan && ((request.expected_execution_revision != null && request.expected_execution_revision !== rule.execution_revision) ||
    (displayed?.execution_revision != null && displayed.execution_revision !== rule.execution_revision))) return "changed";
  if (plan && ((displayed && approvalPlan(displayed, session_id) !== plan) ||
    (request.expected_rule_revision != null && request.expected_rule_revision !== revision))) return "conflict";
  const changedPlan = (rules: AutomationRule[]) => {
    if (!plan) return false;
    const latest: AutomationRuleSnapshot | undefined = rules.find(item => item.rule_id === rule_id);
    if (!latest) return false;
    const target = latest.targets.find(item => item.session_id === session_id);
    return latest.rule_revision !== revision ||
      (target?.review_status === "pending" && approvalPlan(latest, session_id) !== plan);
  };
  const entry: ReviewRequest = { ruleId: rule_id, sessionId: session_id, reviewId: review_id, action, phase: "pending" };
  useAutomationStore.setState({ reviewRequests: [...state.reviewRequests.filter(item => item !== previous), entry] });
  let updated: AutomationRuleSnapshot | undefined;
  let failure: { error: unknown } | undefined;
  try {
    // review_id는 한 번만 소비된다. 재연결 후 확인한 실행 버전도 같은 잠금 안에서 검사한다.
    updated = await client.automationUpdate(plan ? {
      ...request,
      ...(revision != null ? { expected_rule_revision: revision } : {}),
      ...(rule.execution_revision != null ? { expected_execution_revision: rule.execution_revision } : {}),
      ...(rule.execution_revision != null && receipt ? { request_id: receipt } : {}),
    } : request);
  } catch (error) {
    failure = { error };
  }
  const received = useAutomationStore.getState();
  if (!received.reviewRequests.includes(entry)) return "superseded";
  const edited = changedPlan(received.rules);
  const rejection = failure?.error instanceof RpcClientError ? failure.error.details?.reason_code : undefined;
  // 필드 적용이 진행 중이라 거절된 BUSY는 접수되지 않은 일시적 상태다(`retryReplyUnconfirmed`와
  // 같은 판정) — 실행 충돌로 잠그면 같은 검토본의 승인과 거절이 재연결 전까지 막힌다.
  const transient = failure?.error instanceof RpcClientError && failure.error.code === "BUSY" &&
    rejection === "automation_review_changed";
  if (transient && !edited) {
    // 아무것도 접수되지 않았다 — 최신 상태만 읽고 잠그지 않은 채 다시 시도할 수 있게 한다.
    await refreshReviewIfCurrent(client);
    const after = useAutomationStore.getState();
    if (!after.reviewRequests.includes(entry)) return "superseded";
    useAutomationStore.setState({ reviewRequests: after.reviewRequests.filter(item => item !== entry) });
    return "retry";
  }
  const rejectedEdit = plan && !transient && ["automation_rule_changed", "automation_review_changed",
    "automation_execution_changed"].includes(rejection ?? "");
  const result = edited || rejectedEdit || (plan && updated && updated.rule_revision !== revision)
    ? "conflict" : updated ? confirmReview(request, before, updated, rule) : "unconfirmed";
  // 응답이 유실됐어도 데몬은 이미 전송했을 수 있다. 확인을 마치기 전에는 다시 보내지 않는다.
  if (!edited) await refreshReviewIfCurrent(client);
  const current = useAutomationStore.getState();
  if (!current.reviewRequests.includes(entry)) return "superseded";
  const remaining = current.reviewRequests.filter(item => item !== entry);
  const currentRule: AutomationRuleSnapshot | undefined = current.rules.find(item => item.rule_id === rule_id);
  const latest = currentRule?.targets.find(item => item.session_id === session_id);
  // 부분 입력을 되돌린 뒤에도 데몬은 같은 검토 ID를 유지한다.
  if (action === "undo" && result === "unconfirmed" && latest?.review_id === review_id &&
      latest.review_status === "undone" && latest.reason_code === "undone") {
    useAutomationStore.setState({ reviewRequests: remaining });
    return "confirmed";
  }
  if (plan && (!latest || latest.reason_code === "session-exited" ||
    latest.reason_code === "ai-session-ended" || latest.draft_stale)) {
    useAutomationStore.setState({ reviewRequests: remaining });
    return "superseded";
  }
  if (result === "conflict" || changedPlan(current.rules)) {
    // 실행 충돌 뒤 첫 목록이 편집 전과 같으면 같은 승인을 다시 열지 않는다.
    // 이미 새 검토본으로 교체된 경우에는 그 검토본을 잠그지 않는다.
    if (hasReview(current.rules, entry)) {
      const blockedExecution = !transient && (rejection === "automation_execution_changed" || rejection === "automation_review_changed") &&
        currentRule?.execution_revision === rule.execution_revision ? rule.execution_revision : undefined;
      remaining.push({ ...entry, phase: "conflict", blockedExecution });
    }
    useAutomationStore.setState({ reviewRequests: remaining });
    return "conflict";
  }
  const unresolved = result === "unconfirmed" && hasReview(current.rules, entry);
  if (unresolved) remaining.push({ ...entry, phase: "failed" });
  useAutomationStore.setState({ reviewRequests: remaining });
  if (result === "unconfirmed" && !unresolved) return "superseded";
  if (failure) throw failure.error;
  return result;
}

/** 후속 조회가 실패해도 확인된 승인·거절·부분 입력 복구를 다시 요청하지 않게 한다. */
function confirmReview(request: ReviewCommand, before: AutomationTargetState, updated: AutomationRuleSnapshot, original: AutomationRuleSnapshot):
  "confirmed" | "superseded" | "unconfirmed" {
  const { rule_id, session_id, review_id, action } = request;
  // 전송 완료나 다음 제안이 먼저 도착했으면 늦은 응답으로 덮어쓰지 않는다.
  const { rules } = useAutomationStore.getState();
  const index = rules.findIndex(rule => rule.rule_id === rule_id);
  const current = rules[index];
  const targetIndex = current?.targets.indexOf(before) ?? -1;
  if (targetIndex < 0) return "superseded";
  const target = Array.isArray(updated.targets) && updated.targets.find(item => item?.session_id === session_id);
  const expected = action === "undo" ? "undone" : action === "approve" ? "approved" : "rejected";
  if (updated.rule_id !== rule_id || !target || (target.review_id != null && target.review_id !== review_id) ||
      target.review_status !== expected) return "unconfirmed";
  if (updated.execution_revision != null) {
    // 다른 탭에서 바뀐 대상을 이전 응답과 섞지 않는다. 뒤이은 조회가 최신 상태를 확정한다.
    if (current !== original || olderExecution(original, updated)) return "superseded";
    confirmRule(rules, index, updated);
    return "confirmed";
  }
  const targets = current.targets.slice();
  targets[targetIndex] = target;
  confirmRule(rules, index, { ...current, targets });
  return "confirmed";
}

function markRetryUnconfirmed(ruleId: string, sessionId: string, before: AutomationTargetState): void {
  const { rules } = useAutomationStore.getState();
  const index = rules.findIndex(rule => rule.rule_id === ruleId);
  const current: AutomationRuleSnapshot | undefined = rules[index];
  const targetIndex = current?.targets.findIndex(target => target.session_id === sessionId) ?? -1;
  if (!current || targetIndex < 0 || current.targets[targetIndex] !== before) return;
  const targets: CachedTarget[] = current.targets.slice();
  targets[targetIndex] = { ...before, retryUnconfirmed: true };
  confirmRule(rules, index, { ...current, targets });
}

function retryReplyUnconfirmed(error: unknown): boolean {
  // 검토 변경으로 거절된 BUSY는 재시도할 수 있지만 이번 요청은 접수되지 않았다.
  if (error instanceof RpcClientError && error.code === "BUSY" && error.details?.reason_code === "automation_review_changed") return false;
  if (error instanceof RpcClientError) return error.retryable;
  return !error || typeof error !== "object" || !("code" in error);
}

export async function retryTarget(client: AutomationPauseClient, ruleId: string, sessionId: string): Promise<"accepted" | "changed" | "superseded" | "unconfirmed"> {
  const getRule = () => useAutomationStore.getState().rules.find(rule => rule.rule_id === ruleId);
  const initial = getRule();
  const before = initial?.targets.find(target => target.session_id === sessionId);
  if (!refreshClient || !Object.is(client, refreshClient)) return "superseded";
  if (!before) return "changed";
  const isCurrent = automationConnectionGuard(refreshClient);
  let updated: AutomationRuleSnapshot;
  try {
    updated = await client.automationUpdate({ rule_id: ruleId, action: "retry_target", session_id: sessionId });
  } catch (error) {
    // 이전 연결의 실패를 같은 ID를 쓰는 새 규칙의 오류로 표시하지 않는다.
    if (!isCurrent() || !untouchedSince(initial, getRule())) return "superseded";
    if (!retryReplyUnconfirmed(error)) throw error;
    markRetryUnconfirmed(ruleId, sessionId, before);
    return "unconfirmed";
  }
  if (!isCurrent()) return "superseded";
  const { rules } = useAutomationStore.getState();
  const index = rules.findIndex(rule => rule.rule_id === ruleId);
  const current: AutomationRuleSnapshot | undefined = rules[index];
  if (current?.status !== "active") return "changed";
  // 멈춤·재개나 편집 뒤에도 같은 대상 객체가 재사용될 수 있다.
  if (!untouchedSince(initial, current)) return "superseded";
  if (updated?.rule_id !== ruleId || !Array.isArray(updated.targets)) {
    markRetryUnconfirmed(ruleId, sessionId, before);
    return "unconfirmed";
  }
  if (updated.status !== "active") return "changed";
  // 다른 터미널의 결과는 보존한다. 요청 뒤에 온 목록이 같은 대상을 바꿨다면 응답보다 새 상태이므로
  // 덮어쓰지 않는다. 성공 응답은 재시도가 접수됐다는 뜻이므로 거절로 알리지 않는다.
  const targetIndex = current.targets.findIndex(item => item.session_id === sessionId);
  const target = updated.targets.find(item => item.session_id === sessionId);
  if (targetIndex < 0) return "changed";
  if (!target) {
    markRetryUnconfirmed(ruleId, sessionId, before);
    return "unconfirmed";
  }
  if (current.targets[targetIndex] !== before) {
    // 알림은 이 목록이 보이는 행과 맞아야 한다. 실행 중으로 바뀌었으면 접수로 알리고, 재시도가 이미
    // 끝났거나(다시 실패·보냄) 아직 실행 전이면 "다시 시도합니다"라고 알리지 않는다.
    if (current.targets[targetIndex].in_flight) return "accepted";
    // 조용히 넘어가면 페이지가 목록을 다시 읽는다. 그 조회가 지금보다 뒤로 가는 일은 실행 버전이 있어야
    // 막히므로, 버전 없는 응답에서는 접수로만 알린다.
    return /^\d+$/.test(current.execution_revision ?? "") ? "superseded" : "accepted";
  }
  // 다음 틱에 실행되는 재시도는 접수 응답에 직전 오류가 남아 있다.
  // 조회가 성공하면 같은 오류라도 새 결과로 교체한다.
  const targets: CachedTarget[] = current.targets.slice();
  targets[targetIndex] = target.phase === "watching" && !target.in_flight && target.reason_code !== "ai-writing"
    ? { ...target, retryQueued: true, reason_code: null, detail: null, next_fire_at_ms: null }
    : target;
  confirmRule(rules, index, { ...current, targets });
  return "accepted";
}

/**
 * 한 글 규칙에서 아직 받지 못한 터미널만 보낸다(`fire_unreceived`, 대상마다 요청 하나). 데몬이 대상마다 받았는지와
 * 지금 받을 수 있는지를 다시 확인하므로 받은 터미널에 같은 글이 다시 가지 않는다. 거절은 그대로 던진다.
 * 이 액션을 모르는 이전 데몬이면 "unsupported"다. 텍스트 규칙에는 설정 버전이 없어 요청 ID 없이 보내고
 * (텍스트 규칙의 지금 보내기와 같다), 응답은 목록 조회가 대신 반영한다.
 */
export async function fireUnreceivedTargets(client: AutomationPauseClient, ruleId: string, sessionIds: readonly string[]):
  Promise<"sent" | "unsupported" | "superseded"> {
  if (!Object.is(client, refreshClient)) return "superseded";
  if (!sessionIds.length) return "superseded";
  let sent = false;
  for (const sessionId of sessionIds) {
    let updated: AutomationRuleSnapshot;
    try {
      updated = await client.automationUpdate({ rule_id: ruleId, action: "fire_unreceived", session_id: sessionId });
    } catch (error) {
      if (!unsupportedAction(error)) throw error;
      return sent ? "sent" : "unsupported";
    }
    if (!Object.is(client, refreshClient) || updated.rule_id !== ruleId) return "superseded";
    sent = true;
  }
  return "sent";
}

// 이 액션을 모르는 이전 데몬은 계약 enum을 읽지 못해 사유 코드 없이 이 오류를 돌려준다(`dispatch.rs` automation_update).
function unsupportedAction(error: unknown): boolean {
  return error instanceof RpcClientError && error.code === "INVALID_ARGUMENT" && error.details?.reason_code === undefined &&
    /invalid automation update payload/.test(error.message);
}

function confirmRule(rules: AutomationRule[], index: number, updated: AutomationRule) {
  const next = rules.slice();
  updated = maskReview(updated);
  next[index] = updated;
  confirmedAt.set(updated, refreshSeq);
  useAutomationStore.setState(state => ({ rules: next, regenerations: currentRegenerations(next, state.regenerations) }));
}

/** 멈춤이 "실행 상태 변경"으로 거절된 뒤 다시 읽어 되풀이하는 횟수(첫 요청 포함). */
const PAUSE_ATTEMPTS = 3;

/** 데몬이 "다른 곳에서 실행이 바뀌었다"고 거절했는가 — 멈춤·재개·결정이 옛 버전일 때. */
function executionMoved(result: PromiseSettledResult<void>): boolean {
  return result.status === "rejected" && result.reason instanceof RpcClientError
    && result.reason.details?.reason_code === "automation_execution_changed";
}

/** 멈춤을 누른 뒤 다른 창의 멈춤·재개·편집은 없었는가. 규칙이 보내거나 실패하는 것만으로는 바뀌지 않는 값들이다. */
function untouchedSince(viewed: AutomationRuleSnapshot | undefined, current: AutomationRuleSnapshot | undefined): boolean {
  return !!viewed && !!current && current.status === "active"
    && current.updated_at_ms === viewed.updated_at_ms && current.rule_revision === viewed.rule_revision;
}

export function pauseAllActiveRules(client: AutomationPauseClient & AutomationListClient) {
  const ids = useAutomationStore.getState().rules
    .filter((rule) => rule.status === "active")
    .map((rule) => rule.rule_id);
  return pauseRules(client, ids);
}

/** 종료된 토스트와 화면 이동에 관계없이, 멈춤을 확인하지 못한 규칙을 구별한다. */
export async function pauseRules(client: AutomationPauseClient & AutomationListClient, ids: string[]) {
  const connection = refreshClient;
  const rereading = client === refreshClient ? client : null;
  const viewed = new Map(useAutomationStore.getState().rules.map(rule => [rule.rule_id, rule]));
  let results = await Promise.allSettled(ids.map(id => changeRuleStatus(client, id, "pause")));
  // 데몬은 규칙이 보내거나 실패할 때마다 실행 버전을 바꾼다. 보내는 중에 누른 멈춤은 옛 버전이라
  // 거절되는데 갱신 시각·설정은 그대로다 — 다른 창의 멈춤·재개·편집과 구분해서, 아직 도는 규칙이면
  // 다시 읽은 버전으로 다시 멈춘다. 이미 멈췄거나 끝났으면 실패로 세지 않는다.
  for (let attempt = 1; attempt < PAUSE_ATTEMPTS && rereading !== null && connection === refreshClient; attempt++) {
    const moved = results.flatMap((result, index) => executionMoved(result) ? [index] : []);
    if (!moved.length) break;
    await useAutomationStore.getState().refresh(rereading);
    if (connection !== refreshClient) break;
    const { rules, error } = useAutomationStore.getState();
    const again: number[] = [];
    for (const index of moved) {
      const current = rules.find(rule => rule.rule_id === ids[index]);
      if (!current || error !== null) continue;
      if (current.status !== "active") results[index] = { status: "fulfilled", value: undefined };
      else if (untouchedSince(viewed.get(ids[index]), current)) again.push(index);
    }
    if (!again.length) break;
    const retried = await Promise.allSettled(again.map(index => changeRuleStatus(client, ids[index], "pause")));
    again.forEach((index, position) => { results[index] = retried[position]; });
  }
  if (connection === refreshClient) {
    useAutomationStore.setState(state => {
      const failures = new Map(state.pauseFailures);
      results.forEach((result, index) => {
        const id = ids[index];
        if (result.status === "rejected" && state.rules.some(rule => rule.rule_id === id && rule.status === "active")) {
          failures.set(id, result.reason);
        } else {
          failures.delete(id);
        }
      });
      return { pauseFailures: failures };
    });
  }
  return {
    ids,
    failed: results.filter((result): result is PromiseRejectedResult => result.status === "rejected"),
  };
}

export async function resumeAllPausedRules(client: AutomationPauseClient) {
  const ids = useAutomationStore.getState().rules
    .filter((rule) => rule.status === "paused")
    .map((rule) => rule.rule_id);
  const results = await Promise.allSettled(
    ids.map(id => changeRuleStatus(client, id, "resume")),
  );
  return {
    ids,
    failed: results.filter((result): result is PromiseRejectedResult => result.status === "rejected"),
  };
}

/**
 * 데몬 재시작으로 끝난 규칙을 한 번에 다시 돌린다 — 규칙마다 행의 "재개"와 같은 요청을 보내고, 하나가 거절돼도
 * 나머지는 그대로 간다. 고를 규칙과 대상은 누른 순간의 상태로 정한다. `failed`는 거절된 규칙 → 이유.
 */
export async function restartEndedRules(client: AutomationPauseClient) {
  const workbench = useWorkbenchStore.getState();
  const live = liveTerminals(workbench.tabs, workbench.panes);
  const rules = restartableRules(useAutomationStore.getState().rules, live, workbench, Date.now());
  const results = await Promise.allSettled(rules.map(rule =>
    changeRuleStatus(client, rule.rule_id, "resume", restartedSpec(rule, live, workbench) ?? undefined)));
  return {
    ids: rules.map(rule => rule.rule_id),
    failed: new Map(results.flatMap((result, index) =>
      result.status === "rejected" ? [[rules[index].rule_id, result.reason as unknown] as const] : [])),
  };
}

/** 살아 있는 규칙이 있을 때 목록을 다시 읽는 주기 — pane 배지·보류 상태가 따라온다. */
export const BACKGROUND_REFRESH_MS = 5_000;

type FieldMutation = { ruleId: string; sessionId: string; reviewId: string; committed: boolean };
type Regeneration = {
  ruleId: string;
  sessionId: string;
  reviewId: string;
  phase: "requesting" | "accepted" | "failed";
  failureReason?: "automation_paused";
};

/**
 * 열려 있던 초안 검토(AutomationDraftReview의 `draft`와 같은 모양) — 화면을 떠나도 여기 두었다가
 * 돌아오면 같은 초안을 다시 연다. `text`는 사용자가 고친 내용이다(없으면 원본 그대로).
 */
export interface AutomationReviewDraft {
  rule_id: string;
  session_id: string;
  expected_rule_revision: string;
  draft_id: string;
  original: string;
  line: string | undefined;
  output: number;
  text?: string;
  /** 화면을 떠나도 같은 검토창의 재생성 요청과 응답을 이어 받는다. */
  renewal?: {
    client: AutomationListClient;
    phase: "renewing" | "requested" | "refused" | "renewUnknown";
    reason?: string;
  };
}

interface AutomationState {
  rules: AutomationRuleSnapshot[];
  draftReadFailed: boolean;
  reviewSyncRequired: boolean;
  reviewRequests: readonly ReviewRequest[];
  fieldMutations: readonly FieldMutation[];
  regenerations: readonly Regeneration[];
  pauseFailures: ReadonlyMap<string, unknown>;
  /** 재개가 거절된 규칙 → 이유. 그 규칙이 재개되거나 켜지거나 사라지면 지운다. */
  resumeFailures: ReadonlyMap<string, unknown>;
  /** 데몬의 전체 자동 실행 일시정지 — 개별 규칙의 status와는 별개다. */
  providerPaused: boolean;
  /** 마지막으로 확인한 전체 실행 제어 revision. 낮은 늦은 응답은 버린다. */
  providerRevision: number | null;
  /** 최근 변화(최신 먼저, 데몬 메모리). */
  history: AutomationChangedPayload[];
  historyRevision?: string;
  historyTotal?: number;
  /** 첫 조회를 마쳤는가(성공·실패 무관). */
  loaded: boolean;
  /** 실행 중인 데몬이 automation.*를 모른다(이전 버전) — 화면이 재시작을 안내한다. */
  unsupported: boolean;
  /** 마지막 조회 실패(있으면). 목록은 직전 값을 유지한다. */
  error: string | null;
  /**
   * 자동 입력 화면의 규칙 폼 — 화면은 나갈 때마다 사라지므로 쓰다 만 것을 여기 두었다가
   * 돌아오면 그대로 이어 쓴다.
   */
  draft: AutomationFormState | null;
  /**
   * 규칙 목록 검색어. "터미널을 확인하세요"를 따라 화면을 떠나면 화면이 unmount되어 사라지므로
   * 폼 초안처럼 스토어에 둔다 — 돌아왔을 때 같은 목록에서 이어서 찾는다.
   */
  ruleQuery: string;
  /** 규칙 상태 필터(검색어와 함께 적용하고 화면 복귀 후에도 유지). */
  ruleStatusFilter: "all" | "attention" | "waiting" | "running" | "success" | "failure";
  /** 규칙 정렬: 데몬 실행 순서·이름·최근 생성. */
  ruleSort: "priority" | "name" | "created";
  /** 새 규칙 폼의 터미널 검색어(같은 이유로 유지). */
  terminalQuery: string;
  /** 열려 있던 초안 검토와 그 편집 내용(닫으면 null). */
  openDraft: AutomationReviewDraft | null;
  /** 규칙 목록(.automation-side)의 스크롤 위치. */
  listScrollTop: number;
  refresh(client: AutomationListClient, signal?: AbortSignal): Promise<void>;
  refreshAfterDelete(client: AutomationListClient, confirmedId?: string): Promise<boolean>;
}

/** 구 데몬의 "모르는 메서드" 응답인가(dispatch의 `unknown method "automation.list"`). */
export function isUnknownMethod(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method/i.test(message) || /not allowed/i.test(message);
}

let refreshSeq = 0;
let appliedRefreshSeq = 0;
// 반영하는 동안에만 드는, 방금 받은 목록 응답의 규칙. 저장하는 규칙은 이 창이 먼저 확인한 객체를 남길 수 있어
// 같은 응답의 기록과 짝지어 읽는 구독(unsentFire.ts)은 이것을 본다.
let listedRules: readonly AutomationRule[] | undefined;
let refreshClient: AutomationListClient | undefined;
let connectionSeq = 0;
let reload: ReturnType<typeof takeReviewReload>;
// 동작 확인 전에 시작한 조회도 다른 규칙과 기록에는 유효하다.
const confirmedAt = new WeakMap<AutomationRule, number>();

/** 같은 연결의 목록 갱신은 허용하되, 다른 연결을 거쳐 돌아오면 이전 요청은 만료한다. */
export function automationConnectionGuard(client: AutomationListClient): () => boolean {
  const connection = connectionSeq;
  return () => client === refreshClient && connection === connectionSeq;
}

function sameJson(previous: unknown, next: unknown): boolean {
  return JSON.stringify(previous) === JSON.stringify(next);
}

// 실행 버전은 JS 정밀도를 넘는다. 이전 데몬의 UUID는 순서 비교에 쓰지 않는다.
function olderExecution(current: AutomationRuleSnapshot, incoming: AutomationRuleSnapshot) {
  const a = current.execution_revision;
  const b = incoming.execution_revision;
  if (!a || !/^\d+$/.test(a)) return false;
  if (!b || !/^\d+$/.test(b)) return true;
  return b.length === a.length ? b < a : b.length < a.length;
}

// 폴링으로 받은 규칙은 JSON 값이다. 긴 단계 본문까지 매번 문자열로 복사하지 않고 비교한다.
function sameRuleValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameRuleValue(value, b[i]));
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameRuleValue(Reflect.get(a, key), Reflect.get(b, key)));
}

function reuseRules(previous: AutomationRule[], incoming: AutomationRuleSnapshot[], seq: number, recovering: boolean): AutomationRule[] | undefined {
  const oldById = new Map(previous.map((rule) => [rule.rule_id, rule]));
  let incomplete = false;
  const rules = incoming.map((rule) => {
    rule = maskReview(rule);
    const old: AutomationRuleSnapshot | undefined = oldById.get(rule.rule_id);
    if (!old) return rule;
    // 완료 규칙만 남기고 승인 이력을 과거로 돌리면 서로 다른 실행이 섞인다.
    if (olderExecution(old, rule) || (recovering && old.execution_revision != null && rule.execution_revision == null)) {
      incomplete = true;
      return old;
    }
    if ((confirmedAt.get(old) ?? 0) >= seq) {
      if (recovering) incomplete = true;
      return old;
    }
    if (sameRuleValue(old, rule)) return old;
    const oldTargets = new Map(old.targets.map((target) => [target.session_id, target]));
    return {
      ...rule,
      spec: sameRuleValue(old.spec, rule.spec) ? old.spec : rule.spec,
      targets: rule.targets.map((target) => {
        const oldTarget = oldTargets.get(target.session_id);
        return oldTarget && sameRuleValue(oldTarget, target) ? oldTarget : target;
      }),
    };
  });
  // 재접속 때 일부 규칙만 이전 캐시로 대체하면 과거 승인도 다시 활성화된다.
  // 전부 확인될 때까지 버전·대상·기록과 승인 잠금을 함께 유지한다.
  if (incomplete) return undefined;
  return previous.length === rules.length && rules.every((rule, i) => rule === previous[i]) ? previous : rules;
}

/** 같은 내용인가 — audit 참조가 같으면(둘 다 없으면 포함) 문자열로 만들지 않는다. */
function sameEntry(a: AutomationChangedPayload, b: AutomationChangedPayload): boolean {
  return a.event_id === b.event_id && a.rule_id === b.rule_id && a.change === b.change && a.at_ms === b.at_ms
    && a.session_id === b.session_id && a.reason_code === b.reason_code
    && a.name === b.name && a.text === b.text && a.detail === b.detail
    && (a.audit === b.audit || sameJson(a.audit, b.audit));
}

function reuseHistory(previous: AutomationChangedPayload[], incoming: AutomationChangedPayload[]): AutomationChangedPayload[] {
  // 보통은 1,000건까지의 기록 전체가 그대로다. 이때는 문자열 키와 맵을 만들지 않는다.
  if (previous.length === incoming.length && incoming.every((entry, i) => sameEntry(previous[i], entry))) return previous;
  // 새 기록은 앞에 쌓인다. 이전 첫 항목이 새 기록의 몇 번째인지만 찾아 그 뒤는 자리끼리 본다 — 항목 하나가
  // 늘 때마다 1,000건을 지문으로 다시 만들지 않는다. 자리가 어긋나면 아래에서 내용으로 찾는다.
  const added = previous.length > 0 ? incoming.findIndex((entry) => sameEntry(previous[0], entry)) : -1;
  if (added >= 0 && incoming.every((entry, i) => i < added || i - added >= previous.length || sameEntry(previous[i - added], entry))) {
    return incoming.map((entry, i) => i < added || i - added >= previous.length ? maskEntry(entry) : previous[i - added]);
  }
  const oldByChange = new Map<string, AutomationChangedPayload[]>();
  for (let i = previous.length - 1; i >= 0; i -= 1) {
    const entry = previous[i];
    const key = fingerprintOf(entry);
    const entries = oldByChange.get(key);
    if (entries) entries.push(entry);
    else oldByChange.set(key, [entry]);
  }
  return incoming.map((entry) => oldByChange.get(fingerprintOf(entry))?.pop() ?? maskEntry(entry));
}

export const useAutomationStore = create<AutomationState>((set, get) => ({
  rules: [],
  draftReadFailed: false,
  reviewSyncRequired: false,
  reviewRequests: [],
  fieldMutations: [],
  regenerations: [],
  pauseFailures: new Map(),
  resumeFailures: new Map(),
  providerPaused: false,
  providerRevision: null,
  history: [],
  loaded: false,
  unsupported: false,
  error: null,
  draft: null,
  ruleQuery: "",
  ruleStatusFilter: "all",
  ruleSort: "priority",
  terminalQuery: "",
  openDraft: null,
  listScrollTop: 0,
  refreshAfterDelete: async (client, confirmedId) => {
    // 이전 연결의 삭제 응답으로 새 데몬의 같은 ID를 지우거나 조회 연결을 되돌리지 않는다.
    if (client !== refreshClient) return false;
    if (confirmedId !== undefined) {
      // deleted=false도 이미 없는 규칙이다. 삭제 전 조회가 카드를 되살리지 않게 하고
      // 다음 조회가 늦거나 실패해도 실행 표시와 조작을 즉시 제거한다.
      appliedRefreshSeq = refreshSeq;
      set(state => {
        const rules = state.rules.filter(rule => rule.rule_id !== confirmedId);
        const regenerations = currentRegenerations(rules, state.regenerations);
        if ("pauseFailures" in state && state.pauseFailures instanceof Map && state.pauseFailures.has(confirmedId)) {
          const pauseFailures = new Map(state.pauseFailures);
          pauseFailures.delete(confirmedId);
          return { rules, pauseFailures, regenerations };
        }
        return { rules, regenerations };
      });
    }
    await useAutomationStore.getState().refresh(client);
    return client === refreshClient;
  },
  refresh: async (client, signal) => {
    const seq = ++refreshSeq;
    if (client !== refreshClient) {
      refreshClient = client;
      connectionSeq = seq;
      let draftReadFailed = false;
      reload = takeReviewReload(() => { draftReadFailed = true; });
      // 클라이언트 교체 전에 시작된 조회는 새 목록을 기다리는 동안에도 반영하지 않는다.
      appliedRefreshSeq = seq - 1;
      // 이전 데몬의 대상과 재시도 상태를 새 데몬에 대한 결과처럼 표시하지 않는다.
      // 사용자가 작성 중인 폼 초안은 연결 전환과 별개로 보존한다.
      set({ rules: [], draftReadFailed, reviewSyncRequired: !!reload || lastTransportStatus()?.connected === false,
        reviewRequests: [], fieldMutations: [], regenerations: [], pauseFailures: new Map(), resumeFailures: new Map(), providerPaused: false, providerRevision: null, history: [], historyRevision: undefined, historyTotal: undefined, loaded: false, unsupported: false, error: null });
    }
    if (lastTransportStatus()?.connected === false) return;
    let update: Partial<AutomationState>;
    let listed: readonly AutomationRule[] | undefined;
    try {
      let result = await client.automationList();
      if (signal?.aborted || seq <= appliedRefreshSeq) return;
      if (reload && needsApprovalConfirmation(reload, result.rules)) {
        // 목록 하나에 같은 엔진 잠금으로 읽은 버전·실행 영수증·승인 이력이 들어 있다.
        // 첫 응답과 섞지 않고 새 목록 전체를 한 번에 반영한다.
        result = await client.automationList();
        if (signal?.aborted || seq <= appliedRefreshSeq) return;
      }
      const previous = get();
      const rules = reuseRules(previous.rules, result.rules, seq, previous.reviewSyncRequired);
      if (!rules) return;
      const draft = reload && restoreReviewDraft(reload, rules);
      if (draft === false) return;
      update = {
        rules,
        ...(draft && !previous.draft ? { draft } : {}),
        history: reuseHistory(previous.history, result.history),
        historyRevision: result.history_revision ?? undefined,
        historyTotal: result.history_total ?? undefined,
        unsupported: false,
        error: null,
      };
      listed = result.rules;
      reload = undefined;
    } catch (err) {
      update = isUnknownMethod(err)
        ? { rules: [], history: [], historyRevision: undefined, historyTotal: undefined, unsupported: true, error: null }
        : { error: err instanceof Error ? err.message : String(err) };
    }
    // 다음 폴링이 시작됐어도 이 응답을 표시한다. 더 최근 결과를 이미 표시했으면 건너뛴다.
    if (signal?.aborted || seq <= appliedRefreshSeq) return;
    appliedRefreshSeq = seq;
    const current = get();
    if (current.reviewSyncRequired && update.rules && lastTransportStatus()?.connected !== false) {
      update.reviewSyncRequired = false;
    }
    if (update.draft === undefined && update.reviewSyncRequired === undefined && current.loaded && current.rules === update.rules && current.history === update.history
      && current.historyRevision === update.historyRevision && current.historyTotal === update.historyTotal
      && current.error === update.error && current.unsupported === update.unsupported) return;
    // 응답 유실 뒤에 멈춤이 확인되거나 규칙이 사라졌으면 경고를 해제한다.
    // 목록 조회 자체가 실패한 동안은 마지막 경고를 유지한다.
    if (update.rules && current.pauseFailures.size) {
      const active = new Set(update.rules.filter(rule => rule.status === "active").map(rule => rule.rule_id));
      update.pauseFailures = new Map([...current.pauseFailures].filter(([id]) => active.has(id)));
    }
    // 재개가 거절된 규칙이 (다른 창에서라도) 켜졌거나 사라졌으면 그 이유를 지운다 — 다시 멈춰도 돌아오지 않는다.
    if (update.rules && current.resumeFailures?.size) {
      const stopped = new Set(update.rules.filter(rule => rule.status !== "active").map(rule => rule.rule_id));
      const kept = [...current.resumeFailures].filter(([id]) => stopped.has(id));
      if (kept.length !== current.resumeFailures.size) update.resumeFailures = new Map(kept);
    }
    if (update.rules && current.fieldMutations.length) {
      const rules = update.rules;
      update.fieldMutations = current.fieldMutations.filter(item => !item.committed || hasReview(rules, item));
    }
    if (update.rules && current.reviewRequests.length) {
      const rules = update.rules;
      update.reviewRequests = current.reviewRequests.filter(item => {
        if (item.phase === "pending") return true;
        if (item.blockedExecution != null) {
          const rule: AutomationRuleSnapshot | undefined = rules.find(r => r.rule_id === item.ruleId);
          if (rule?.execution_revision !== item.blockedExecution) return false;
        }
        return hasReview(rules, item);
      });
    }
    if (update.rules && current.regenerations.length) {
      update.regenerations = currentRegenerations(update.rules, current.regenerations);
    }
    listedRules = listed;
    try {
      set({ ...update, loaded: true });
    } finally {
      listedRules = undefined;
    }
  },
}));

function canRegenerate(rules: AutomationRule[], item: Regeneration) {
  const rule = rules.find(rule => rule.rule_id === item.ruleId);
  return rule?.status === "active" && rule.targets.some(target => target.session_id === item.sessionId &&
    target.review_id === item.reviewId && target.review_status === "pending" && target.draft_stale && !target.in_flight);
}

function currentRegenerations(rules: AutomationRule[], requests: readonly Regeneration[]) {
  const current = requests.filter(item => canRegenerate(rules, item));
  return current.length === requests.length ? requests : current;
}

// 화면을 나갔다 돌아와도 같은 검토본은 한 번만 요청한다. 멈춤이나 새 검토본이 먼저
// 확인되면 이전 요청 객체는 폐기되므로 늦은 응답이 새 요청의 상태를 바꿀 수 없다.
export async function regenerateReview(client: AutomationListClient & AutomationPauseClient,
  ruleId: string, sessionId: string, reviewId: string) {
  const state = useAutomationStore.getState();
  const request: Regeneration = { ruleId, sessionId, reviewId, phase: "requesting" };
  if (client !== refreshClient || state.reviewSyncRequired || state.error !== null || !canRegenerate(state.rules, request) ||
    reviewRequestFor(state, ruleId, sessionId, reviewId)?.phase === "pending" ||
    state.regenerations.some(item => item.ruleId === ruleId && item.phase !== "failed")) return;
  const others = state.regenerations.filter(item => item.ruleId !== ruleId || item.sessionId !== sessionId);
  useAutomationStore.setState({ regenerations: [...others, request] });
  let accepted = false;
  let failureReason: Regeneration["failureReason"];
  try {
    const updated = await client.automationUpdate({ rule_id: ruleId, action: "regenerate", session_id: sessionId, review_id: reviewId });
    accepted = updated.rule_id === ruleId && updated.targets.some(target =>
      target.session_id === sessionId && target.review_id !== reviewId);
  } catch (error) {
    // 전체 일시정지로 거절된 경우만 구분한다. 원문 오류나 이전 제안은 저장하지 않는다.
    if (error instanceof RpcClientError && error.code === "INVALID_STATE" && error.details?.reason_code === "automation_paused") {
      failureReason = "automation_paused";
    }
  }
  if (!useAutomationStore.getState().regenerations.includes(request)) return;
  await refreshReviewIfCurrent(client);
  useAutomationStore.setState(current => {
    if (!current.regenerations.includes(request)) return current;
    const result: Regeneration = { ...request, phase: accepted ? "accepted" : "failed", failureReason };
    return { regenerations: current.regenerations.map(item => item === request ? result : item) };
  });
}

export function fieldMutationFor(state: AutomationState, ruleId: string, sessionId: string, reviewId: string) {
  return state.fieldMutations.find(item =>
    item.ruleId === ruleId && item.sessionId === sessionId && item.reviewId === reviewId);
}

function hasReview(rules: AutomationRule[], item: Pick<FieldMutation, "ruleId" | "sessionId" | "reviewId">) {
  return rules.find(rule => rule.rule_id === item.ruleId)?.targets.some(target =>
    target.session_id === item.sessionId && target.review_id === item.reviewId);
}

// 검색이나 화면 이동으로 카드가 사라져도 같은 검토본의 적용·복원은 한 번만 보낸다.
// 편집 내용은 보관하지 않는다. 성공 후에는 목록에서 기존 ID가 사라져야 잠금을 푼다.
export function beginFieldMutation(client: AutomationListClient, ruleId: string, sessionId: string, reviewId: string) {
  const state = useAutomationStore.getState();
  const request = { ruleId, sessionId, reviewId, committed: false };
  const decision = reviewRequestFor(state, ruleId, sessionId, reviewId);
  if (client !== refreshClient || !hasReview(state.rules, request) || fieldMutationFor(state, ruleId, sessionId, reviewId) ||
    decision?.phase === "pending" || decision?.blockedExecution != null) return;
  useAutomationStore.setState({ fieldMutations: [...state.fieldMutations, request] });
  return (committed: boolean) => {
    useAutomationStore.setState(current => {
      if (!current.fieldMutations.includes(request)) return current;
      const remaining = current.fieldMutations.filter(item => item !== request);
      if (committed && hasReview(current.rules, request)) remaining.push({ ...request, committed: true });
      return { fieldMutations: remaining };
    });
  };
}

const reviewRefreshes = new WeakMap<AutomationListClient, Promise<void>>();

/** 늦게 끝난 적용·되돌리기로 조회 연결을 이전 데몬으로 되돌리지 않는다. */
export async function refreshReviewIfCurrent(client: AutomationListClient): Promise<void> {
  if (client !== refreshClient) return;
  const pending = reviewRefreshes.get(client);
  if (pending) return pending;
  const request = useAutomationStore.getState().refresh(client);
  reviewRefreshes.set(client, request);
  try {
    await request;
  } finally {
    if (reviewRefreshes.get(client) === request) reviewRefreshes.delete(client);
  }
}

/** 지연된 갱신이 조회 연결을 이전 데몬으로 되돌리지 않게 한다. */
export async function refreshIfCurrent(client: AutomationListClient): Promise<void> {
  if (client !== refreshClient) return;
  await useAutomationStore.getState().refresh(client);
}

/** 복구 직후 캐시가 비어 있어도, 같은 연결에서 조회가 성공해야 새 규칙을 만든다. */
export async function rulesBeforeCreate(client: AutomationListClient, signal: AbortSignal): Promise<AutomationRule[] | null> {
  if (client !== refreshClient) return null;
  // 목록 RPC 자체는 취소할 수 없어 폼의 대기만 끝내고 늦은 응답은 refresh에서 버린다.
  await Promise.race([
    useAutomationStore.getState().refresh(client, signal),
    new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })),
  ]);
  if (signal.aborted) return null;
  const state = useAutomationStore.getState();
  if (client !== refreshClient || !state.loaded || state.unsupported || state.error !== null) return null;
  return state.rules;
}

/** 이벤트에 실린 이름 또는 목록의 규칙으로 사람이 읽을 이름을 만든다. */
function ruleLabel(payload: AutomationChangedPayload): string {
  if (payload.name) return payload.name;
  // 가려진 글은 이름 구실을 못 한다 — 이름 없는 규칙을 부르는 고정된 이름으로 넘어간다.
  if (payload.text && payload.text !== "[redacted]") return payload.text;
  return t("automation.title");
}

/**
 * 알림·토스트의 이름: 터미널의 변화면 자동 입력 화면과 같은 터미널 이름을 붙인다 — 모든 터미널 규칙이 여러
 * 터미널에 낸 초안·보류가 규칙 이름만으로 쌓여, 눌러 봐야 어느 터미널인지 알 수 있었다. 탭에서 빠진 터미널은
 * 빠지기 직전의 이름에 닫힘 표시를 붙인다 — 사람이 터미널을 닫으면 대상 종료는 그 뒤에야 온다.
 * `terminal`은 알림 센터가 그 터미널의 나중 이름으로 고쳐 보이도록 알림에 싣는다.
 */
function noticeLabel(payload: AutomationChangedPayload): { label: string; terminal?: NotificationItem["terminal"] } {
  const rule = ruleLabel(payload);
  const named = payload.session_id == null ? null : noticeTerminal(undefined, payload.session_id);
  return named ? { label: `${rule} · ${named.name}`, terminal: named.terminal } : { label: rule };
}

/**
 * 규칙·터미널마다 마지막으로 알린 실패 이유. 데몬은 AI·쓰기 실패를 30분 간격까지 끝없이
 * 다시 하고 매번 `failed`를 보낸다 — 밤새 연결이 끊기면 같은 알림이 수십 번 쌓였다.
 */
const notifiedFailures = new Map<string, { reason: string; detail: string }>();

/** 규칙 단위로 일어나는 일(예산·연결 거절·같은 원인의 일시적 실패)이 여러 터미널에서 몰려 오는 사이. */
const NOTICE_BURST_MS = 5_000;
/** 규칙 한 번에, 또는 같은 원인으로 여러 터미널이 함께 멈추거나 실패하는 이유. 터미널마다 사람이 뭔가
 * 해야 하는 초안·승인·질문·입력 실패는 없다 — 그것은 터미널마다 알린다. */
const RULE_WIDE_REASONS = new Set(["ai-budget", "ai-auth", "ai-rejected", "ai-max-tokens", "ai-quota", "ai-error", "ai-empty-reply", "ai-rate-limited"]);

/** 같은 실패도 다시 알리게 한다 — "지금 보내기"처럼 사람이 직접 다시 시도할 때. */
export function forgetFailureNotices(ruleId: string, sessionId?: string): void {
  if (sessionId !== undefined) {
    notifiedFailures.delete(`${ruleId}\n${sessionId}`);
    return;
  }
  for (const key of notifiedFailures.keys()) {
    if (key.startsWith(`${ruleId}\n`)) notifiedFailures.delete(key);
  }
}

/** 같은 원인·상세의 실패만 되풀이로 본다. 다른 변화는 해당 기억을 지운다. */
function repeatsFailure(payload: AutomationChangedPayload): boolean {
  const key = `${payload.rule_id}\n${payload.session_id ?? ""}`;
  if (payload.change !== "failed") {
    if (payload.session_id == null) forgetFailureNotices(payload.rule_id);
    else notifiedFailures.delete(key);
    return false;
  }
  const reason = payload.reason_code ?? "";
  const detail = payload.detail ?? "";
  const previous = notifiedFailures.get(key);
  if (previous?.reason === reason && previous.detail === detail) return true;
  notifiedFailures.set(key, { reason, detail });
  return false;
}

/**
 * 새 초안이 대신하는 앞 초안을 알림 센터에서 뺀다.
 * - 데몬이 다시 뜨면 터미널이 끝나고, 대화를 이어 간 새 터미널에 같은 규칙이 같은 초안을 다시 알린다(데몬은 끝난
 *   터미널과 새 터미널을 잇지 못한다). 어느 pane에도 없는 터미널을 가리키는 같은 규칙·같은 글의 초안은 새것이
 *   대신한다. 열린 터미널의 초안(모든 터미널 규칙이 여러 pane에 낸 것)은 두고, 글이 다르면(AI가 새로 쓴 지시) 둔다.
 * - 같은 규칙이 같은 터미널에 낸 앞 초안 — 데몬은 사람이 그 터미널에서 보낸 뒤에야 다음 초안을 쓰므로 이미 끝난
 *   일이다. 예전에는 연속 작성 규칙의 초안(사흘에 80개)이 같은 이름·"초안 복사"로 쌓여 낡은 지시를 복사할 수 있었고,
 *   다른 알림이 100개 상한 밖으로 밀려났다.
 */
function acceptDraft(payload: AutomationChangedPayload, detail: string): boolean {
  const panes = Object.values(useWorkbenchStore.getState().panes);
  const draft = t("automation.reason.cli-draft");
  const { items } = useNotificationStore.getState();
  // event_id is opaque. Match explicit rule/session metadata even after reconnect.
  const sameRule = (item: NotificationItem) => item.kind === "automation"
    && item.automationRuleId === payload.rule_id
    && (item.draftText !== undefined || item.detail?.startsWith(draft));
  if (payload.session_id != null && items.some(item => sameRule(item)
    && item.sessionId === payload.session_id && Date.parse(item.at) > payload.at_ms)) return false;
  const keep = items.filter(item => !sameRule(item) || (item.sessionId === payload.session_id
    ? payload.session_id == null
    : item.detail !== detail || panes.some(pane => pane.sessionId === item.sessionId)));
  if (keep.length !== items.length) useNotificationStore.setState({ items: keep });
  return true;
}

/** 초안에 실을 글 — 규칙이 Enter까지 보내라고 하면 그렇다고 덧붙인다(빈 글이면 Enter만). 규칙을 모르면 글만. */
function draftText(payload: AutomationChangedPayload): string | null {
  const text = payload.text ?? null;
  const rule = useAutomationStore.getState().rules.find((r) => r.rule_id === payload.rule_id);
  if (text === null || rule?.spec.submit !== true) return text;
  return text === "" ? t("automation.draft.enterOnly") : t("automation.draft.enter", { text });
}

// 실행 이벤트와 패널의 상태 조회는 어느 쪽이 먼저 도착할지 알 수 없다.
const rateLimitPanels = new Set<{ ruleId: string; sessionId: string }>();

export function registerRateLimitPanel(ruleId: string, sessionId: string) {
  const panel = { ruleId, sessionId };
  rateLimitPanels.add(panel);
  return () => { rateLimitPanels.delete(panel); };
}

/** 접수된 '지금 보내기'를 실행하지 못한 채 대상이 끝나거나 빠졌다는 기록의 이유인가(데몬 not_run.rs의 `fire-…`). */
export function isNotRun(reasonCode: string | null | undefined): boolean {
  return reasonCode?.startsWith("fire-") === true;
}

/** 지금 떠 있는 자동 입력 토스트가 "실행하지 못했다"는 안내이면 그 규칙과 기록의 시각. */
let notRunToast: { ruleId: string; at: number } | null = null;

function showAutomationToast(payload: AutomationChangedPayload, title: string) {
  if (payload.change === "failed" && payload.reason_code === "ai-rate-limited") {
    for (const panel of rateLimitPanels) {
      if (panel.ruleId === payload.rule_id && panel.sessionId === payload.session_id) return;
    }
  }
  // 데몬은 마지막 대상을 닫은 그 틱에 규칙 끝도 알린다. 그 토스트가 방금 띄운 미실행 안내를 덮으면 평범한 끝으로
  // 읽힌다 — 규칙 끝은 알림 센터에만 남긴다.
  // shortcut: 같은 규칙·1초 안이라는 시각으로만 잇는다(그 1초 안에 사람이 규칙을 끝내면 그 토스트도 빠진다),
  // 데몬이 규칙 끝 기록에 원인이 된 기록을 가리키게 되면 그것으로 잇는다.
  if (payload.change === "ended" && notRunToast?.ruleId === payload.rule_id
    && Math.abs(payload.at_ms - notRunToast.at) <= 1_000) return;
  // 다른 안내가 그 토스트를 이미 덮었으면 지킬 것이 없다.
  notRunToast = isNotRun(payload.reason_code) ? { ruleId: payload.rule_id, at: payload.at_ms } : null;
  flashToast(title);
}

function noticeReason(payload: AutomationChangedPayload): string {
  if (payload.change === "failed") {
    const rule = useAutomationStore.getState().rules.find(item => item.rule_id === payload.rule_id);
    if (rule?.spec.trigger?.kind === "manual_context") {
      const reason = contextFailureText(payload.reason_code, t);
      if (reason) return reason;
    }
  }
  const reason = automationReasonText(payload.reason_code, t) ?? "";
  const language = resolveLanguage(useI18nStore.getState().language);
  const detail = payload.detail == null
    ? (payload.reason_code === "cli-draft" ? draftText(payload) : null)
    : automationFailureText(payload.detail, language) ?? payload.detail;
  return [reason, detail].filter(Boolean).join(": ");
}

// 문서를 다시 열면 구독의 seenChanges도 사라진다. 이미 알린 완료만 이 탭에
// 남긴다. 다른 탭의 첫 안내와 데몬 목록·실행 기록 갱신은 막지 않는다.
const ANNOUNCED_COMPLETIONS = "iyagi.automation.announced-completions.v1";

function claimCompletion(payload: AutomationChangedPayload & { event_id?: string | null }): boolean {
  // 이벤트 ID가 없는 데몬은 실시간 방송과 기록에 공통인 알림 ID를 쓴다.
  const id = payload.event_id || changeId(payload);
  let recent: string[] = [];
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(ANNOUNCED_COMPLETIONS) ?? "[]");
    if (Array.isArray(saved)) recent = saved.filter(entry => typeof entry === "string");
  } catch {
    // 손상된 목록은 다음 완료부터 다시 만든다.
  }
  if (recent.includes(id)) return false;
  try {
    // 데몬 기록 상한만큼의 ID만 보관한다. 알림 문구와 AI 응답은 저장하지 않는다.
    sessionStorage.setItem(ANNOUNCED_COMPLETIONS, JSON.stringify([...recent.slice(-999), id]));
  } catch {
    // 저장소가 막혀도 현재 구독의 메모리 중복 방지와 첫 안내는 유지한다.
  }
  return true;
}

/** 토스트·알림으로 흘릴 변화인가, 흘린다면 그 문구 키. */
function claimNoticeKey(payload: AutomationChangedPayload): string | null {
  // 접수된 '지금 보내기'를 실행하지 못한 채 대상이 끝나거나 빠졌다(데몬 not_run.rs, 이전 데몬은 unsentFire.ts의 추정)
  // — 조용히 넘기지 않되, 쓰다가 실패했거나 결과를 모르는 전송과 같은 머리말로 알리지도 않는다.
  if (isNotRun(payload.reason_code)) return "automation.toast.notRun";
  switch (payload.change) {
    case "held":
      return holdNeedsAttention(payload.reason_code) ? "automation.toast.held" : null;
    case "paused":
      if (payload.reason_code === "ai-approval") return "automation.toast.awaitApproval";
      return payload.reason_code === "cli-draft" ? "automation.toast.draft" : "automation.toast.paused";
    case "failed":
      return "automation.toast.failed";
    case "target_done":
      if (payload.reason_code === "ai-session-ended") return "automation.toast.targetStopped";
      // 진행이 없어 멈춘 터미널은 사람이 봐야 한다(다른 끝남은 조용히 — 규칙 끝에서 알린다).
      return payload.reason_code === "no-progress" ? "automation.toast.stalled" : null;
    case "ended":
      // 대상별로 이미 알린 중단은 규칙이 끝날 때 되풀이하지 않는다.
      if (payload.reason_code === "no-progress" || payload.reason_code === "ai-session-ended") return null;
      return claimCompletion(payload) ? "automation.toast.ended" : null;
    default:
      return null;
  }
}

/** 에이전트가 답을 기다려 보류했는데 그 기다림은 이미 알렸다("질문 대기") — 알림 센터에 겹쳐 쌓지 않는다. */
function waitAlreadyNoticed(payload: AutomationChangedPayload): boolean {
  return payload.change === "held" &&
    (payload.reason_code === "agent-waiting" || payload.reason_code === "approval-pending") &&
    isAwaitingAnswer(payload.session_id);
}

/** 알림 항목의 멱등 키와 조회 기록의 전체 식별자. */
function changeId(payload: AutomationChangedPayload): string {
  if (payload.event_id) return `automation:${payload.event_id}`;
  return `automation:${payload.rule_id}:${payload.session_id ?? "-"}:${payload.change}:${payload.reason_code ?? "-"}:${payload.at_ms}`;
}

function changeFingerprint(payload: AutomationChangedPayload): string {
  return JSON.stringify([
    payload.event_id, payload.audit, payload.rule_id, payload.change, payload.session_id, payload.at_ms,
    payload.name, payload.text, payload.reason_code, payload.detail,
  ]);
}

// 기록 항목은 내용이 바뀌면 새 객체다. 같은 객체의 지문은 한 번만 만든다.
const fingerprints = new WeakMap<AutomationChangedPayload, string>();

function fingerprintOf(payload: AutomationChangedPayload): string {
  let fingerprint = fingerprints.get(payload);
  if (fingerprint === undefined) fingerprints.set(payload, (fingerprint = changeFingerprint(payload)));
  return fingerprint;
}

// 화면 폴링도 이벤트 구독과 같은 조회를 사용해, 느린 연결에서 요청을 쌓지 않는다.
const polls = new WeakMap<AutomationListClient, () => void>();

export function pollAutomation(client: AutomationListClient): void {
  const poll = polls.get(client);
  if (poll) poll();
  else void useAutomationStore.getState().refresh(client);
}

export function pollAutomationIfCurrent(client: AutomationListClient): void {
  if (client === refreshClient) pollAutomation(client);
}

/**
 * `automation.changed` 구독(Workbench 효과에서 호출). 구 데몬처럼 이벤트가 오지
 * 않으면 첫 조회만 하고 조용하다.
 */
export function startAutomationSync(client: DaemonClient): () => void {
  // 조회는 한 번에 하나만 — 모든 터미널 규칙이 한 틱에 여러 터미널로 보내 이벤트가
  // 몰려도 겹친 조회(규칙 전체 + 기록)를 쌓지 않는다. 도는 중에 온 변화는 끝난 뒤 한
  // 번 더 읽는 것으로 모은다.
  let inFlight: symbol | undefined;
  let suspended = false;
  let stale = false;
  let stopped = false;
  let lastHistory: AutomationChangedPayload[] | undefined;
  const seenChanges = new Set<string>();
  const rememberChange = (payload: AutomationChangedPayload): boolean => {
    const id = fingerprintOf(payload);
    if (seenChanges.has(id)) return false;
    seenChanges.add(id);
    // 데몬 기록 1,000개와 아직 조회에 반영되지 않은 실시간 이벤트를 함께 기억한다.
    if (seenChanges.size > 2_000) {
      const oldest = seenChanges.values().next().value;
      if (oldest !== undefined) seenChanges.delete(oldest);
    }
    return true;
  };
  // 규칙이 한 번에 멈추거나 실패하면 터미널 수만큼 같은 원인의 이벤트가 몰려 온다. 처음 것만 토스트·OS
  // 알림으로 알리고 그 줄에 터미널 수를 적는다 — 한 사건이 터미널 수만큼 울리지 않게.
  const bursts = new Map<string, { id: string; at: number; terminals: number }>();
  const joinsBurst = (payload: AutomationChangedPayload): boolean => {
    if (payload.session_id == null || !RULE_WIDE_REASONS.has(payload.reason_code ?? "")) return false;
    const burstKey = `${payload.rule_id}\n${payload.change}\n${payload.reason_code}\n${payload.detail ?? ""}`;
    const first = bursts.get(burstKey);
    if (!first || payload.at_ms > first.at + NOTICE_BURST_MS) {
      bursts.set(burstKey, { id: changeId(payload), at: payload.at_ms, terminals: 1 });
      return false;
    }
    first.terminals += 1;
    const title = `${ruleLabel(payload)} · ${t("automation.list.targetsCount", { n: first.terminals })}`;
    // 여러 터미널의 일이다 — 누르면 한 터미널이 아니라 규칙 화면으로 간다.
    useNotificationStore.setState(state => ({ items: state.items.map(item => item.id === first.id
      ? { ...item, title, sessionId: null, terminal: undefined } : item) }));
    return true;
  };
  const presentChange = (entry: AutomationChangedPayload): void => {
    if (stopped || !rememberChange(entry)) return;
    const payload = maskEntry(entry);
    const key = repeatsFailure(payload) ? null : claimNoticeKey(payload);
    if (key === null || waitAlreadyNoticed(payload)) return;
    const reason = noticeReason(payload);
    if (payload.reason_code === "cli-draft" && !acceptDraft(payload, reason)) return;
    if (joinsBurst(payload)) return;
    const { label, terminal } = noticeLabel(payload);
    const title = t(key, { rule: label, reason });
    const added = useNotificationStore.getState().push({
      id: changeId(payload),
      kind: "automation",
      title: label,
      terminal,
      detail: reason === "" ? null : reason,
      at: new Date(payload.at_ms).toISOString(),
      sessionId: payload.reason_code === "ai-session-ended" ? null : payload.session_id ?? null,
      automationRuleId: payload.rule_id,
      automationChange: isNotRun(payload.reason_code) ? "not_run" : payload.change,
      draftText: payload.reason_code === "cli-draft" && payload.text && payload.text !== "[redacted]" ? payload.text : undefined,
      acknowledged: false,
    });
    if (!added) return;
    showAutomationToast(payload, title);
    maybeDesktopNotify(t("automation.title"), title, changeId(payload));
  };
  const refresh = (initial = false): void => {
    if (stopped || suspended) return;
    if (inFlight) {
      stale = true;
      return;
    }
    const read = Symbol();
    inFlight = read;
    // 자동화 화면에서는 ProviderPanel이 읽는다. 다만 재연결·세대 변경으로 전체 실행 상태를
    // 잃은 직후(invalidate가 providerRevision을 null로 되돌린다)에는 여기서도 다시 읽는다 —
    // 데몬은 멈춰 있는데 화면만 실행 버튼을 여는 상태를 10초 폴링까지 두지 않는다.
    const providerRead = client.automationProviders
      && (useWorkbenchStore.getState().page !== "automation" || useAutomationStore.getState().providerRevision === null)
      ? (initial ? readInitialProviders(client) : client.automationProviders({ action: "read" }))
        .then(report => { if (client === refreshClient) confirmProviderPause(report); })
        .catch(() => undefined)
      : Promise.resolve();
    void Promise.all([
      useAutomationStore.getState().refresh(client),
      providerRead,
    ]).then(() => {
        if (stopped || inFlight !== read) return;
        const { history, error, unsupported } = useAutomationStore.getState();
        if (error !== null || unsupported) return;
        if (lastHistory === history) return;
        const first = !lastHistory;
        lastHistory = history;
        if (first) {
          // 앱을 연 뒤 처음 읽은 과거 기록을 새 알림으로 쏟지 않는다.
          for (let i = history.length - 1; i >= 0; i -= 1) rememberChange(history[i]);
          return;
        }
        // 구독이 끊긴 동안의 변화는 이벤트로 오지 않으므로 새 기록을 같은 알림 경로로 복구한다.
        const missed = history.filter((entry) => !seenChanges.has(fingerprintOf(entry)));
        for (let i = missed.length - 1; i >= 0; i -= 1) presentChange(missed[i]);
      })
      .finally(() => {
        if (inFlight !== read) return;
        inFlight = undefined;
        if (stale) {
          stale = false;
          refresh();
        }
      });
  };
  // 같은 연결에서만 요청을 합친다. 끊긴 연결의 응답은 끝내 오지 않을 수 있다.
  const poll = () => { if (!inFlight) refresh(); };
  polls.set(client, poll);
  refresh(true);
  // 목록이 늦는 사이 새 문서에서 입력 후 초기화한 경우에도 예전 초안을 되살리지 않는다.
  const stopDraft = useAutomationStore.subscribe((state, previous) => {
    if (reload && client === refreshClient && state.draft !== previous.draft) reload.draft = null;
  });
  // 접수된 '지금 보내기'가 실행 전에 터미널 종료로 닫히면 데몬은 조용하다 — 목록 응답마다 찾아 실패로 알린다(unsentFire.ts).
  const unsentFires = unsentFireWatch();
  const endedSessions = new Set<string>();
  const stopUnsent = useAutomationStore.subscribe(state => {
    if (!listedRules || client !== refreshClient) return;
    const listed = { rules: listedRules, history: state.history, historyTotal: state.historyTotal };
    try {
      for (const entry of unsentFires(listed, endedSessions, Date.now())) presentChange(entry);
    } catch {
      // 목록을 반영하는 중이다 — 알림 하나 때문에 그 반영과 다른 구독을 멈추지 않는다.
    }
  });
  const invalidate = () => {
    inFlight = undefined;
    stale = false;
    appliedRefreshSeq = refreshSeq;
    useAutomationStore.setState({ reviewSyncRequired: true, reviewRequests: [], regenerations: [], providerPaused: false, providerRevision: null });
  };
  const save = ({ rules, draft, reviewRequests }: AutomationState) =>
    saveReviewReload(rules, draft, reload, reviewRequests.filter(item =>
      item.phase === "pending" && item.action === "approve"));
  // pagehide에서는 이탈을 취소할 수 없다. 저장에 성공한 동일 상태는 다시 쓰지 않는다.
  let saved: AutomationState | undefined;
  const warn = (event: BeforeUnloadEvent) => {
    if (client !== refreshClient || suspended) return;
    const state = useAutomationStore.getState();
    saved = undefined;
    if (!isRestorableAiDraft(state.draft)) return;
    // 저장하지 않는 초안은 저장 실패와 같이 묻는다 — 묻지 않으면 새로고침에 조용히 사라진다.
    const unsaved = isUnsavedAiDraft(state.draft);
    // 프로젝트 창이 이미 알렸고 앱이 스스로 다시 로드하는 중이다(appReload.ts). 여기서 다시 묻지 않는다.
    if (unsaved && appReloading()) return;
    if (!unsaved && save(state)) {
      saved = state;
      return;
    }
    event.preventDefault();
    event.returnValue = true;
    flashToast(t(unsaved ? "automation.form.reloadNotStored" : "automation.form.reloadSaveFailed"), 10000);
  };
  const hide = () => {
    if (client !== refreshClient || suspended) return;
    suspended = true;
    const state = useAutomationStore.getState();
    if (state !== saved) save(state);
    saved = undefined;
    invalidate();
  };
  const show = () => {
    if (client !== refreshClient || !suspended) return;
    suspended = false;
    // 뒤로 가기 캐시는 같은 문서이므로 메모리의 최신 폼을 유지한다.
    takeReviewReload();
    refresh();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", warn);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
  }
  // 연결이 끊긴 사이 실패한 조회("daemon connection closed")는 이벤트가 없으면 그대로
  // 남는다 — 다시 붙으면(세대가 바뀌어도) 한 번 더 읽는다(scheduleStore와 같은 판정).
  let previous = lastTransportStatus();
  const stopTransport = subscribeTransportStatus((observation) => {
    const reconnected = observation.connected && (previous?.connected === false ||
      (previous?.generation != null && observation.generation != null && previous.generation !== observation.generation));
    const disconnected = !observation.connected && previous?.connected !== false;
    previous = observation;
    if (stopped || suspended || client !== refreshClient) return;
    if (disconnected || reconnected) {
      // 같은 클라이언트로 다시 연결해도 이전 연결에서 시작한 요청은 만료한다.
      connectionSeq = ++refreshSeq;
      invalidate();
    }
    if (reconnected) refresh();
  });
  const subscription = client.events.subscribe((event) => {
    if (event.kind === "session.exited" || event.kind === "session.owner_changed") {
      if (stopped || client !== refreshClient) return;
      const sessionId = event.payload.session_id;
      const exited = event.kind === "session.exited";
      if (exited) endedSessions.add(sessionId);
      const state = useAutomationStore.getState();
      const requests = state.reviewRequests.filter(item => item.sessionId !== sessionId);
      let affected = requests.length !== state.reviewRequests.length;
      const rules = state.rules.map(rule => {
        const index = rule.targets.findIndex(target => target.session_id === sessionId &&
          (target.review_status === "pending" || (target.review_status === "approved" && target.in_flight)));
        if (index < 0) return rule;
        affected = true;
        const targets = rule.targets.slice();
        targets[index] = exited
          ? { session_id: sessionId, phase: "done", fires: targets[index].fires, reason_code: "session-exited" }
          : { ...targets[index], draft_stale: true };
        const next = { ...rule, targets };
        confirmedAt.set(next, refreshSeq);
        return next;
      });
      if (affected) {
        useAutomationStore.setState({ rules, reviewRequests: requests });
        if (exited) flashToast(t("automation.review.sessionEnded"));
        refresh();
      }
      return;
    }
    if (event.kind !== "automation.changed") return;
    refresh();
    if (stopped || !rememberChange(event.payload)) return;
    const payload = maskEntry(event.payload);
    const key = repeatsFailure(payload) ? null : claimNoticeKey(payload);
    if (key === null) return;
    const reason = noticeReason(payload);
    if (payload.reason_code === "cli-draft" && !acceptDraft(payload, reason)) return;
    if (joinsBurst(payload)) return;
    const { label, terminal } = noticeLabel(payload);
    const title = t(key, { rule: label, reason });
    showAutomationToast(payload, title);
    // 토스트는 그대로 보인다 — "지금 보내기"를 누른 사람에게는 그것이 답이다.
    if (waitAlreadyNoticed(payload)) return;
    useNotificationStore.getState().push({
      // 멱등 키: 같은 규칙·터미널·변화·시각은 한 번만 쌓인다.
      id: changeId(payload),
      kind: "automation",
      title: label,
      terminal,
      detail: reason === "" ? null : reason,
      at: new Date(payload.at_ms).toISOString(),
      sessionId: payload.reason_code === "ai-session-ended" ? null : payload.session_id ?? null,
      automationRuleId: payload.rule_id,
      automationChange: isNotRun(payload.reason_code) ? "not_run" : payload.change,
      // 이유·Enter 안내를 뺀 글 — 상세 내용에서 이것만 골라 복사하기는 번거롭다.
      draftText: payload.reason_code === "cli-draft" && payload.text && payload.text !== "[redacted]" ? payload.text : undefined,
      acknowledged: false,
    });
    // 알림 센터에 남는 변화는 창이 숨어 있으면 데스크톱으로도 알린다. 규칙이 사람 없이 멈춰
    // 있거나(키·요청 거절) 끝난 채로 밤이 지나가면, 돌아와서 토스트는 사라지고 창만 멈춰
    // 있는 상태였다 — 일시적 실패(failed)는 알리면서 멈춤·끝은 알리지 않았던 것과 반대다.
    maybeDesktopNotify(t("automation.title"), title, changeId(payload));
  });
  // 모든 터미널 규칙은 새 터미널을 틱에서 붙이고, 보류·감시 전환은 이벤트가 없다 —
  // 살아 있는 규칙이 있을 때만 가끔 다시 읽어 배지를 맞춘다. 창이 숨어 있으면 배지를 볼
  // 사람이 없으니 쉬고(이벤트로 오는 변화는 그대로 읽는다), 다시 보이면 바로 맞춘다.
  const hidden = () => typeof document !== "undefined" && document.hidden;
  const refreshLive = (): void => {
    const state = useAutomationStore.getState();
    if (useWorkbenchStore.getState().page === "automation" || state.unsupported || (!reload && !state.providerPaused && !state.rules.some(isLiveRule))) return;
    poll();
  };
  const timer = setInterval(() => {
    if (!hidden()) refreshLive();
  }, BACKGROUND_REFRESH_MS);
  const onVisibility = (): void => {
    if (!hidden()) refreshLive();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    if (polls.get(client) === poll) polls.delete(client);
    notifiedFailures.clear();
    stopDraft();
    stopUnsent();
    stopTransport();
    subscription.dispose();
    clearInterval(timer);
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    }
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}
