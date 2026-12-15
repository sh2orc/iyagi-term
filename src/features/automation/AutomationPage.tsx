/**
 * 자동 입력 화면(전체 화면 — 배치 편집과 같은 머리): 왼쪽은 새 규칙·편집 폼, 오른쪽은 규칙
 * 목록(대상 터미널별 진행 상황)·한 번 예약·최근 기록.
 *
 * 진실 원본은 데몬이다. 목록은 automationStore·scheduleStore 캐시를 읽고, 화면이 떠 있는
 * 동안 2초마다 다시 읽는다 — 보류·감시 전환·다음 차례는 이벤트 없이 바뀐다. 폼은 화면
 * 상태지만 쓰다 만 것은 automationStore 초안으로 남는다 — 화면을 떠나도 돌아오면 이어 쓴다.
 *
 * 보호 모드에서는 승인·선택 메뉴, 비밀번호 칸, 치다 만 입력, 직접 입력 직후를 데몬이 지킨다.
 * AI 작성 입력은 승인 대기로 보존하고, 승인·거절·보류 해제를 목록과 기록에 표시한다.
 */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import { shallow } from "zustand/shallow";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import "./automation.css";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { confirmationKeys, dismissConfirmation, modalControls, showConfirmation } from "../../app/dialogFocus";
import { FieldReview, PreviousFieldEdits, type FieldEdit } from "./FieldReview";
import { ContextReview } from "./ContextReview";
import { CommitReview } from "./CommitReview";
import { ProviderPanel } from "./ProviderPanel";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { VersionPanel, type VersionImport } from "./VersionPanel";
import { QualityPanel } from "./QualityPanel";
import type { AutomationFeedback } from "../../generated/AutomationFeedback";
import { AuditTools } from "./AuditTools";
import { type HistoryPageStatus, useAuditPage, useProposal } from "./auditPages";
import { policySummary, safetyExplanation } from "./executionSafety";
import { auditText, feedbackOptions, isRedactedGoal } from "./auditMask";
import { historyStatus, HISTORY_LIMIT, statuses, useAuditHistory } from "./auditHistory";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { acknowledgeFire, beginFire, fireOutcome, recoverFire, useFireRecoveries } from "./fireRecovery";
import type { AutomationAction } from "../../generated/AutomationAction";
import type { AutomationAiTestResult } from "../../generated/AutomationAiTestResult";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiSetParams } from "../../generated/AutomationAiSetParams";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import { listLeaves } from "../terminal/splitTree";
import { armHandoffs, chooseHandoff, handoffAvailability, planAutomaticHandoffs, planHandoffs, type HandoffController } from "./quickHandoff";
import { handoffCandidates, handoffSource, supportsHandoffReservation, withHandoffModel, type HandoffCandidate, type HandoffSource } from "../terminal/handoff";
import { useHandoffRules } from "../terminal/autoHandoff";
import { agentDisplayName, handoffTargetName } from "../terminal/agentNames";
import { abbreviateHome } from "../terminal/displayPath";
import { useScheduleStore } from "../schedule/scheduleStore";
import { CLI_MODEL_DEFAULT, usePreferences } from "../../store/preferences";
import {
  COMMAND_MAX_BYTES,
  countdownText,
  formatDuration,
  fromLocalInputValue,
  scheduleReasonText,
  scheduleStatusKey,
  toLocalInputValue,
  utf8ByteLength,
  type TFunc,
} from "../schedule/scheduleText";
import {
  AUTOMATION_AGENTS,
  AUTOMATION_LIMITS,
  HANDOFF_TARGET_AGENTS,
  aiBaseUrl,
  aiConnectionError,
  aiConnectionPauseReason,
  aiHost,
  automationDraftNeedsReview,
  automationReasonText,
  automationTextIssue,
  canFireTargetNow,
  contextFailureText,
  credentialFailureText,
  credentialStoreFailureOf,
  credentialStoreFailureInMessage,
  changeKey,
  endTimeText,
  phraseError,
  holdNeedsAttention,
  isLiveRule,
  matchingRule,
  outgoingFullText,
  outgoingPreview,
  ruleCreationKey,
  ruleTitle,
  scheduledQuotaRetryAt,
  specCommitsEnabled,
  specFullAccess,
  targetNeedsAttention,
  triggerSummary,
  type DurationUnit,
} from "./automationSpec";
import {
  defaultForm,
  defaultTriggerForAgents,
  formFromRule,
  formHasDraft,
  groupByTab,
  liveTerminals,
  nextLocalHour,
  onceFireTime,
  oncePlan,
  oncePreset,
  ruleFormError,
  resumedSessions,
  specFromForm,
  terminalLabels,
  TRIGGER_CHOICES,
  withAgentGuard,
  type AgentMode,
  type AutomationFormState,
  type LiveTerminal,
  type TextMode,
} from "./automationForm";
import { HandoffModelSettings } from "../terminal/HandoffModelFields";
import { automationConnectionGuard, changeRuleStatus, confirmProviderPause, fieldMutationFor, fireUnreceivedTargets, forgetFailureNotices, invalidateRuleReads, isUnknownMethod, pauseAllActiveRules, resumeAllPausedRules, pauseRules, pollAutomation, pollAutomationIfCurrent, refreshReviewIfCurrent, regenerateReview, resolveInterruptedTurn, retryTarget, reviewRequestFor, rulesBeforeCreate, submitReview, useAutomationStore, type AutomationReviewDraft, type CachedTarget } from "./automationStore";
import { copyText } from "../missions/ResultImport";
import { isAutomationDraftStale } from "./draftFreshness";
import { sessionOutputRevision } from "../terminal/activity";
import { createVisibleTicker } from "../visibleTicker";
import { AutomationRecovery } from "./AutomationRecovery";
import { AutomationDraftReview, captureDraft, reviewedDraftStatus } from "./AutomationDraftReview";
import type { TerminalRegistry } from "../terminal/registry";
import { AutomationRunBar, writingProgress } from "./AutomationRunBar";
import { AutomationDelivery, deliveryLabel, targetAnnouncement } from "./AutomationDelivery";
import { VirtualizedRuleList } from "./VirtualizedRuleList";

// 화면과 함께 받은 문구를 첫 렌더 전에 등록한다. 다시 열거나 언어를 바꿔도 추가 요청은 없다.
registerCatalog("automationPage", automationPageCatalog);

/** 화면이 떠 있는 동안 목록을 다시 읽는 주기. */
const POLL_MS = 2_000;
/** 카운트다운 갱신 주기. */
const subscribeSecond = createVisibleTicker(1_000);
const noSubscription = () => () => {};

function Countdown({ at, once = false }: { at: number; once?: boolean }) {
  const { t } = useI18n();
  const seconds = useSyncExternalStore(subscribeSecond,
    () => Math.max(0, Math.ceil((at - Date.now()) / 1000)), () => 0);
  return <>{once ? countdownText(at, at - seconds * 1000, t)
    : t("automation.list.next", { time: formatDuration(seconds * 1000, t) })}</>;
}
/** "삭제"를 한 번 더 누르기를 기다리는 시간. */
const DELETE_CONFIRM_MS = 4_000;
// "그래도 보내기" 확인으로 바뀐 뒤 이 시간 안의 누름은 전체 실행으로 넘기지 않는다(두 번 누르기·Enter 길게 누르기).
const REPEAT_CONFIRM_MIN_MS = 600;
// 데몬 엔진 틱(500ms)이 접수된 보냄을 가져가고 목록에 나타나기까지 기다리는 시간.
const FIRE_SETTLE_MS = 600;
const HISTORY_PAGE_SIZE = 100;
const ONCE_HISTORY_LIMIT = 10;
const RETRY_FAILURE_REASONS = new Set([
  "input-blocked",
  "write-failed",
  "left-unsent",
  "cli-not-reading",
  "ai-error",
  "ai-empty-reply",
  "ai-rate-limited",
  "ai-not-configured",
]);
const AI_RETRY_REASONS = new Set([
  "ai-error", "ai-empty-reply", "ai-rate-limited", "ai-not-configured", "cli-not-reading", "input-blocked", "write-failed",
]);
const AI_FAILURE_REASONS = new Set([...AI_RETRY_REASONS, "ai-auth", "ai-rejected", "ai-max-tokens", "ai-quota"]);
const RULE_STATUS_FILTERS = ["all", "attention", "waiting", "running", "success", "failure"] as const;
const RULE_SORTS = ["priority", "name", "created"] as const;

function ruleFilterStatus(rule: AutomationRule): Exclude<(typeof RULE_STATUS_FILTERS)[number], "all" | "attention"> {
  if (rule.status === "ended") return rule.ended_reason === "completed" ? "success" : "failure";
  if (rule.targets.some(target => target.in_flight || ("retryQueued" in target && target.retryQueued))) return "running";
  if (rule.targets.some(target => AI_FAILURE_REASONS.has(target.reason_code ?? ""))) return "failure";
  return "waiting";
}

// ‘확인 필요’는 실행 상태와 겹친다. 여러 터미널 중 하나만 승인 대기인 경우도 포함한다.
function needsIntervention(target: AutomationTargetState): boolean {
  if (scheduledQuotaRetryAt(target) !== null && !target.progress?.commit) return false;
  return !!target.progress?.commit || (target.phase !== "done" && (
    targetNeedsAttention(target) || !!interruptionToken(target) || target.reason_code === "edit-review"
    || target.reason_code === "left-unsent" || RETRY_FAILURE_REASONS.has(target.reason_code ?? "")
  ));
}

type RuleLocation = { ruleId: string; destination: "status" | "card" }
  | { ruleId: string; destination: "target"; sessionId: string };

function canRetryAiTarget(state: CachedTarget): boolean {
  if (state.phase === "done" || state.in_flight || state.retryQueued
    || state.review_status === "pending" || state.review_status === "partial") return false;
  const reason = state.reason_code ?? "";
  return state.phase === "paused"
    ? reason !== "ai-max-tokens" && AI_FAILURE_REASONS.has(reason) && !AI_RETRY_REASONS.has(reason)
    : AI_RETRY_REASONS.has(reason);
}

// fire_now는 실패한 대상만 고를 수 없다. 인증 오류 등으로 멈춘 대상은 건너뛰고
// 이미 성공한 터미널에만 다시 보낼 수도 있으므로 대상별 복구와 구분한다.
function repeatSendRisk(rule: AutomationRule) {
  // 단계 없는 텍스트 규칙도 두 번 보내면 같은 글이 보낸 터미널에 다시 간다(차례대로 보내기는 다음 단계가 간다).
  const writer = !!rule.spec.writer;
  if (!(writer || !rule.spec.steps?.length) || rule.status !== "active" || rule.targets.length < 2) return null;
  let wouldRepeat = false;
  const completedRequests = new Set<string>();
  for (const target of rule.targets) {
    if (target.fires <= 0 || !canFireTargetNow(target) || canRetryAiTarget(target)) continue;
    wouldRepeat = true;
    if (target.manual_fire?.status === "completed") completedRequests.add(target.manual_fire.request_id);
  }
  if (!wouldRepeat) return null;
  // 일부 입력은 이미 터미널에 남아 재시도할 수 없다. 전체 실행은 성공한 대상에만 다시 보낼 수 있다.
  if (rule.targets.some(target => target.phase !== "done" &&
    (target.reason_code === "left-unsent" || target.reason_code === "submit-timeout"))) return "partial";
  // 못 보낸 글은 데몬이 저절로 다시 보낸다. AI 규칙에는 그 터미널만 다시 시도하는 길이 있고, 한 글 규칙에는
  // 기다리는 길밖에 없다.
  if (rule.targets.some(canRetryAiTarget)) return writer ? "failed" : "processing";
  // 같은 요청의 다른 대상이 접수만 된 동안에는 완료한 대상에만 다시 보낼 수 있다.
  // 별도 요청으로 예약된 터미널은 기존대로 전송 대상에서만 제외한다.
  const processing = rule.targets.some(target => target.phase !== "done" &&
    (("retryQueued" in target && target.retryQueued) || (target.in_flight ?? (target.reason_code === "ai-writing"))
      || (target.manual_fire?.status === "pending" && completedRequests.has(target.manual_fire.request_id))));
  // 보류 중인 대상은 "지금 보내기"를 받지 못한다 — 데몬이 그 이유를 보이고 예약을 끝낸다(비보호 규칙의 쿨다운만
  // 예약을 유지한다). 요청에서 그 대상을 뺄 수 없으니, 보낸 터미널에만 다시 가지 않게 전체 실행을 막는다.
  const held = rule.targets.some(target => target.phase === "held"
    && !(target.reason_code === "cooldown" && rule.spec.protected !== true));
  // 아직 한 번도 받지 못한 터미널이 있으면 전체 실행은 받은 터미널에 같은 글만 다시 준다. 언제 받을지는 규칙의
  // 조건이 정하므로 막지 않고 먼저 알린다.
  const unreceived = !writer && rule.targets.some(target => target.phase !== "done" && target.fires === 0);
  return processing ? "processing" : held ? "partial" : unreceived ? "repeat" : null;
}

/** 끝낼 시각 바로 고르기(지금부터). "아침 7시"는 따로. */
const END_QUICK: ReadonlyArray<readonly [string, number]> = [
  ["schedule.quick.1h", 60 * 60 * 1_000],
  ["automation.form.endAt.3h", 3 * 60 * 60 * 1_000],
  ["automation.form.endAt.8h", 8 * 60 * 60 * 1_000],
];

const ONCE_QUICK: ReadonlyArray<readonly [string, number]> = [
  ["schedule.quick.1m", 60 * 1_000],
  ["schedule.quick.5m", 5 * 60 * 1_000],
  ["schedule.quick.30m", 30 * 60 * 1_000],
  ["schedule.quick.1h", 60 * 60 * 1_000],
];

/** 화면이 쓰는 클라이언트(시험 주입 seam). */
export type AutomationPageClient = Pick<
  DaemonClient,
  | "automationCreate"
  | "automationList"
  | "automationHistoryPage"
  | "automationHistoryQuery"
  | "automationHistoryManage"
  | "automationFields"
  | "automationContext"
  | "automationCommit"
  | "automationProviders"
  | "automationDiagnostics"
  | "automationVersions"
  | "automationQuality"
  | "automationUpdate"
  | "automationFireAccepted"
  | "automationDelete"
  | "automationAiGet"
  | "automationAiSet"
  | "automationAiClear"
  | "automationAiTest"
  | "automationAiModels"
  | "scheduleCreate"
  | "scheduleList"
  | "scheduleCancel"
  | "transportStatus"
>;

/** AI가 작성으로 바꿀 때 채우는 안전한 기본 최대 횟수(비어 있을 때만). */
const AI_DEFAULT_MAX_FIRES = "20";

/** 연결 주소 바로 고르기(OpenAI 호환 API). 로컬 서버는 키 없이 부른다. */
const AI_URL_PRESETS: ReadonlyArray<readonly [string, string]> = [
  ["OpenAI", "https://api.openai.com/v1"],
  ["OpenRouter", "https://openrouter.ai/api/v1"],
  ["Ollama", "http://localhost:11434/v1"],
  ["LM Studio", "http://localhost:1234/v1"],
];

/** 모델 목록을 불러온 상태(AI 연결 폼). */
type ModelListState =
  | { status: "idle"; list?: never }
  | { status: "loading"; list?: string[] }
  | { status: "ok"; list: string[] }
  | { status: "fail"; message: string; list?: string[] };

/** 모델 드롭다운에서 "직접 입력…"을 뜻하는 값(모델 id와 겹치지 않게 제어 문자로 시작). */
const MANUAL_MODEL = "\u0000manual";

/** 키 없이 부르는 로컬 서버(Ollama·LM Studio …)인가. */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname;
    return host === "localhost" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return false;
  }
}

type AiNote = { ok: boolean; text: string };
type AiConnectionAction = "save" | "test" | "clear" | null;

// 연결을 확인하는 도중 터미널로 이동해도 중복 저장하거나 실패한 연결로 규칙을 만들지 않는다.
// 클라이언트별로 최신 확인 하나만 메모리에 둔다. 입력한 키와 폼은 보관하지 않는다.
type ConnectionCheck = { action: AiConnectionAction; config: AutomationAiConfig | null; result: AutomationAiTestResult | null };
const connectionChecks = new WeakMap<AutomationPageClient, StoreApi<ConnectionCheck>>();
function connectionCheckFor(client: AutomationPageClient | null) {
  const existing = client && connectionChecks.get(client);
  if (existing) return existing;
  const store = createStore<ConnectionCheck>(() => ({ action: null, config: null, result: null }));
  if (client) connectionChecks.set(client, store);
  return store;
}

/** AI 연결을 읽은 상태(화면에서 "AI가 작성"을 처음 고를 때 읽는다). */
type AiConnectionState =
  | { status: "idle" | "loading" | "unsupported"; config: null }
  | { status: "ready"; config: AutomationAiConfig | null; endpoints: AutomationAiConfig[] | null; supportsContinuous: boolean }
  | { status: "error"; config: null; error: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 키 저장·지우기 실패의 문구 — 저장소(키체인)가 거절했다면 원인과 할 일, 아니면 데몬 메시지 그대로. */
function keyStoreErrorText(error: unknown, action: "save" | "clear", t: TFunc): string {
  const failure = credentialStoreFailureOf(error);
  return failure
    ? credentialFailureText(action, failure, t)
    : t("automation.error.request", { message: messageOf(error) });
}

/** 연결 확인·모델 목록의 실패 문구 — 키체인이 저장된 키 읽기를 거절했다면 원인과 할 일, 아니면 데몬 문구 그대로. */
function resultFailureText(message: string | null | undefined, t: TFunc): string {
  const failure = credentialStoreFailureInMessage(message);
  return failure ? credentialFailureText("read", failure, t) : message ?? "";
}

type OnceOutcome =
  | { status: "scheduled"; label: string }
  | { status: "failed" | "unknown"; label: string; message: string };

function requestOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof RpcClientError)) return true;
  // term-client uses BUSY both for a daemon rejection and for an RPC deadline, with the same
  // code and `retryable`. The bridge stamps `reason_code: "rpc_deadline"` on its own deadline,
  // so read that first; the message stays as the fallback for a bridge that does not stamp it.
  // A BUSY carrying any other reason_code is a daemon refusal, not a lost reply.
  const reason = error.details?.reason_code;
  const deadline = error.code === "BUSY" && (reason === "rpc_deadline"
    || (reason === undefined && error.message === "rpc timed out"));
  return deadline
    || ["DAEMON_UNAVAILABLE", "PROTOCOL_MISMATCH", "OUTCOME_UNKNOWN", "INPUT_OUTCOME_UNKNOWN"].includes(error.code);
}

/** 폼 오류마다 고칠 칸(앞의 것이 없으면 다음 것). 목표·단계 칸은 제출 처리에서 따로 옮긴다. */
const PROBLEM_FIELDS: Record<string, readonly string[]> = {
  "automation.error.goal": ["#automation-goal"],
  "automation.error.targets": [".automation-picker-item input", 'input[name="automation-target"]:checked'],
  "automation.error.targetsMany": [".automation-picker-item input:checked"],
  "automation.error.agents": [".automation-agent-list input", 'input[name="automation-agents"]:checked'],
  "automation.error.name": ["#automation-name"],
  "automation.error.priority": ["#automation-priority"],
  "automation.error.interval": ["#automation-every"],
  "automation.error.quiet": ["#automation-idle"],
  "automation.error.selfTrigger": ["#automation-phrase"],
  "automation.error.text": ["#automation-text"],
  "automation.error.onceText": ["#automation-text"],
  "automation.error.nothing": ["#automation-text"],
  "automation.error.past": ["#automation-once"],
  "automation.error.steps": [".automation-steps textarea"],
  "automation.error.stepEmpty": ['.automation-steps textarea[aria-invalid="true"]', ".automation-steps textarea"],
  "automation.error.stepsTotal": [".automation-steps textarea"],
  "automation.error.selfStop": ["#automation-stop"],
  "automation.error.maxFires": ["#automation-max"],
  "automation.error.stallLimit": ["#automation-stall"],
  "automation.error.endAt": ["#automation-end"],
  "automation.error.endPast": ["#automation-end"],
};

/** 문구 오류(`automation.error.phrase`)는 조건의 문구가 먼저 걸린다 — 그것이 멀쩡하면 고급 설정의 멈출 문구다. */
function triggerPhraseFails(form: AutomationFormState): boolean {
  return form.trigger === "output" && phraseError(form.phrase.trim()) !== null;
}

/** 저장되는 문구(앞뒤 공백을 뺀 값)의 바이트 — 빈 칸이면 null. 한도 검사(phraseError)와 같은 값을 센다. */
function phraseBytes(phrase: string): number | null {
  const saved = phrase.trim();
  return saved === "" ? null : utf8ByteLength(saved);
}

/** 문구 칸 밑의 지금 크기 — 한도를 넘으면 오류 문구로 바뀐다. */
function PhraseBytes({ id, phrase, t }: { id: string; phrase: string; t: TFunc }): JSX.Element | null {
  const bytes = phraseBytes(phrase);
  if (bytes === null) return null;
  const max = AUTOMATION_LIMITS.PHRASE_MAX_BYTES;
  return (
    <small id={id} className={bytes > max ? "automation-error" : "automation-hint"}>
      {t(bytes > max ? "automation.form.phrase.tooLong" : "automation.form.phrase.bytes", { bytes, max })}
    </small>
  );
}

/** 오류가 가리키는 칸의 선택자(앞의 것이 없으면 다음 것). */
function problemSelectors(errorKey: string, form: AutomationFormState): readonly string[] {
  return errorKey === "automation.error.phrase"
    ? [triggerPhraseFails(form) ? "#automation-phrase" : "#automation-stop"]
    : PROBLEM_FIELDS[errorKey] ?? [];
}

// scrollIntoView는 바깥 창까지 밀어 머리와 다음 승인 대기 단추를 가린다.
// 좁은 창에서는 두 열을 쌓아 본문 하나만 스크롤한다.
function scrollInAutomation(element: HTMLElement, mode: "center" | "if-needed" = "center"): void {
  const column = element.closest<HTMLElement>(".automation-side, .automation-form");
  if (!column) return;
  const viewport = getComputedStyle(column).overflowY === "visible" ? column.closest<HTMLElement>(".automation-body") : column;
  if (!viewport) return;
  const bounds = viewport.getBoundingClientRect();
  const footer = column.matches(".automation-form") ? column.querySelector<HTMLElement>(".automation-form-actions") : null;
  const height = bounds.height - (footer?.offsetHeight ?? 0);
  // 도움말은 닫기 단추와 첫 안내 줄을 함께 보여 준다. 다 들어가지 않으면 초점이 우선이다.
  const group = element.closest('.automation-target, .automation-fields [role="note"]');
  const rect = group?.getBoundingClientRect();
  const margin = group?.matches('[role="note"]') ? 0 : 12;
  const target = rect && rect.height + 2 * margin <= height ? rect : element.getBoundingClientRect();
  if (mode === "if-needed" && target.top >= bounds.top && target.bottom <= bounds.top + height) return;
  viewport.scrollTop += target.top - bounds.top - Math.max(margin, (height - target.height) / 2);
}

function focusInAutomation(field: HTMLElement | null | undefined) {
  if (!field) return;
  field.focus({ preventScroll: true });
  scrollInAutomation(field);
}

function focusRuleEditor(heading: HTMLElement | null) {
  const goal = heading?.closest("form")?.querySelector<HTMLTextAreaElement>("#automation-goal");
  // 저장된 값 대신 지금 열린 초안을 기준으로 삼아 사용자가 이미 고친 목표를 선택하지 않는다.
  if (goal && isRedactedGoal(goal.value)) {
    focusInAutomation(goal);
    goal.select();
  } else {
    heading?.focus();
  }
}

// WebKit은 일반 Tab으로 단추를 건너뛸 수 있다. 초점이 실제로 이동할 때만
// 기본 동작을 막아 목록 양 끝에서는 브라우저가 다음 영역으로 나가게 한다.
function stepTab(event: ReactKeyboardEvent<HTMLElement>, stops: HTMLElement[], start?: HTMLElement | null) {
  const target = event.target as HTMLElement;
  const index = stops.indexOf(target);
  if (index < 0 && target !== start) return;
  const next = stops[index + (event.shiftKey ? -1 : 1)];
  if (!next) return;
  next.focus();
  if (document.activeElement === next) event.preventDefault();
}

/**
 * 폼 오류는 아래 막대에만 뜬다 — 문제가 화면 위쪽(터미널 고르기)이나 방금 펼친 고급 설정에 있으면
 * 어디를 고칠지 찾아야 했다. 그 칸으로 초점을 옮기고 화면 가운데로 끌어온다(펼친 칸이 그려진 뒤).
 */
function focusProblemField(formElement: HTMLFormElement, errorKey: string, form: AutomationFormState): void {
  const selectors = problemSelectors(errorKey, form);
  requestAnimationFrame(() => {
    const field = selectors.map((selector) => formElement.querySelector<HTMLElement>(selector)).find(Boolean);
    if (!field) return;
    if (getComputedStyle(formElement).overflowY === "visible") focusInAutomation(field);
    else {
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: "center" });
    }
  });
}

/** 데몬이 `reason_code`로 알린, 사람이 고칠 수 있는 거절 — 데몬의 영어 문구 대신 풀어 쓴다. */
const RULE_REJECTIONS = new Set([
  "automation_rule_limit",
  "automation_target_ended",
  "automation_rule_missing",
  "automation_rule_not_running",
  "automation_rule_changed",
  "automation_execution_changed",
  "automation_request_superseded",
  "automation_targets_changed",
  "automation_session_busy",
  "automation_no_ready_target",
  "automation_target_missing",
  "automation_target_not_retryable",
  "automation_target_received",
  "automation_target_not_ready",
  "automation_history_unavailable",
  "automation_sensitive_goal",
  "automation_preview_only",
  "version_risk",
  "automation_review_missing",
  "automation_review_changed",
  "automation_review_stale",
  "automation_draft_changed",
  "automation_draft_current",
  "automation_review_not_pending",
  "automation_undo_missing",
  "automation_undo_changed",
  "automation_undo_unsafe",
  "automation_undo_failed",
  // 규칙 저장소를 읽지 못해 어떤 동작도 시작하지 못한 경우 — "잠시 후 다시 시도"가 아니라 저장소 확인이 필요하다.
  "automation_restore_failed",
  // 전체 자동 입력이 멈춰 있어 지금 실행·재생성·승인을 받지 않는 경우 — 먼저 다시 시작해야 한다.
  "automation_paused",
  // AI가 쓰는 규칙이 아니어서 초안을 다시 만들 수 없는 경우.
  "automation_not_ai_writer",
]);

// 실행 횟수와 상태만 달라져도 updated_at_ms가 바뀐다. 편집 대상인 설정만 비교한다.
function editChanged(base: AutomationRule["spec"], latest: AutomationRule["spec"]): boolean {
  return JSON.stringify(base) !== JSON.stringify(latest);
}

function editLockName(ruleId: string): string {
  return `iyagi:automation-edit:${ruleId}`;
}

async function saveRuleEdit(
  client: AutomationPageClient, ruleId: string, base: AutomationFormState["editBase"],
  spec: AutomationRule["spec"], warn: (key: string) => void,
): Promise<AutomationRule | null> {
  const write = () => client.automationUpdate({ rule_id: ruleId, spec });
  const checkAndWrite = async () => {
    let latest: AutomationRule | undefined;
    try {
      await useAutomationStore.getState().refresh(client);
      const state = useAutomationStore.getState();
      if (state.error !== null) {
        warn("automation.form.editCheckFailed");
        return null;
      }
      latest = state.rules.find(rule => rule.rule_id === ruleId);
    } catch {
      warn("automation.form.editCheckFailed");
      return null;
    }
    if (!latest) {
      warn("automation.error.rejected.automation_rule_missing");
      return null;
    }
    if (!base || editChanged(base, latest.spec)) {
      warn("automation.form.editConflict");
      return null;
    }
    return write();
  };
  // 조회와 저장을 같은 잠금 안에서 수행한다. 대기시킨 초안이 나중에 저장되지 않게 한다.
  if (!navigator.locks) return checkAndWrite();
  return navigator.locks.request(editLockName(ruleId), { ifAvailable: true }, lock => {
    if (lock) return checkAndWrite();
    warn("automation.form.editBusy");
    return null;
  });
}

function ruleRequestErrorText(error: unknown, t: TFunc): string {
  const params = { message: messageOf(error) };
  if (requestOutcomeUnknown(error)) return t("automation.error.ruleUnconfirmed", params);
  const reason = error instanceof RpcClientError ? error.details?.reason_code : undefined;
  if (reason && RULE_REJECTIONS.has(reason)) {
    return t(`automation.error.rejected.${reason}`, { max: AUTOMATION_LIMITS.MAX_LIVE_RULES });
  }
  // 적용은 됐지만 저장하지 못한 경우 — 데몬은 이미 처리했다. "거절"도 "결과 미확인"도 아니므로
  // 전용 문구로 알린다. "잠시 후 다시 시도"는 틀린 안내다(다시 보내도 같은 저장 실패가 난다).
  if (reason === "automation_applied_not_persisted") return t("automation.error.appliedNotPersisted", params);
  if (error instanceof RpcClientError && error.code === "BUSY") {
    // 재시도 가능한 BUSY만 "잠시 후 다시 시도"를 권한다. 재시도 불가로 온 BUSY는 데몬이
    // 받아 주지 않은 것이므로, 다시 보내기 전에 현재 상태를 확인하라고 알린다.
    return error.retryable ? t("automation.error.ruleBusy", params) : t("automation.error.ruleBusyNoRetry", params);
  }
  return t("automation.error.request", params);
}

function onceOutcome(label: string, result: PromiseSettledResult<unknown>): OnceOutcome {
  if (result.status === "fulfilled") return { status: "scheduled", label };
  const reason: unknown = result.reason;
  // schedule.create에는 멱등 키가 없어 응답 유실 후에는 예약 여부를 단정할 수 없다.
  return { status: requestOutcomeUnknown(reason) ? "unknown" : "failed", label, message: messageOf(reason) };
}

/** 화면을 떠나 그 터미널로 간다(목록의 터미널 이름을 누르면). */
function revealSession(sessionId: string): void {
  const state = useWorkbenchStore.getState();
  const pane = Object.values(state.panes).find(
    (candidate) => candidate.sessionId === sessionId && candidate.phase !== "exited" && candidate.phase !== "failed",
  );
  if (!pane) return;
  const tab = state.tabs.find(
    (candidate) =>
      candidate.kind === "terminal" && candidate.root && listLeaves(candidate.root).some((leaf) => leaf.id === pane.leafId),
  );
  if (tab) state.setActiveTab(tab.id);
  state.setPage("terminal");
  state.focusPane(pane.leafId);
}

function readyAi(result: AutomationAiConfigResult): AiConnectionState {
  return {
    status: "ready",
    config: result.config ?? null,
    endpoints: result.endpoints ?? null,
    supportsContinuous: result.supports_continuous === true,
  };
}

// 화면을 떠나도 실행 요청은 취소되지 않는다. 같은 연결·규칙의 즉시 실행과 대상 재시도는 함께 잠근다.
// 중단하면 abort가 아직 보내지 않은 요청을 막고 늦은 성공·거절 안내를 버린다. 접수된 작성은 데몬의 pause가 끊는다.
type PendingFire = { ruleId: string; sessions: readonly string[]; abort?: AbortController; verifying?: boolean };

function decisionChanged(before: AutomationRuleSnapshot, after: AutomationRuleSnapshot | undefined) {
  if (!after || after.status !== before.status || before.execution_revision !== after.execution_revision) return true;
  // 구 데몬에서도 승인·중단 토큰 변경을 알린다. 초 단위 시계나 원문은 비교·전송하지 않는다.
  if (after.execution_revision != null) return false;
  return before.targets.some((target, index) => {
    const next = after.targets[index];
    return target.review_id !== next?.review_id || target.review_status !== next?.review_status;
  }) || after.targets.slice(before.targets.length).some(target => target.review_id != null);
}
const pendingFires = new WeakMap<AutomationPageClient, StoreApi<readonly PendingFire[]>>();
// 같은 규칙에 이전 저장이 늦게 적용되어 새 목표를 덮지 않도록 화면을 다시 열어도 저장 순서를 지킨다.
const pendingSaves = new WeakMap<AutomationPageClient, StoreApi<readonly string[]>>();
function pendingFor<T>(client: AutomationPageClient | null, requests: WeakMap<AutomationPageClient, StoreApi<readonly T[]>>) {
  const existing = client && requests.get(client);
  if (existing) return existing;
  const store = createStore<readonly T[]>(() => []);
  if (client) requests.set(client, store);
  return store;
}

// 사람이 승인해야 하는 초안 작성은 터미널에 바로 입력하지 않는다.
// 자동 제출 정책이 있거나 보호 여부를 모르는 경우에는 전송으로 취급한다.
// FULL ACCESS 규칙은 승인 대기를 만들지 않으므로 초안 규칙이 아니다.
function draftsOnly({ spec }: AutomationRule): boolean {
  const writer = spec.writer;
  return !!writer && "protected" in spec && spec.protected === true && !("policy" in writer && writer.policy != null)
    && !specFullAccess(spec);
}

// 목록을 다시 읽으면 진행이 바뀐 규칙이 새 객체로 온다. 요청한 규칙이 아직 활성인지만 본다 —
// 설정·대상이 바뀌었는지는 잠금 안에서 화면에 본 내용과 비교한다.
function activeRule(rules: readonly AutomationRule[], ruleId: string): boolean {
  return rules.some(rule => rule.rule_id === ruleId && rule.status === "active");
}

// 같은 터미널의 현재 처리 상태만 사용한다. 목록 순서나 이전 실행 시각으로 우선순위를 추측하지 않는다.
function executionLocks(rules: readonly AutomationRule[], pending: readonly PendingFire[]) {
  const ruleIds = new Set(pending.map(request => request.ruleId));
  const verifying = new Set(pending.filter(request => request.verifying).map(request => request.ruleId));
  const sessions = new Set(pending.flatMap(request => request.sessions));
  const processing = new Map<string, AutomationRule | null>();
  for (const rule of rules) {
    if (rule.status !== "active") continue;
    const draft = draftsOnly(rule);
    for (const target of rule.targets) {
      if (target.phase === "done") continue;
      // 접수 대기 중에도 겹치는 전송은 막되, 실제 처리 규칙의 이름은 데몬이 확인한 뒤에만 표시한다.
      if (!draft && "retryQueued" in target && target.retryQueued) sessions.add(target.session_id);
      if (!(target.in_flight ?? (target.reason_code === "ai-writing"))) continue;
      if (!draft || target.reason_code !== "ai-writing") sessions.add(target.session_id);
      // 중복된 스냅샷에서는 어느 규칙이 먼저인지 알 수 없다.
      const id = target.session_id;
      processing.set(id, processing.has(id) ? null : rule);
    }
  }
  return { ruleIds, sessions, processing, verifying };
}

function isCoolingDown(target: AutomationTargetState): boolean {
  return target.phase === "held" && target.reason_code === "cooldown";
}

// 전체 전송은 일부 대상만 제외해서 요청할 수 없다. 재시도는 지정한 터미널만 차지한다.
function executionSessions(rule: AutomationRule, sessionId?: string, editRevision?: string): string[] {
  if (sessionId != null) {
    const target = rule.targets.find(item => item.session_id === sessionId);
    if (editRevision) {
      const snapshot: AutomationRuleSnapshot = rule;
      return snapshot.rule_revision === editRevision && rule.spec.writer && target?.reason_code === "edit-review"
        && target.phase === "paused" && !target.in_flight ? [sessionId] : [];
    }
    return rule.spec.writer && target && canRetryAiTarget(target) ? [sessionId] : [];
  }
  // "repeat"은 카드가 먼저 알리고 한 번 더 눌러야 보내는 상태라 여기서 막지 않는다.
  const risk = repeatSendRisk(rule);
  return risk && risk !== "repeat" ? [] : rule.targets.filter(canFireTargetNow).map(target => target.session_id);
}

function sameSelection(saved: readonly string[], selected: readonly string[]): boolean {
  if (saved.length !== selected.length) return false;
  const ids = new Set(selected);
  return saved.every(id => ids.has(id));
}

// fire_now는 편집 폼이 아니라 저장된 규칙 전체에 적용된다. 선택 순서만 바뀌면 범위는 같다.
function hasUnsavedScope(rule: AutomationRule, draft: AutomationFormState | null): boolean {
  if (!rule.spec.writer || draft?.editingRuleId !== rule.rule_id) return false;
  const { target, agents } = rule.spec;
  if (target.kind !== draft.targetKind) return true;
  if (target.kind === "sessions" && !sameSelection(target.session_ids, draft.sessionIds)) return true;
  if (agents == null) return draft.agentMode !== "any";
  if (agents.length === 0) return draft.agentMode !== "anyAi";
  return draft.agentMode !== "only" || !sameSelection(agents, draft.agents);
}

/** 요청 실패가 어느 규칙·"한 번" 항목의 것인지 — 오류는 그 항목 바로 옆에 보인다. */
const ruleErrorKey = (ruleId: string) => `rule:${ruleId}`;
const PAUSE_ALL_KEY = "pause-all";
// 실행 요청의 응답을 기다리는 동안 보낸 중단. 그 요청과 따로 잠근다.
const stopKey = (key: string) => `stop:${key}`;
// 응답을 기다리는 실행 요청의 취소 신호. 저장 확인용 잠금에는 없다.
const fireAbort = (pending: readonly PendingFire[], key: string) =>
  pending.find(item => item.abort && ruleErrorKey(item.ruleId) === key)?.abort;
const FORM_KEY = "form";
const onceErrorKey = (scheduleId: string) => `once:${scheduleId}`;

// 화면을 나가도 생성 요청은 계속된다. 같은 데몬에 같은 정의를 다시 제출하면
// 별개 규칙이 생기므로 응답 처리 중에만 공유한다. 편집과 한 번 예약은 별도 경로다.
const pendingCreations = new WeakMap<AutomationPageClient, StoreApi<readonly string[]>>();
function creationsFor(client: AutomationPageClient | null) {
  const existing = client && pendingCreations.get(client);
  if (existing) return existing;
  const store = createStore<readonly string[]>(() => []);
  if (client) pendingCreations.set(client, store);
  return store;
}

function newRuleForm(): AutomationFormState {
  const { tabs, panes, automationLeafId } = useWorkbenchStore.getState();
  const preselect = liveTerminals(tabs, panes).find(terminal => terminal.leafId === automationLeafId) ?? null;
  // 전역 기본값은 새 규칙의 시작값일 뿐이다 — 고친 규칙은 저장된 spec.full_access를 그대로 읽는다.
  return { ...defaultForm(preselect, Date.now()), fullAccess: usePreferences.getState().automationFullAccess };
}

/** 작성 중인 초안은 화면을 다시 열어도 같은 객체를 읽고, 아직 손대지 않은 폼의 선택은 이 화면에만 둔다. */
function useRuleForm() {
  const draft = useAutomationStore(s => s.draft);
  const [emptyForm, setEmptyForm] = useState(newRuleForm);
  const emptyFormRef = useRef(emptyForm);
  const currentForm = useCallback(() => useAutomationStore.getState().draft ?? emptyFormRef.current, []);
  const setForm = useCallback((change: AutomationFormState | ((value: AutomationFormState) => AutomationFormState), preserve = true) => {
    const current = currentForm();
    const next = typeof change === "function" ? change(current) : change;
    if (next === current) return;
    if (preserve || formHasDraft(next) || useAutomationStore.getState().draft !== null) {
      useAutomationStore.setState({ draft: next });
    } else {
      emptyFormRef.current = next;
      setEmptyForm(next);
    }
  }, [currentForm]);
  const replaceForm = useCallback((next: AutomationFormState) => {
    emptyFormRef.current = next;
    setEmptyForm(next);
    if (useAutomationStore.getState().draft !== null) useAutomationStore.setState({ draft: null });
  }, []);
  return { form: draft ?? emptyForm, setForm, replaceForm, currentForm, hasDraft: draft !== null };
}

export function AutomationPage({ client, handoffController }: {
  client: AutomationPageClient | null;
  handoffController?: HandoffController & { registry?: TerminalRegistry };
}): JSX.Element {
  const { t, language } = useI18n();
  const tabs = useWorkbenchStore((s) => s.tabs);
  const panes = useWorkbenchStore((s) => s.panes);
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const rules = useAutomationStore((s) => s.rules);
  const recent = useAutomationStore((s) => s.history);
  const pauseFailures = useAutomationStore((s) => s.pauseFailures);
  const regenerations = useAutomationStore(s => s.regenerations);
  const unconfirmed = rules.filter(rule => rule.status === "active" && pauseFailures.has(rule.rule_id));
  const unsupported = useAutomationStore((s) => s.unsupported);
  // 데몬은 앱을 업데이트·재시작해도 옛 버전으로 남는다 — 새 기능이 알아보기 어려운 오류로
  // 실패하기 전에(예: "invalid handoff action") 재시작할 곳을 알린다.
  const [daemonOutdated, setDaemonOutdated] = useState(false);
  useEffect(() => {
    let current = true;
    void client?.transportStatus?.().then(
      (status) => { if (current) setDaemonOutdated(status.daemonOutdated); },
      () => undefined,
    );
    return () => { current = false; };
  }, [client]);
  const loadError = useAutomationStore((s) => s.error);
  const reviewSyncRequired = useAutomationStore(s => s.reviewSyncRequired);
  const loaded = useAutomationStore((s) => s.loaded);
  // 목록 내용을 모르는 상태 — 첫 조회가 끝나기 전이거나, 조회가 실패해 보여 줄 캐시도 없을 때.
  // 이때는 "0개"·"규칙이 없습니다"라고 말하지 않는다(규칙이 사라진 것처럼 보인다).
  const listUnknown = !loaded || (loadError !== null && rules.length === 0);
  const activeCount = rules.filter((item) => item.status === "active").length;
  const pausedCount = rules.filter((item) => item.status === "paused").length;
  const scheduleItems = useScheduleStore((s) => s.items);
  const scheduleLoadError = useScheduleStore((s) => s.loadError);
  const live = useMemo(() => liveTerminals(tabs, panes), [tabs, panes]);
  const handoffSources = useMemo(() => live.flatMap(terminal => {
    const pane = panes[terminal.leafId];
    if (pane?.phase !== "live" || !pane.agent || !supportsHandoffReservation(pane.agent.agent, pane.agent.session_source, true)) return [];
    const source = handoffSource(pane);
    return source?.pid != null ? [source] : [];
  }), [live, panes]);
  const compositionKeys = useCompositionKeys(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formHeadingRef = useRef<HTMLHeadingElement>(null);
  const focusGoalOnOpen = useRef(false);
  const attachGoal = useCallback((field: HTMLTextAreaElement | null) => {
    if (field && focusGoalOnOpen.current) {
      focusGoalOnOpen.current = false;
      focusInAutomation(field);
    }
  }, []);
  const recoveries = useFireRecoveries();
  const checkFire = useCallback(async () => {
    if (client) await useAutomationStore.getState().refresh(client);
  }, [client]);
  const fires = useMemo(() => pendingFor(client, pendingFires), [client]);
  const saves = useMemo(() => pendingFor(client, pendingSaves), [client]);
  const pending = useStore(fires);
  const locks = useMemo(() => executionLocks(rules, pending), [rules, pending]);
  const globalPause = useAutomationStore(s => s.providerPaused);
  const setGlobalPause = useCallback((paused: boolean, revision: number) => {
    if (client) confirmProviderPause({ paused, revision });
  }, [client]);
  const regenerating = (ruleId: string) => regenerations.some(item => item.ruleId === ruleId && item.phase !== "failed");
  const executionBlocked = (ruleId: string) => globalPause || reviewSyncRequired || loadError !== null || locks.ruleIds.has(ruleId) || regenerating(ruleId);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRequests = useRef<Set<string>>(new Set());
  const startRequest = useCallback((key: string): boolean => {
    const pending = pendingRequests.current;
    if (pending.has(key)) return false;
    pending.add(key);
    setPendingKeys(new Set(pending));
    return true;
  }, []);
  const finishRequest = useCallback((key: string) => {
    pendingRequests.current.delete(key);
    setPendingKeys(new Set(pendingRequests.current));
  }, []);
  // 폼 요청은 기존처럼 전체를 잠그고, 개별 규칙은 그 규칙만 잠근다.
  const busy = pendingKeys.has(FORM_KEY);
  // 실행 응답이 늦거나 유실돼도 중단할 수 있다. 저장·재개·삭제 중에는 순서가 바뀌지 않게 기다린다.
  const stopBusy = (ruleId: string) => {
    const key = ruleErrorKey(ruleId);
    return busy || pendingKeys.has(PAUSE_ALL_KEY) || pendingKeys.has(stopKey(key)) ||
      (pendingKeys.has(key) && !fireAbort(pending, key));
  };
  const [onceOutcomes, setOnceOutcomes] = useState<Map<string, OnceOutcome> | null>(null);
  // 예약 결과를 확인하는 동안에는 직전의 빈 목록도 오래된 값이다. 정기 조회 때는 현재 목록을 유지한다.
  const scheduleListLoading = useScheduleStore((s) => !s.loaded || (busy && onceOutcomes !== null && s.pageLoading));
  // 검색어는 화면을 떠나도 유지한다 — "터미널을 확인하세요"를 따른 뒤 돌아왔을 때 같은 목록에서 이어서 찾는다.
  const terminalQuery = useAutomationStore(s => s.terminalQuery);
  const ruleQuery = useAutomationStore(s => s.ruleQuery);
  const setTerminalQuery = useCallback((query: string) => { useAutomationStore.setState({ terminalQuery: query }); }, []);
  const setRuleQuery = useCallback((query: string) => { useAutomationStore.setState({ ruleQuery: query }); }, []);
  const ruleStatusFilter = useAutomationStore(s => s.ruleStatusFilter);
  const setRuleStatusFilter = useCallback((filter: (typeof RULE_STATUS_FILTERS)[number]) => {
    useAutomationStore.setState({ ruleStatusFilter: filter });
  }, []);
  const ruleSort = useAutomationStore(s => s.ruleSort);
  const ruleSearchRef = useRef<HTMLInputElement>(null);
  const sideRef = useRef<HTMLElement>(null);
  const [savedRule, setSavedRule] = useState<string | null>(null);
  // 검색하거나 가상 목록에서 스크롤해도 열어 둔 규칙과 바로가기의 도착점을 유지한다.
  const [expandedRules, setExpandedRules] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const expandRule = useCallback((id: string, open: boolean) => {
    setExpandedRules(previous => {
      if (previous.get(id) === open) return previous;
      return new Map(previous).set(id, open);
    });
  }, []);
  const [location, setLocation] = useState<RuleLocation | null>(null);
  const locateRule = useCallback((next: RuleLocation) => {
    expandRule(next.ruleId, true);
    setLocation(next);
  }, [expandRule]);
  const finishLocation = useCallback(() => setLocation(null), []);
  const [createdSchedule, setCreatedSchedule] = useState<string | null>(null);
  const focusSaved = useRef(false);
  const focusRuleStatus = useCallback((id: string) => {
    const status = Array.from(sideRef.current?.querySelectorAll<HTMLElement>("[data-rule-status]") ?? [])
      .find(node => node.dataset.ruleStatus === id);
    focusInAutomation(status);
  }, []);
  useLayoutEffect(() => {
    if (!focusSaved.current || busy) return;
    focusSaved.current = false;
    const active = document.activeElement;
    if (active !== document.body && active?.id !== "automation-title" && !active?.matches('.automation-form button[type="submit"]')) return;
    if (savedRule) locateRule({ ruleId: savedRule, destination: "status" });
  }, [busy, savedRule, locateRule]);
  useLayoutEffect(() => {
    if (!createdSchedule || busy) return;
    const active = document.activeElement;
    if (active !== document.body && !active?.matches('.automation-form button[type="submit"]')) {
      setCreatedSchedule(null);
      return;
    }
    const status = Array.from(sideRef.current?.querySelectorAll<HTMLElement>("[data-schedule-status]") ?? [])
      .find(node => node.dataset.scheduleStatus === createdSchedule);
    if (!status) return;
    setCreatedSchedule(null);
    focusInAutomation(status);
  }, [busy, createdSchedule, scheduleItems]);
  const orderedRules = useMemo(() => {
    if (ruleSort === "priority") return rules;
    return [...rules].sort((a, b) => ruleSort === "name"
      ? ruleTitle(a.spec, t).localeCompare(ruleTitle(b.spec, t), language)
      : b.created_at_ms === a.created_at_ms ? 0 : b.created_at_ms < a.created_at_ms ? -1 : 1);
  }, [rules, ruleSort, t, language]);

  // 머리글의 개수와 이동 순서는 같은 목록을 쓴다. 검색에 가려졌거나 아직
  // 가상 목록에 그리지 않은 대상도 포함하고, 한 행에서는 본문 다음에 커밋이 온다.
  const { reviews, drafts, hasPartial } = useMemo(() => {
    const reviews: RuleJump[] = [];
    const drafts: RuleJump[] = [];
    let hasPartial = false;
    for (const rule of orderedRules) {
      for (const target of rule.targets) {
        const ruleId = rule.rule_id;
        const sessionId = target.session_id;
        if (rule.status !== "ended" && isPartialRecovery(target)) {
          hasPartial = true;
          reviews.push({ ruleId, sessionId, kind: "partial-recovery" });
        } else if (rule.status === "active" && isPendingReview(target)) {
          reviews.push({ ruleId, sessionId, kind: "pending-review" });
        } else if (isDraftReady(rule, target)) {
          drafts.push({ ruleId, sessionId, kind: "draft-ready" });
        }
        if (target.progress?.commit && client?.automationCommit) {
          reviews.push({ ruleId, sessionId, kind: "commit-review" });
        }
      }
    }
    return { reviews, drafts, hasPartial };
  }, [orderedRules, client?.automationCommit]);
  const reviewCount = reviews.length;
  const draftCount = drafts.length;
  const lastJump = useRef<Partial<Record<"review" | "draft", RuleJump>>>({});
  const [jump, setJump] = useState<RuleJumpRequest | null>(null);
  const jumpFocus = useRef<{ trigger: HTMLButtonElement; body: HTMLElement; scope: HTMLElement } | null>(null);
  const finishJump = useCallback((trigger: HTMLButtonElement, body?: HTMLElement | null) => {
    const scope = body?.closest<HTMLElement>(".automation-commit, .automation-target");
    jumpFocus.current = body && scope && document.activeElement === body ? { trigger, body, scope } : null;
    setJump(null);
  }, []);
  const jumpTo = (group: "review" | "draft", trigger: HTMLButtonElement) => {
    const items = group === "review" ? reviews : drafts;
    const last = lastJump.current[group];
    const previous = last ? items.findIndex(item => item.ruleId === last.ruleId
      && item.sessionId === last.sessionId && item.kind === last.kind) : -1;
    const next = items[previous + 1] ?? items[0];
    if (!next) return;
    lastJump.current[group] = next;
    expandRule(next.ruleId, true);
    setRuleQuery("");
    setRuleStatusFilter("all");
    setConfirmDelete(null);
    setJump({ ...next, trigger });
  };
  // 터미널 이름표는 목록 검색(대상 터미널 이름으로 찾기)에서도 쓰므로 필터보다 먼저 만든다.
  const labels = useMemo(() => terminalLabels(live), [live]);
  const liveSessionIds = useMemo(() => new Set(live.map((terminal) => terminal.sessionId)), [live]);
  const leafBySession = useMemo(() => new Map(live.map(p => [p.sessionId, p.leafId] as const)), [live]);
  const labelFor = useCallback(
    (sessionId: string): string => labels.get(sessionId) ?? t("automation.list.closedPane"),
    [labels, t],
  );
  const ruleSearch = ruleQuery.trim().toLowerCase();
  const [actionErrors, setActionErrors] = useState<ReadonlyMap<string, { message: string; revisionConflict: boolean }>>(() => new Map());
  const { visibleRules, counts, attention } = useMemo(() => {
    const terms = ruleSearch.split(/\s+/).filter(Boolean);
    const matches = terms.length === 0 ? orderedRules : orderedRules.filter((rule) => {
      const { spec } = rule;
      // 대상 터미널 이름으로도 찾는다 — 화면에서 본 터미널로 규칙을 찾는 일이 더 잦다.
      const text = [ruleTitle(spec, t), spec.trigger.kind === "output" ? spec.trigger.phrase : "", spec.stop_phrase,
        spec.text, spec.writer?.goal, ...(spec.steps ?? []),
        ...rule.targets.map(target => labelFor(target.session_id))].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
    const counts = { all: matches.length, attention: 0, waiting: 0, running: 0, success: 0, failure: 0 };
    const attention = new Map<string, number>();
    const visibleRules = matches.filter((rule: AutomationRuleSnapshot) => {
      const status = ruleFilterStatus(rule);
      counts[status]++;
      const id = rule.rule_id;
      const n = rule.targets.filter(needsIntervention).length;
      if (n || actionErrors.has(ruleErrorKey(id)) || recoveries.has(id) || pauseFailures.has(id)
          || (rule.status === "paused" && rule.call_budget?.remaining === 0)) {
        counts.attention++;
        attention.set(id, n || 1);
      }
      return ruleStatusFilter === "all" || ruleStatusFilter === status
        || (ruleStatusFilter === "attention" && attention.has(id));
    });
    return { visibleRules, counts, attention };
  }, [orderedRules, ruleStatusFilter, ruleSearch, t, labelFor, actionErrors, recoveries, pauseFailures]);
  useLayoutEffect(() => {
    if (jump && !visibleRules.some(rule => rule.rule_id === jump.ruleId)) finishJump(jump.trigger);
  }, [jump, visibleRules, finishJump]);
  // 쓰다 만 폼으로 돌아오면 고치던 규칙은 세부 설정부터 펼쳐 둔다.
  const [advancedOpen, setAdvancedOpen] = useState(() => useAutomationStore.getState().draft?.editingRuleId != null);
  const [error, setError] = useState<string | null>(null);
  const [creationFailure, setCreationFailure] = useState<{
    client: AutomationPageClient; form: AutomationFormState; formElement: HTMLFormElement; spec: AutomationSpec; message: string;
  } | null>(null);
  // 현재 오류와 칸을 함께 기억해 다른 설정을 고쳐도 잘못된 칸을 계속 표시한다.
  const [problem, setProblem] = useState<{ fieldId: string; message: string; errorKey: string } | null>(null);
  const invalidField = error !== null && problem?.message === error ? problem.fieldId : null;
  const invalidProps = (id: string, hint?: string): Pick<InputHTMLAttributes<HTMLInputElement>,
    "aria-invalid" | "aria-errormessage" | "aria-describedby"> => {
    if (invalidField !== id) return { "aria-describedby": hint };
    const errorId = "automation-form-error";
    return {
      "aria-invalid": true, "aria-errormessage": errorId,
      "aria-describedby": hint ? `${errorId} ${hint}` : errorId,
    };
  };
  // 문구 칸은 크기 표시를 읽게 하고, 한도를 넘으면 제출 전에도 잘못된 칸으로 표시한다. 한도는 바이트인데 칸(maxLength)은
  // 글자로 200자까지 받아, 한글 67자·이모지 51개부터는 만들기를 눌러야 넘친 줄 알았다. 저장은 ruleFormError가 막는다.
  const phraseProps = (id: string, phrase: string) => {
    const bytes = phraseBytes(phrase);
    return {
      ...invalidProps(id, bytes === null ? undefined : `${id}-bytes`),
      ...(bytes !== null && bytes > AUTOMATION_LIMITS.PHRASE_MAX_BYTES ? { "aria-invalid": true } : {}),
    };
  };
  // 동시에 실행한 다른 규칙의 요청이 먼저 실패한 카드의 안내를 지우지 않게 한다.
  const setActionError = useCallback((key: string, message?: string, revisionConflict = false) => {
    setActionErrors(current => {
      if (!message && !current.has(key)) return current;
      const next = new Map(current);
      if (message) next.set(key, { message, revisionConflict });
      else next.delete(key);
      return next;
    });
  }, []);
  const onceErrors = [...actionErrors].filter(([key]) => key.startsWith("once:"));
  // 다른 탭의 편집으로 검색 결과에서 빠진 규칙도 충돌 안내를 잃지 않는다.
  const hiddenConflicts = (ruleSearch || ruleStatusFilter !== "all") && actionErrors.size
    ? rules.filter(rule => actionErrors.get(ruleErrorKey(rule.rule_id))?.revisionConflict && !visibleRules.includes(rule))
    : [];
  // 열려 있던 초안 검토도 화면을 떠나도 유지한다(고친 내용 포함) — 돌아오면 같은 초안을 다시 연다.
  const review = useAutomationStore(s => s.openDraft);
  const setReview = useCallback((next: AutomationReviewDraft | null) => { useAutomationStore.setState({ openDraft: next }); }, []);
  // 목록의 스크롤 위치도 이어 받는다 — 터미널을 확인하러 갔다 돌아왔을 때 읽던 자리에서 계속 읽는다.
  useLayoutEffect(() => {
    const side = sideRef.current;
    const saved = useAutomationStore.getState().listScrollTop;
    if (!side) return;
    const body = side.closest<HTMLElement>(".automation-body");
    const viewport = () => body && side.scrollHeight <= side.clientHeight ? body : side;
    if (saved > 0) viewport().scrollTop = saved;
    return () => {
      useAutomationStore.setState({ listScrollTop: viewport().scrollTop });
    };
  }, []);
  useLayoutEffect(() => {
    if (!location || visibleRules.some(rule => rule.rule_id === location.ruleId)) return;
    focusInAutomation(ruleSearchRef.current);
    finishLocation();
  }, [location, visibleRules, finishLocation]);
  // 사용자가 누른 "다시 시도"가 진행 중인가. 2초마다 도는 배경 조회에는 묶지 않는다 — 그러면
  // 데몬이 죽어 있는 동안 진행 중 안내와 버튼 비활성화가 주기적으로 떴다 사라진다.
  const [retrying, setRetrying] = useState(false);
  const retryOrigin = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (retrying || !retryOrigin.current) return;
    const button = retryOrigin.current;
    retryOrigin.current = null;
    // 다시 시도 중 다른 곳으로 이동했다면 그 초점을 유지한다.
    if (document.activeElement === document.body) {
      focusInAutomation(button.isConnected ? button : listHeading.current);
    }
  }, [retrying]);
  const [confirmDelete, setConfirmDelete] = useState<{
    client: AutomationPageClient; id: string; spec: string;
  } | null>(null);
  // 최근 기록을 한 규칙으로 거른다(규칙이 여럿 돌 때 한 규칙이 한 일을 따라가게).
  const [historyRuleId, setHistoryRuleId] = useState<string | null>(null);
  // 최근 기록은 1,000개까지 남는다. 접혀 있으면 행을 그리지 않는다.
  const [historyOpen, setHistoryOpen] = useState(false);
  const historySummary = useRef<HTMLElement>(null);
  const historySearchRef = useRef<HTMLInputElement>(null);
  const historyStatusRef = useRef<HTMLSelectElement>(null);
  const [historyState, setHistoryState] = useState("");
  const [historyTarget, setHistoryTarget] = useState("");
  const [oldestFirst, setOldestFirst] = useState(false);
  const version = useAutomationStore(s => s.historyRevision);
  const historyTotal = useAutomationStore(s => s.historyTotal);
  const paged = !!(version && client?.automationHistoryQuery);
  const [searchHistory, setSearchHistory] = useState("");
  const [needle, setNeedle] = useState("");
  useEffect(() => {
    if (!historyOpen || !searchHistory.trim()) { setNeedle(""); return; }
    const timer = setTimeout(() => setNeedle(searchHistory.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchHistory, historyOpen]);
  const filters = useMemo(() => ({
    status: historyState || undefined, session_id: historyTarget || undefined,
    rule_id: historyRuleId || undefined, oldest_first: oldestFirst, search: needle || undefined,
  }), [historyRuleId, historyState, historyTarget, oldestFirst, needle]);
  const legacy = useAuditHistory(client, historyOpen && !paged, recent);
  const archive = useAuditPage(client, paged && historyOpen ? version : undefined, filters);
  function openHistory(ruleId: string | null, search = "") {
    setHistoryRuleId(ruleId);
    setHistoryState("");
    setHistoryTarget("");
    setNeedle(search);
    setSearchHistory(search);
    setOldestFirst(false);
    archive.reload();
    setHistoryOpen(true);
    requestAnimationFrame(() => focusInAutomation(historySummary.current));
  }
  const page = archive.page;
  const history = paged ? page?.history ?? [] : legacy.history;
  const archiveStatus = paged ? archive.status : legacy.status;
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const { form, setForm, replaceForm, currentForm, hasDraft } = useRuleForm();
  const onceTime = onceFireTime(form);
  const endTime = fromLocalInputValue(form.endAt);
  const creations = useMemo(() => creationsFor(client), [client]);
  const pendingSpecs = useStore(creations);
  const formSpec = useMemo(() => form.trigger === "once" ? null : specFromForm(form), [form]);
  const formCreationKey = useMemo(() => formSpec ? ruleCreationKey(formSpec) : null, [formSpec]);
  const existingRuleKeys = useMemo(() => rules.map(rule => isLiveRule(rule) ? ruleCreationKey(rule.spec) : null), [rules]);
  const creating = useMemo(() => pendingSpecs.length > 0 && !form.editingRuleId && formCreationKey !== null
    && pendingSpecs.includes(formCreationKey), [pendingSpecs, form.editingRuleId, formCreationKey]);
  const existingRule = useMemo(() => !creating && !form.editingRuleId && formCreationKey !== null
    ? rules.find((_rule, index) => existingRuleKeys[index] === formCreationKey) : undefined,
  [creating, form.editingRuleId, formCreationKey, existingRuleKeys, rules]);
  // 터미널의 "⟳ 자동" 배지(또는 그 pane에서 연 화면)로 왔으면 그 터미널을 보는 규칙을 보인다 —
  // 배지가 알린 보류가 어느 규칙인지 목록에서 찾지 않게. 사람이 볼 대상이 있는 규칙이 먼저다.
  const [contextSession] = useState(() => {
    const { tabs: openTabs, panes: openPanes, automationLeafId } = useWorkbenchStore.getState();
    return liveTerminals(openTabs, openPanes).find((terminal) => terminal.leafId === automationLeafId)?.sessionId ?? null;
  });
  const contextRuleId = useMemo(() => {
    const watching = rules.filter((item) => item.status !== "ended"
      && item.targets.some((target) => target.session_id === contextSession));
    const needsPerson = watching.find((item) => item.targets.some((target) => target.session_id === contextSession
      && (target.phase === "paused" || (target.phase === "held" && holdNeedsAttention(target.reason_code)))));
    return (needsPerson ?? watching[0])?.rule_id ?? null;
  }, [rules, contextSession]);
  // 고치거나 복사한 규칙과 작성 중 선택한 터미널이 끝나면 선택에서 빼고 그 수를 알린다.
  const endedTargets = useMemo(() => {
    const sourceId = form.editingRuleId ?? form.copiedFromRuleId;
    const target = rules.find((item) => item.rule_id === sourceId)?.spec.target;
    const ended = new Set(form.endedSessionIds ?? []);
    if (target?.kind === "sessions") for (const id of target.session_ids) ended.add(id);
    return [...ended].filter((id) => !live.some((terminal) => terminal.sessionId === id)).length;
  }, [rules, form.editingRuleId, form.copiedFromRuleId, form.endedSessionIds, live]);
  // 그중 이어서 열린 터미널로 대신 고른 것 — 사용자가 지우면 안내에서도 빠진다.
  const resumedPicked = (form.resumedSessionIds ?? []).filter((id) => form.sessionIds.includes(id)).length;
  const formSources = useMemo(() => handoffSources.filter(source =>
    (form.targetKind === "all" || form.sessionIds.includes(source.sessionId))
    && (form.agentMode !== "only" || form.agents.includes(source.agent))),
  [handoffSources, form.targetKind, form.sessionIds, form.agentMode, form.agents]);
  // 특정 CLI가 현재 돌지 않는 대상은 규칙을 저장해도 해당 CLI가 나타날 때까지 기다린다.
  const targetAgentMismatch = form.targetKind === "sessions" && form.agentMode === "only" && form.agents.length > 0
    ? live.filter(terminal => form.sessionIds.includes(terminal.sessionId)
      && (terminal.agent === null || !form.agents.includes(terminal.agent))).length
    : 0;
  // FULL ACCESS는 승인 대기와 화면의 승인 메뉴·암호 입력 가드를 모두 건너뛴다 — 켜기 전에 한 번 더 확인한다.
  const [fullAccessConfirm, setFullAccessConfirm] = useState(false);
  const [discardedDraft, setDiscardedDraft] = useState<AutomationFormState | null>(null);
  const update = useCallback((patch: Partial<AutomationFormState> | ((form: AutomationFormState) => Partial<AutomationFormState>)) => {
    setDiscardedDraft(null);
    const current = currentForm();
    const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
    setForm(next);
    if (problem && error === problem.message) {
      const plan = next.trigger === "once" ? oncePlan(next, live, Date.now()) : null;
      const nextError = plan ? ("error" in plan ? plan.error : null) : ruleFormError(next);
      const fieldId = /^#([\w-]+)$/.exec(problemSelectors(problem.errorKey, next)[0] ?? "")?.[1] ?? "";
      if (nextError !== problem.errorKey || fieldId !== problem.fieldId) setError(null);
    } else setError(null);
    setOnceOutcomes(null);
  }, [currentForm, error, live, problem, setForm]);
  const updateSteps = useCallback((edit: StepEdit) => update(current => ({ steps: edit(current.steps) })), [update]);
  // 이전 데몬의 늦은 조회·저장 응답이 새 데몬의 연결 목록을 덮지 않도록 분리한다.
  const aiState = useMemo(() => createStore<AiConnectionState>(() => ({ status: "idle", config: null })), [client]);
  const ai = useStore(aiState);
  const setAi = useCallback((next: AiConnectionState) => aiState.setState(next, true), [aiState]);
  const checks = useMemo(() => connectionCheckFor(client), [client]);
  const { action: aiAction, config: checked, result } = useStore(checks);
  const aiCheck = checked && ai.config?.base_url === checked.base_url
    && ai.config.model === checked.model && ai.config.has_key === checked.has_key ? result : null;
  const [aiConnectionDirty, setAiConnectionDirty] = useState(false);
  const onConnectionDirtyChange = useCallback((dirty: boolean) => {
    setAiConnectionDirty(dirty);
    // 연결 입력값은 패널에만 둔다. 생성 중 편집을 시작하면 초안을 구분해 늦은 응답이 패널을 닫지 않게 한다.
    if (dirty && creating) setForm(current => ({ ...current }));
  }, [creating, setForm]);
  const wantsAi = form.textMode === "ai" && form.trigger !== "once";
  // 저장된 AI 규칙의 연결은 초안의 전송 방식을 바꾸지 않고도 고칠 수 있다.
  const [connectionRepair, setConnectionRepair] = useState<"focus" | "open" | null>(null);
  const showConnection = wantsAi || (form.editingRuleId !== null && connectionRepair !== null);
  const content = wantsAi ? form.goal : form.text;
  const contentBytes = useMemo(() => utf8ByteLength(content), [content]);
  const contentLimit = wantsAi ? AUTOMATION_LIMITS.GOAL_MAX_BYTES
    : form.trigger === "once" ? COMMAND_MAX_BYTES : AUTOMATION_LIMITS.TEXT_MAX_BYTES;
  const goalIssue = wantsAi ? automationTextIssue(content, contentBytes, contentLimit) : null;
  const goalProblem = goalIssue ? { kind: goalIssue, bytes: contentBytes } : null;
  const goalFormError = invalidField === "automation-goal" && !goalProblem;
  const redactedGoal = wantsAi && isRedactedGoal(form.goal);
  const { processing } = locks;
  const rulesById = useMemo(() => new Map(rules.map((rule) => [rule.rule_id, rule])), [rules]);
  // 마지막으로 그린 규칙을 읽되, 목록 갱신마다 모든 기록 행의 재시도 콜백을 바꾸지 않는다.
  const displayedRules = useRef(rulesById);
  useLayoutEffect(() => { displayedRules.current = rulesById; }, [rulesById]);
  const [versionImport, setVersionImport] = useState<VersionImport>();
  const editing = form.editingRuleId !== null;
  const saving = useStore(saves, ids => form.editingRuleId !== null && ids.includes(form.editingRuleId));
  const managed = !!(form.editingRuleId && rulesById.get(form.editingRuleId)?.spec.writer?.policy);
  const editedRule = form.editingRuleId === null ? undefined : rulesById.get(form.editingRuleId);
  const editingStatus = editedRule?.status;
  const changedScopeId = editedRule && hasUnsavedScope(editedRule, form) ? editedRule.rule_id : null;
  const restartsOnSave = editingStatus === "ended";
  const connectionNotice = !showConnection ? null
    : aiAction === "save" || aiAction === "clear" ? "automation.ai.applyingChanges"
    : aiAction === "test" ? "automation.ai.checkingSaved"
    : aiConnectionDirty ? "automation.ai.unsavedChanges"
    : !wantsAi ? null
    : ai.status === "error" ? "automation.ai.loadFailed"
    : ai.status === "unsupported" ? "automation.ai.unavailable"
    : ai.status !== "ready" ? "automation.ai.loading"
    : !ai.config ? "automation.error.aiConnection"
    : aiCheck?.ok === false ? "automation.ai.checkFailed" : null;
  const retryConnection = useCallback(() => setAi({ status: "idle", config: null }), [setAi]);
  const applyConnection = useCallback((result: AutomationAiConfigResult) => setAi(readyAi(result)), [setAi]);
  const autoEditConnection = useCallback(() => setConnectionRepair(wantsAi ? null : "open"), [wantsAi]);
  const jumpToConnection = (form: HTMLFormElement | null) => {
    const panel = form?.querySelector(".automation-ai");
    const field = panel?.querySelector<HTMLElement>('[aria-invalid="true"]')
      ?? panel?.querySelector<HTMLElement>('#automation-ai-url, #automation-ai-endpoint, .automation-ai-actions button, [role=alert] button');
    focusInAutomation(field);
  };
  // 한도 전환은 AI가 쓰는 규칙만 받는다(이어받는 CLI에 목표를 넘긴다). 멈춘 규칙에는 예약이 걸리지 않는다.
  const handoffBlocked = !wantsAi ? "automation.handoff.needsAi"
    : editing && editingStatus !== "active"
      ? "automation.handoff.needsActive" : null;
  // AI 연결 상자를 처음 표시할 때 읽는다(구 데몬은 모르는 메서드라고 답한다).
  useEffect(() => {
    if (!client || !showConnection || aiAction || ai.status !== "idle") return;
    setAi({ status: "loading", config: null });
    client.automationAiGet().then(
      (result) => setAi(readyAi(result)),
      (err: unknown) =>
        setAi(
          isUnknownMethod(err)
            ? { status: "unsupported", config: null }
            : { status: "error", config: null, error: messageOf(err) },
        ),
    );
  }, [ai.status, aiAction, client, showConnection, setAi]);

  // "AI가 작성"으로 바꾸면 맨 셸에 글이 들어가지 않게 AI CLI가 돌 때만, 횟수 상한이 없으면
  // 안전한 기본값을 둔다(둘 다 폼에 보이고 고칠 수 있다).
  const chooseTextMode = useCallback(
    (mode: TextMode) => {
      setConnectionRepair(null);
      setForm((current) => ({
        ...current,
        textMode: mode,
        ...(mode === "ai" && current.textMode !== "ai"
          ? {
              agentMode: current.agentMode === "any" ? "anyAi" : current.agentMode,
              maxFires: current.maxFires.trim() === "" ? AI_DEFAULT_MAX_FIRES : current.maxFires,
              // 한도가 닳으면 남은 한도가 확인된 다른 AI CLI를 자동으로 골라 이어간다.
              handoffChoice: current.handoffChoice || "auto",
            }
          : {}),
      }));
      setError(null);
    },
    [setForm],
  );

  // 실행 결정은 규칙 전체가 계속 active인 경우에도 다른 탭에 알린다.
  const ruleChanges = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (!client || typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel("iyagi:automation:stopped");
    } catch {
      return; // 채널을 허용하지 않는 웹뷰는 기존 이벤트와 조회를 사용한다.
    }
    ruleChanges.current = channel;
    const checking = new Set<string>();
    const changedAgain = new Set<string>();
    const unsubscribe = useAutomationStore.subscribe((state, previous) => {
      if (state.rules === previous.rules || !state.loaded || state.error !== null || state.unsupported) return;
      const current = new Map(state.rules.map(rule => [rule.rule_id, rule]));
      const changed = previous.rules.filter(rule => rule.spec.writer && !checking.has(rule.rule_id)
        && decisionChanged(rule, current.get(rule.rule_id)));
      if (changed.length) channel.postMessage(changed.map(rule => rule.rule_id));
    });
    channel.onmessage = ({ data }) => {
      // 다른 탭의 메시지는 조회 신호로만 쓴다. 목표·입력·결과는 공유하지 않는다.
      if (!Array.isArray(data)) return;
      const ids = new Set(data.filter((id): id is string => typeof id === "string"));
      invalidateRuleReads(client, ids);
      for (const id of ids) {
        if (checking.has(id)) changedAgain.add(id);
      }
      const { rules, refresh } = useAutomationStore.getState();
      const checks = rules.filter(rule => rule.spec.writer &&
        ids.has(rule.rule_id) && !checking.has(rule.rule_id))
        .map(rule => ({ ruleId: rule.rule_id, sessions: [], verifying: true }));
      if (!checks.length) return;
      for (const check of checks) checking.add(check.ruleId);
      fires.setState(requests => [...requests, ...checks], true);
      // 조회 중 편집이 또 끝나면 응답은 이미 과거 설정일 수 있다.
      // 동시에 도착한 신호는 한 번 더 읽고 나서 실행 잠금을 해제한다.
      const verify = async () => {
        do {
          for (const check of checks) changedAgain.delete(check.ruleId);
          await refresh(client);
        } while (ruleChanges.current === channel && checks.some(check => changedAgain.has(check.ruleId)));
      };
      void verify().finally(() => {
        for (const check of checks) checking.delete(check.ruleId);
        fires.setState(requests => requests.filter(item => !checks.some(check => check === item)), true);
      });
    };
    return () => {
      unsubscribe();
      ruleChanges.current = null;
      channel.close();
    };
  }, [client, fires]);

  // 화면을 열면 제목에 초점을 둔다 — 어느 화면인지 읽히고, 숨은 터미널에 입력이 가지 않는다.
  useEffect(() => headingRef.current?.focus(), []);

  // 한 열로 바뀌면 검토 칸이 폼 아래로 밀려도 focus 이벤트가 다시 오지 않는다.
  // 입력 중인 선택 영역은 건드리지 않고 현재 스크롤 영역에서 가려진 칸만 보인다.
  useEffect(() => {
    const revealReviewFocus = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && sideRef.current?.contains(active) &&
          active.closest(".automation-fields") && active.matches(":focus-visible")) {
        scrollInAutomation(active, "if-needed");
      }
    };
    window.addEventListener("resize", revealReviewFocus);
    return () => window.removeEventListener("resize", revealReviewFocus);
  }, []);

  useEffect(() => {
    if (!client) return;
    const load = () => {
      pollAutomation(client);
      const schedules = useScheduleStore.getState();
      if (!schedules.pageLoading) void schedules.refresh(client);
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const visibilityChanged = () => {
      if (document.hidden) {
        if (timer !== null) clearInterval(timer);
        timer = null;
      } else if (timer === null) {
        load();
        timer = setInterval(load, POLL_MS);
      }
    };
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      if (timer !== null) clearInterval(timer);
    };
  }, [client]);

  // 고른 터미널이 닫히면 선택에서 뺀다(데몬은 끝난 터미널을 대상으로 받지 않는다).
  useEffect(() => {
    if (busy && form.trigger === "once") return;
    setForm((current) => {
      const ended = current.sessionIds.filter((id) => !liveSessionIds.has(id));
      if (!ended.length) return current;
      return {
        ...current,
        sessionIds: current.sessionIds.filter((id) => liveSessionIds.has(id)),
        endedSessionIds: [...new Set([...(current.endedSessionIds ?? []), ...ended])],
      };
    }, false);
  }, [busy, form.trigger, liveSessionIds, setForm]);

  // 진행 횟수만 바뀌면 확인을 유지하되 설정이 바뀌거나 필터 결과에서 빠지면 만료한다.
  useLayoutEffect(() => {
    if (!confirmDelete) return;
    const visible = visibleRules.find(rule => rule.rule_id === confirmDelete.id);
    if (confirmDelete.client !== client || !visible || JSON.stringify(visible.spec) !== confirmDelete.spec) {
      setConfirmDelete(null);
    }
  }, [client, confirmDelete, visibleRules]);

  useEffect(() => {
    if (confirmDelete === null) return;
    const timer = setTimeout(() => setConfirmDelete(null), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmDelete]);

  const resetForm = useCallback(() => {
    replaceForm(newRuleForm());
    setTerminalQuery("");
    setAdvancedOpen(false);
    setError(null);
    setOnceOutcomes(null);
    setConnectionRepair(null);
    setCreationFailure(null);
    setFullAccessConfirm(false);
    setDiscardedDraft(null);
  }, [replaceForm]);

  const discardForm = () => {
    const discarded = currentForm();
    resetForm();
    setDiscardedDraft(discarded);
    formHeadingRef.current?.focus({ preventScroll: true });
  };

  const importVersion = useCallback((spec: AutomationSpec) => {
    setVersionImport({ id: form.editingRuleId, spec, onSaved: () => {
      // A delayed save must never erase a different rule being composed.
      if (currentForm() === form) resetForm();
      setVersionImport(undefined);
    } });
  }, [currentForm, form, resetForm]);

  const submit = useCallback(async (formElement: HTMLFormElement) => {
    if (pendingRequests.current.size > 0 || !client) return;
    const showRequestError = (message: string) => {
      if (currentForm() === form && formElement.isConnected) setError(message);
      else flashToast(message);
    };
    const showProblem = (errorKey: string) => {
      const message = t(errorKey);
      setError(message);
      setProblem({ fieldId: /^#([\w-]+)$/.exec(problemSelectors(errorKey, form)[0] ?? "")?.[1] ?? "", message, errorKey });
      focusProblemField(formElement, errorKey, form);
    };
    if (form.trigger === "once") {
      const plan = oncePlan(form, live, Date.now());
      if ("error" in plan) {
        showProblem(plan.error);
        return;
      }
      startRequest(FORM_KEY);
      setError(null);
      try {
        const results = await Promise.allSettled(
          plan.sessionIds.map((sessionId) =>
            client.scheduleCreate({ session_id: sessionId, command: plan.command, fire_at_ms: plan.fireAtMs }),
          ),
        );
        const outcomes = new Map(onceOutcomes);
        results.forEach((result, index) => {
          const id = plan.sessionIds[index];
          outcomes.set(id, onceOutcome(labelFor(id), result));
        });
        const issue = [...outcomes.values()].find(item => item.status !== "scheduled");
        const stillCurrent = currentForm() === form;
        if (stillCurrent) {
          setTerminalQuery("");
          setOnceOutcomes(issue ? outcomes : null);
          if (issue) {
            const { tabs, panes } = useWorkbenchStore.getState();
            const liveIds = new Set(liveTerminals(tabs, panes).map((terminal) => terminal.sessionId));
            const sessionIds = plan.sessionIds.filter((id) => outcomes.get(id)?.status === "failed" && liveIds.has(id));
            setForm({ ...form, targetKind: "sessions", sessionIds });
          } else {
            replaceForm({ ...form, text: "" });
          }
        }
        const ok = results.filter((result) => result.status === "fulfilled").length;
        const created = results.find(result => result.status === "fulfilled");
        if (!issue && stillCurrent && created?.status === "fulfilled") {
          setCreatedSchedule(created.value.schedule_id);
        }
        if (issue && (!stillCurrent || !formElement.isConnected)) {
          flashToast(t(`automation.once.${issue.status}`, { terminal: issue.label, message: issue.message }));
        } else if (ok > 0) flashToast(t("automation.form.scheduled", { n: ok }));
        await useScheduleStore.getState().refresh(client);
      } finally {
        finishRequest(FORM_KEY);
      }
      return;
    }
    if (form.textMode === "ai") {
      // setRangeText 등으로 input 이벤트 없이 바뀐 목표는 재시도 전에도 다시 검토한다.
      const goal = formElement.querySelector<HTMLTextAreaElement>("#automation-goal");
      if (goal && goal.value !== form.goal.replace(/\r\n?/g, "\n")) {
        update({ goal: goal.value });
        setError(t("automation.form.goalChanged"));
        goal.focus();
        return;
      }
    }
    const errorKey = ruleFormError(form);
    if (errorKey) {
      if (errorKey === "automation.error.goal") {
        const field = formElement.querySelector<HTMLTextAreaElement>("#automation-goal");
        field?.focus();
        if (goalProblem && field) {
          if (goalProblem.kind === "hasNul") {
            const index = field.value.indexOf("\0");
            field.setSelectionRange(index, index + 1);
          }
          setError(null);
          return;
        }
      }
      if (errorKey === "automation.error.text" && form.textMode === "steps") {
        const field = formElement.querySelector<HTMLTextAreaElement>('.automation-steps textarea[aria-invalid="true"]');
        if (field) {
          setError(null);
          field.focus();
          return;
        }
      }
      if (["agents", "name", "priority", "selfStop", "maxFires", "stallLimit", "endAt", "endPast"].some(
        (key) => errorKey === `automation.error.${key}`,
      ) || (errorKey === "automation.error.phrase" && !triggerPhraseFails(form))) setAdvancedOpen(true);
      showProblem(errorKey);
      return;
    }
    if (connectionNotice !== null) return;
    if (form.textMode === "ai") {
      if (ai.status !== "ready") return;
      if (form.continuous && !ai.supportsContinuous) {
        setError(t("automation.form.continuous.unsupported"));
        return;
      }
    }
    const spec = specFromForm(form);
    if (managed) {
      if (spec.writer) importVersion(spec);
      else setError(t("automation.ver.managed"));
      return;
    }
    const useExistingCreation = (existing: AutomationRule) => {
      if (currentForm() !== form) return;
      setSavedRule(existing.rule_id);
      setRuleQuery("");
      setRuleStatusFilter("all");
      focusSaved.current = true;
      resetForm();
      flashToast(t(existing.status === "paused" ? "automation.form.existingPaused" : "automation.form.existingActive"));
    };
    const creationKey = form.editingRuleId ? null : ruleCreationKey(spec);
    // AI 규칙 생성과 편집 모두 새 연결에서 같은 초안으로 재시도할 수 있어 폼 객체만으로는 응답을 구분할 수 없다.
    const acceptResult = spec.writer ? automationConnectionGuard(client) : () => true;
    if (creationKey) {
      // 버튼이 갱신되기 전의 제출과 키보드·requestSubmit 경로도 막는다.
      if (creations.getState().includes(creationKey)) return;
      creations.setState(keys => [...keys, creationKey], true);
    }
    const editId = form.editingRuleId;
    if (editId !== null) {
      if (saves.getState().includes(editId)) return;
      saves.setState(ids => [...ids, editId], true);
    }
    startRequest(FORM_KEY);
    setError(null);
    try {
      // 고칠 때는 이 규칙의 예약이 아직 없는 터미널만 새로 예약한다(planHandoffs가 거른다).
      const choice = spec.writer && handoffBlocked === null ? form.handoffChoice : "";
      const planned = choice && handoffController
        ? choice === "auto"
          ? await planAutomaticHandoffs(handoffController, formSources, labelFor, form.editingRuleId ?? undefined)
          : { switches: await planHandoffs(handoffController, formSources, choice, labelFor, form.editingRuleId ?? undefined), unavailable: [] }
        : null;
      const plan = planned?.switches;
      if (creationKey) {
        // 생성 응답을 잃고 창을 다시 열면 메모리의 진행 표시도 사라진다.
        // 저장된 규칙을 확인할 때까지 생성·재개·전환 예약을 보내지 않는다.
        const latest = await rulesBeforeCreate(client);
        if (!acceptResult()) return;
        if (!latest) {
          showRequestError(t("automation.form.checkRulesFailed"));
          return;
        }
        const existing = matchingRule(latest, spec);
        if (existing) {
          if (creationFailure?.form === form && creationFailure.client === client) useExistingCreation(existing);
          return;
        }
      }
      const saved = await (form.editingRuleId
        ? saveRuleEdit(client, form.editingRuleId, form.editBase, spec, key => showRequestError(t(key)))
        : client.automationCreate({ spec }).then(created => {
          // 일부 필드만 돌아온 응답으로 초안을 지우거나 전환을 예약하지 않는다.
          if (spec.writer && (typeof created?.rule_id !== "string" || !created.rule_id.trim()
            || (created.status !== "active" && created.status !== "paused")
            || created.spec?.target?.kind !== spec.target.kind || !created.spec.trigger
            || (created.spec.target.kind === "sessions" && !Array.isArray(created.spec.target.session_ids))
            || (created.spec.agents != null && !Array.isArray(created.spec.agents))
            || ruleCreationKey(created.spec) !== creationKey)) {
            throw new Error(t("automation.provider.invalid_response"));
          }
          return created;
        })).catch(async (err: unknown) => {
        if (!acceptResult()) return null;
        const message = spec.protected && isUnknownMethod(err)
          ? t("automation.error.protectionUnsupported") : ruleRequestErrorText(err, t);
        showRequestError(message);
        if (requestOutcomeUnknown(err)) {
          await useAutomationStore.getState().refresh(client);
          if (!acceptResult()) return null;
          const existing = matchingRule(useAutomationStore.getState().rules, spec);
          if (existing) {
            if (creationFailure?.form === form && creationFailure.client === client) useExistingCreation(existing);
            return null;
          }
        }
        if (creationKey && currentForm() === form && formElement.isConnected) {
          setCreationFailure({ client, form, formElement, spec, message });
        }
        return null;
      });
      if (saved === null || !acceptResult()) return;
      // 편집 탭의 후속 조회가 늦거나 실패해도 실행 탭에 저장 확인을 바로 전달한다.
      if (editId && saved.rule_id === editId && form.editBase?.writer && editChanged(form.editBase, saved.spec)) {
        ruleChanges.current?.postMessage([editId]);
      }
      // 저장 중 계속 편집한 같은 초안만 방금 저장한 설정을 새 기준으로 삼는다.
      if (editId && form.editBase && currentForm() !== form) {
        setForm(current => current.editingRuleId === editId && current.editBase === form.editBase
          ? { ...current, editBase: saved.spec } : current);
      }
      let handoffNotice: string | undefined;
      if (plan?.length && handoffController) {
        try {
          handoffNotice = await armHandoffs(handoffController, plan, saved.rule_id, labelFor);
          if (!acceptResult()) return;
        } catch (err) {
          if (!acceptResult()) return;
          // The rule exists. Retry reservations from its card without recreating it.
          const message = messageOf(err);
          setActionError(ruleErrorKey(saved.rule_id), message);
          handoffNotice = message;
        }
      } else if (planned?.unavailable.length) {
        handoffNotice = t("automation.handoff.noQuotaYet", { n: planned.unavailable.length });
      }
      // 늦은 응답은 새 초안의 저장 확인이 아니다. 목표나 터미널 이름을 노출하지 않고 실제 저장 범위를 알린다.
      if (!form.editingRuleId && spec.writer && currentForm() !== form) {
        const target = saved.spec.target;
        const notice = target.kind === "all" ? t("automation.form.createdEarlierAll")
          : t("automation.form.createdEarlierSelected", { n: target.session_ids.length });
        flashToast(handoffNotice ? `${notice} ${handoffNotice}` : notice);
      } else if (handoffNotice) {
        flashToast(handoffNotice);
      } else {
        flashToast(t(!form.editingRuleId ? "automation.form.created"
          : saved.status === "paused" ? "automation.form.savedPaused"
          : restartsOnSave && saved.status === "active" ? "automation.form.savedActive" : "automation.form.saved"));
      }
      if (currentForm() === form) {
        if (document.activeElement === document.body || formElement.contains(document.activeElement)
          || document.activeElement?.closest(".automation-creation-failure")) {
          formElement.scrollTop = 0;
          setSavedRule(saved.rule_id);
          setRuleQuery("");
          setRuleStatusFilter("all");
          focusSaved.current = true;
        }
        resetForm();
      }
      await useAutomationStore.getState().refresh(client);
    } catch (err) {
      showRequestError(t("automation.error.request", { message: messageOf(err) }));
    } finally {
      if (creationKey) creations.setState(keys => keys.filter(key => key !== creationKey), true);
      if (editId !== null) saves.setState(ids => ids.filter(id => id !== editId), true);
      finishRequest(FORM_KEY);
    }
  }, [ai, client, connectionNotice, creationFailure, saves, managed, importVersion, creations, currentForm, finishRequest, form, goalProblem, handoffBlocked, handoffController, formSources, labelFor, live, onceOutcomes, replaceForm, resetForm, restartsOnSave, setActionError, setForm, startRequest, t, update]);

  const run = useCallback(
    async (
      key: string,
      work: (c: AutomationPageClient) => Promise<void | string>,
      errorText?: (err: unknown, t: TFunc) => string,
      refresh: ((c: AutomationPageClient) => Promise<void> | void) | null = refreshReviewIfCurrent,
      pendingKey = key,
    ) => {
      // 요청이 진행 중인 동안의 두 번째 누름은 무시한다(만들기·저장과 같다). "지금 보내기"가
      // 두 번 가면 입력이 두 번 들어갈 수 있고, 멈춤 뒤의 재요청은 거절로 에러로 보인다.
      // 같은 규칙의 두 번째 누름만 무시한다. 다른 규칙의 응답이 늦어져도
      // 나머지 규칙은 멈추거나 재개할 수 있어야 한다.
      if (!client || pendingRequests.current.has(FORM_KEY) || pendingRequests.current.has(PAUSE_ALL_KEY)) return;
      if (key === PAUSE_ALL_KEY && [...pendingRequests.current].some(item => !fireAbort(fires.getState(), item))) return;
      if (pendingRequests.current.has(stopKey(key)) || !startRequest(pendingKey)) return;
      // 같은 대상의 앞선 실패는 다시 시도하는 순간 치운다 — 같은 문구로 또 실패해도 글자가
      // 그대로여서 보조 기술이 다시 읽지 않는 일이 없게.
      setActionError(key);
      try {
        let errorMessage: string | void;
        let revisionConflict = false;
        try {
          errorMessage = await work(client);
        } catch (err) {
          revisionConflict = err instanceof RpcClientError && err.code === "REVISION_CONFLICT"
            && err.details?.reason_code === "automation_rule_changed";
          errorMessage = errorText ? errorText(err, t) : t("automation.error.request", { message: messageOf(err) });
        }
        // 중단이 먼저 처리돼 거절된 실행은 사용자가 요청한 결과다. 중단 자체의 실패는 알린다.
        const stopped = pendingKey === key && fireAbort(fires.getState(), key)?.signal.aborted;
        if (errorMessage && !stopped) {
          setActionError(key, errorMessage, revisionConflict);
          flashToast(errorMessage);
        }
        await refresh?.(client);
      } finally {
        finishRequest(pendingKey);
      }
    },
    [client, finishRequest, fires, setActionError, startRequest, t],
  );

  // 여러 규칙이 여러 터미널에 입력하고 있을 때 한 번에 세운다 — 카드마다 누르는 사이에도 AI가 보낸다.
  const changeAll = (pause: boolean) =>
    run(PAUSE_ALL_KEY, async (c) => {
      if (pause) for (const { abort } of fires.getState()) abort?.abort();
      const { ids, failed } = pause ? await pauseAllActiveRules(c) : await resumeAllPausedRules(c);
      if (failed.length > 0) {
        flashToast(t(pause ? "automation.list.pauseAllFailed" : "automation.list.resumeAllFailed", { n: failed.length, reason: ruleRequestErrorText(failed[0].reason, t) }));
        return;
      }
      flashToast(t(pause ? "automation.list.pausedAll" : "automation.list.resumedAll", { n: ids.length }));
    });

  const dispatchRuleAction = useCallback((
    ruleId: string, action: AutomationAction, revision?: string, sessions?: string[], fireGeneration?: string,
  ) => {
    const key = ruleErrorKey(ruleId);
    const abort = action === "pause" ? fireAbort(fires.getState(), key) : undefined;
    return run(key, async (c) => {
      abort?.abort();
      if (action === "pause") {
        const { failed } = await pauseRules(c, [ruleId]);
        if (failed.length) flashToast(ruleRequestErrorText(failed[0].reason, t));
        return;
      }
      if (action === "resume") return changeRuleStatus(c, ruleId, action);
      if (action === "fire_now") forgetFailureNotices(ruleId);
      const conflictRetry = action === "fire_now" && displayedRules.current.get(ruleId)?.spec.protected !== true;
      const send = async (expectedRevision?: string, expectedSessions?: string[], expectedGeneration?: string,
        retried = false): Promise<void | string> => {
        const requestId = expectedRevision != null ? crypto.randomUUID() : null;
        if (requestId && !beginFire(ruleId, requestId)) return;
        try {
          const updated = await c.automationUpdate({
            rule_id: ruleId, action,
            ...(requestId ? { expected_rule_revision: expectedRevision, request_id: requestId, expected_session_ids: expectedSessions } : {}),
            ...(requestId && expectedGeneration != null ? { expected_fire_generation: expectedGeneration } : {}),
          });
          if (requestId && (updated.rule_id !== ruleId || fireOutcome(updated.targets, requestId) === "unconfirmed")) {
            recoverFire(ruleId, requestId);
            // 카드의 안내는 같은 요청의 최신 결과를 따른다. 고정 오류로 남기면 완료 후에도 경고가 보인다.
            if (!fireAbort(fires.getState(), key)?.signal.aborted) flashToast(t("automation.recovery.unconfirmed"));
            return;
          }
          if (requestId) acknowledgeFire(ruleId, requestId);
          if (action === "fire_now" && !fireAbort(fires.getState(), key)?.signal.aborted) {
            flashToast(t(specFullAccess(updated.spec) ? "automation.toast.fireNow" : updated.spec.writer?.policy
              ? "automation.safe.request" : updated.spec.protected && updated.spec.writer ? "automation.toast.composeNow" : "automation.toast.fireNow"));
          }
        } catch (err) {
          // 응답 유실은 거절이 아니다. run의 읽기 전용 목록 갱신에서 같은 ID를 확인한다.
          if (requestId && requestOutcomeUnknown(err)) {
            if (c.automationFireAccepted?.(ruleId, requestId) === false) {
              acknowledgeFire(ruleId, requestId);
              return t("automation.error.request", { message: auditText(messageOf(err)) });
            }
            recoverFire(ruleId, requestId);
            return;
          }
          if (requestId) acknowledgeFire(ruleId, requestId);
          const reason = err instanceof RpcClientError ? err.details?.reason_code : undefined;
          const conflict = ["automation_rule_changed", "automation_targets_changed",
            "automation_request_superseded", "automation_session_busy"].includes(reason ?? "");
          if (requestId && conflictRetry && conflict && !retried && !fireAbort(fires.getState(), key)?.signal.aborted) {
            await useAutomationStore.getState().refresh(c);
            const latestState = useAutomationStore.getState();
            const latest: AutomationRuleSnapshot | undefined = latestState.rules.find(item => item.rule_id === ruleId);
            const latestSessions = latest ? executionSessions(latest) : [];
            if (latestState.error === null && latest?.status === "active" && latest.spec.protected !== true &&
                latest.rule_revision != null && latestSessions.length) {
              return send(latest.rule_revision, latestSessions, latest.fire_generation, true);
            }
          }
          throw err;
        }
      };
      return send(revision, sessions, fireGeneration);
    }, ruleRequestErrorText, undefined, abort ? stopKey(key) : key);
  }, [fires, run, t]);

  const runExecution = useCallback(async (ruleId: string,
    execute: (sessions: string[], latest?: AutomationRuleSnapshot) => Promise<void>, sessionId?: string, editRevision?: string,
    followLatest = false) => {
    // 다음 렌더 전에 다른 카드나 기록에서 실행할 수도 있어 클릭 시점에 다시 확인한다.
    const { rules, error } = useAutomationStore.getState();
    const rule = displayedRules.current.get(ruleId);
    if (!client || error !== null || !rule || !activeRule(rules, ruleId)) return;
    const current = executionLocks(rules, fires.getState());
    const sessions = executionSessions(rule, sessionId, editRevision);
    if (current.ruleIds.has(ruleId) || !sessions.length || sessions.some(id => current.sessions.has(id))) return;
    expandRule(ruleId, true);
    const abort = new AbortController();
    const request = { ruleId, sessions: draftsOnly(rule) ? [] : sessions, abort };
    fires.setState(requests => [...requests, request], true);
    try {
      const webLocks = rule.spec.writer ? navigator.locks : undefined;
      if (!webLocks) {
        await execute(sessions);
        return;
      }
      // 규칙 잠금은 같은 규칙의 재시도까지 묶고, 실제 전송 대상만 탭 간에 공유한다.
      // 대상 순서가 달라도 같은 순서로 잠근다. 하나라도 바쁘면 대기하지 않고 모두 풀린다.
      const keys = [
        `iyagi:automation:${ruleId}`,
        ...[...new Set(request.sessions)].sort().map(id => `iyagi:automation-session:${id}`),
        editLockName(ruleId),
      ];
      const acquire = async (index: number): Promise<void> => {
        await webLocks.request(keys[index], { ifAvailable: true }, async lock => {
          if (!lock) {
            if (index === keys.length - 1) {
              flashToast(t("automation.toast.checkRule"));
              await useAutomationStore.getState().refresh(client);
              return;
            }
            flashToast(t(index === 0 ? "automation.toast.otherTab" : "automation.toast.otherRuleTab"));
            return;
          }
          // 잠금 콜백은 비동기다. 그 사이 멈추거나 지워진 규칙으로 보내지 않는다. 설정이 바뀌었는지는
          // 아래 조회에서 화면에 본 내용과 비교한다.
          const latest = useAutomationStore.getState();
          if (latest.error !== null || !activeRule(latest.rules, ruleId) ||
            fires.getState().some(item => item !== request && item.ruleId === ruleId)) {
            flashToast(t("automation.toast.checkRule"));
            return;
          }
          if (index + 1 < keys.length) return acquire(index + 1);

          // 저장 응답·탭 알림보다 먼저 누를 수 있다. 저장과 같은 잠금 안에서
          // 화면에 보였던 설정과 전송 범위를 다시 확인하고 제출까지 잠금을 유지한다.
          await latest.refresh(client);
          // 확인하는 동안 중단했으면 보내지 않는다.
          if (abort.signal.aborted) return;
          const verified = useAutomationStore.getState();
          const saved = verified.rules.find(item => item.rule_id === ruleId);
          const otherLocks = executionLocks(verified.rules, fires.getState().filter(item => item !== request));
          const follow = followLatest && rule.spec.protected !== true && saved?.spec.protected !== true;
          const nextSessions = saved && follow ? executionSessions(saved, sessionId, editRevision) : sessions;
          if (verified.error !== null || saved?.status !== "active" || !nextSessions.length ||
            (!follow && (editChanged(rule.spec, saved.spec) ||
              !sameSelection(sessions, executionSessions(saved, sessionId, editRevision)))) ||
            otherLocks.ruleIds.has(ruleId) || nextSessions.some(id => otherLocks.sessions.has(id))) {
            flashToast(t("automation.toast.checkRule"));
            return;
          }
          await execute(nextSessions, follow ? saved : undefined);
        });
      };
      await acquire(0);
    } catch (err) {
      // 잠금 오류나 응답 유실 뒤에는 같은 요청을 잠금 없이 다시 보내지 않는다.
      flashToast(ruleRequestErrorText(err, t));
    } finally {
      fires.setState(requests => requests.filter(item => item !== request), true);
    }
  }, [client, expandRule, fires, t]);

  const runRuleAction = useCallback(async (ruleId: string, action: AutomationAction) => {
    const shown: AutomationRuleSnapshot | undefined = displayedRules.current.get(ruleId);
    if (action !== "fire_now") {
      const current: AutomationRuleSnapshot | undefined = useAutomationStore.getState().rules.find(rule => rule.rule_id === ruleId);
      if (fires.getState().some(item => item.verifying && item.ruleId === ruleId) ||
          shown?.execution_revision !== current?.execution_revision) return;
      return dispatchRuleAction(ruleId, action);
    }
    const { draft, rules } = useAutomationStore.getState();
    if (draft?.editingRuleId === ruleId) {
      const saved = rules.find(rule => rule.rule_id === ruleId);
      if (!saved || hasUnsavedScope(saved, draft)) return;
    }
    // 잠금·조회 도중 새 설정이 도착해도 보호 모드에서는 사용자가 본 버전을 고정하고, 비보호 모드에서는 최신 활성 버전으로 이어 간다.
    const revision = shown?.rule_revision;
    const fireGeneration = shown?.fire_generation;
    return runExecution(ruleId, (sessions, latest) => dispatchRuleAction(ruleId, action,
      latest?.rule_revision ?? revision, sessions, latest?.fire_generation ?? fireGeneration), undefined, undefined, true);
  }, [dispatchRuleAction, fires, runExecution]);

  const quickHandoff = useCallback((rule: AutomationRule) => {
    if (!handoffController) return;
    void run(ruleErrorKey(rule.rule_id), async () => {
      const sources = handoffSources.filter(source => rule.targets.some(target =>
        target.session_id === source.sessionId && target.phase !== "done")
        && (rule.spec.target.kind === "all" || !rule.spec.agents?.length || rule.spec.agents.includes(source.agent)));
      const plan = await planHandoffs(handoffController, sources, "auto", labelFor, rule.rule_id);
      if (!plan.length) throw new Error(t("automation.handoff.alreadyReserved"));
      flashToast(await armHandoffs(handoffController, plan, rule.rule_id, labelFor));
    });
  }, [handoffController, handoffSources, labelFor, run, t]);

  const reviewInput = useCallback<ReviewInput>((ruleId, sessionId, reviewId, action, submit, feedback, riskConfirmed) => {
    return run(ruleErrorKey(ruleId), async (c) => {
      const shown = displayedRules.current.get(ruleId);
      if (action === "approve" && (!shown || hasUnsavedScope(shown, useAutomationStore.getState().draft))) {
        return t("automation.list.unsavedScope");
      }
      const result = await submitReview(c, { rule_id: ruleId, action, session_id: sessionId, review_id: reviewId,
        ...(action === "reject" && feedback ? { feedback } : {}),
        ...(action === "approve" && riskConfirmed ? { risk_confirmed: true } : {}),
      }, shown);
      if (result === "superseded" || result === "busy") return;
      if (result === "conflict") {
        if (reviewRequestFor(useAutomationStore.getState(), ruleId, sessionId, reviewId)?.phase === "conflict") return;
        return t("automation.review.planChanged");
      }
      if (result === "changed") return t("automation.error.rejected.automation_review_changed");
      if (result === "unconfirmed") return t("automation.review.unconfirmed");
      flashToast(t(feedback ? "automation.feedback.recorded" : action === "reject" ? "automation.review.rejectedToast"
        : submit ? "automation.review.approvedToast" : "automation.review.insertToast"));
    }, ruleRequestErrorText, null);
  }, [run, t]);

  const resolveInterruption = useCallback<InterruptionDecision>((ruleId, sessionId, revision, token, resume) => {
    void run(ruleErrorKey(ruleId), async c => {
      await resolveInterruptedTurn(c, {
        rule_id: ruleId, session_id: sessionId, expected_rule_revision: revision, review_id: token,
        action: resume ? "resume_interrupted" : "cancel_interrupted",
      });
    }, ruleRequestErrorText);
  }, [run]);

  const undoPartial = useCallback((ruleId: string, sessionId: string, reviewId: string) => {
    void run(ruleErrorKey(ruleId), async (c) => {
      const result = await submitReview(c, { rule_id: ruleId, action: "undo", session_id: sessionId, review_id: reviewId });
      if (result === "superseded" || result === "busy") return;
      if (result === "changed") return t("automation.error.rejected.automation_undo_changed");
      if (result === "unconfirmed") return t("automation.review.unconfirmed");
      flashToast(t("automation.recovery.undoneToast"));
    }, ruleRequestErrorText, null);
  }, [run, t]);

  const pauseForReview = useCallback((ruleId: string, revision: string) => {
    const shown: AutomationRuleSnapshot | undefined = displayedRules.current.get(ruleId);
    void run(ruleErrorKey(ruleId), async c => {
      await c.automationUpdate({ rule_id: ruleId, action: "pause_for_review", expected_rule_revision: revision,
        ...(shown?.execution_revision != null ? { expected_execution_revision: shown.execution_revision } : {}),
      });
    }, ruleRequestErrorText);
  }, [run]);

  const resolveEdit = useCallback((ruleId: string, sessionId: string, revision: string, apply: boolean) => {
    const decide = () => run(ruleErrorKey(ruleId), async c => {
      await c.automationUpdate({
        rule_id: ruleId, session_id: sessionId, expected_rule_revision: revision,
        action: apply ? "recompose_edited" : "cancel_edited",
      });
    }, ruleRequestErrorText);
    return apply ? runExecution(ruleId, decide, sessionId, revision) : decide();
  }, [run, runExecution]);

  const regenerateDraft = useCallback((ruleId: string, sessionId: string, reviewId?: string) => {
    const key = ruleErrorKey(ruleId);
    if (reviewId) {
      if (!client || [FORM_KEY, PAUSE_ALL_KEY, key, stopKey(key)].some(item => pendingRequests.current.has(item))) return;
      setActionError(key);
      void regenerateReview(client, ruleId, sessionId, reviewId);
      return;
    }
    void run(key, async (c) => {
      await c.automationUpdate({ rule_id: ruleId, action: "regenerate", session_id: sessionId });
      flashToast(t("automation.draft.regenerateRequested"));
    }, ruleRequestErrorText);
  }, [client, run, setActionError, t]);

  // 한 글 규칙: 아직 받지 못한 터미널만 보낸다. 데몬이 대상마다 확인하므로 받은 터미널에 같은 글이 다시 가지 않는다.
  const fireUnreceived = useCallback((rule: AutomationRule): Promise<"sent" | "unsupported" | "skipped"> => {
    let outcome: "sent" | "unsupported" | "skipped" = "skipped";
    const key = ruleErrorKey(rule.rule_id);
    const send = async () => {
      await runExecution(rule.rule_id, async (sessions, latest) => run(key, async (c) => {
        // 잠금 안에서 다시 읽은 목록이 있으면 그것으로, 없으면(텍스트 규칙은 잠금 없이 바로 보낸다) 화면의 목록으로
        // 아직 한 번도 받지 못한 대상만 고른다.
        const shown = latest ?? useAutomationStore.getState().rules.find((item) => item.rule_id === rule.rule_id);
        const pending = (shown?.targets ?? [])
          .filter((target) => target.fires === 0 && sessions.includes(target.session_id))
          .map((target) => target.session_id);
        if (!pending.length) return;
        const result = await fireUnreceivedTargets(c, rule.rule_id, pending);
        if (result === "superseded") return;
        outcome = result;
        if (result === "sent") {
          if (!fireAbort(fires.getState(), key)?.signal.aborted) flashToast(t("automation.toast.fireUnreceived"));
          // 접수된 대상은 다음 엔진 틱에 가져가진다. 목록에 반영될 때까지 단추를 잠가 두 번 누르는 일을 막는다.
          await new Promise<void>((resolve) => setTimeout(resolve, FIRE_SETTLE_MS));
        }
      }, ruleRequestErrorText), undefined, undefined, true);
    };
    return send().then(() => outcome);
  }, [fires, run, runExecution, t]);

  const retryAiTarget = useCallback((ruleId: string, sessionId: string) => runExecution(ruleId, () => {
    let reconcile = true;
    return run(ruleErrorKey(ruleId), async (c) => {
      forgetFailureNotices(ruleId, sessionId);
      const result = await retryTarget(c, ruleId, sessionId);
      if (result === "superseded") return;
      if (result === "changed") {
        reconcile = false;
        return t("automation.error.rejected.automation_target_not_retryable");
      }
      if (result === "unconfirmed") return t("automation.target.retryUnconfirmed");
      reconcile = false;
      if (!fireAbort(fires.getState(), ruleErrorKey(ruleId))?.signal.aborted) flashToast(t("automation.target.retryRequested"));
    }, ruleRequestErrorText, c => {
      // 접수 직후 조회하면 다음 틱 전에 같은 실패가 다시 보인다. 응답 유실·검증 불가일 때만
      // 현재 연결에서 확인한다. 이미 새 대상 상태가 도착한 응답은 다시 읽지 않는다.
      if (reconcile) pollAutomationIfCurrent(c);
    });
  }, sessionId), [fires, run, runExecution, t]);

  const onDelete = useCallback(
    (rule: AutomationRule) => {
      if (!client) return;
      if (confirmDelete?.id !== rule.rule_id) {
        setConfirmDelete({ client, id: rule.rule_id, spec: JSON.stringify(rule.spec) });
        return;
      }
      setConfirmDelete(null);
      // 목록 응답과 React의 다음 렌더 사이에 두 번째 클릭이 들어올 수도 있다.
      const latest = useAutomationStore.getState().rules.find(item => item.rule_id === rule.rule_id);
      if (confirmDelete.client !== client || JSON.stringify(latest?.spec) !== confirmDelete.spec) return;
      const draftAtConfirmation = currentForm();
      let acknowledged = false;
      void run(ruleErrorKey(rule.rule_id), async (c) => {
        await c.automationDelete({ rule_id: rule.rule_id });
        acknowledged = true;
      }, ruleRequestErrorText, async (c) => {
        const sameClient = await useAutomationStore.getState().refreshAfterDelete(c, acknowledged ? rule.rule_id : undefined);
        if (!sameClient) return;
        const draft = currentForm();
        if (draft.editingRuleId !== rule.rule_id) return;
        if (!acknowledged) {
          const { rules, error, unsupported } = useAutomationStore.getState();
          if (error !== null || unsupported || rules.some(item => item.rule_id === rule.rule_id)) return;
        }
        if (acknowledged && draft === draftAtConfirmation) {
          resetForm();
        } else {
          setForm({ ...draft, editingRuleId: null });
          flashToast(t("automation.form.deletedDraft"));
        }
      });
    },
    [client, confirmDelete, currentForm, resetForm, run, setForm, t],
  );

  // 다음 프레임으로 미루면 이미 목표 칸으로 이동한 사용자의 첫 입력을 가로챌 수 있다.
  const focusLoadedForm = useRef(false);
  useLayoutEffect(() => {
    if (!focusLoadedForm.current) return;
    focusLoadedForm.current = false;
    focusRuleEditor(formHeadingRef.current);
  }, [form]);

  const loadRuleForm = useCallback(
    (rule: AutomationRule, mode: "edit" | "copy", fixConnection = false) => {
      if (mode === "copy" || currentForm().editingRuleId !== rule.rule_id) {
        // 데몬 재시작은 고른 터미널을 겨누던 규칙을 끝낸다 — 이어서 연 터미널이 있으면 그 자리를 대신 고른다.
        const substitutes = rule.ended_reason === "daemon-restart" && rule.spec.target.kind === "sessions"
          ? resumedSessions(rule.spec.target.session_ids, live, useWorkbenchStore.getState()) : undefined;
        const draft = formFromRule(rule, live, Date.now(), substitutes);
        focusLoadedForm.current = !fixConnection;
        setForm(mode === "copy" ? {
          ...draft, editingRuleId: null, copiedFromRuleId: rule.rule_id,
        } : draft);
        setTerminalQuery("");
        setOnceOutcomes(null);
        setAdvancedOpen(true);
        setError(null);
        setConnectionRepair(null);
      } else if (!fixConnection) {
        focusRuleEditor(formHeadingRef.current);
      }
      // "AI 연결"이면 초점은 연결 상자가 키 칸에 둔다(칸이 펼쳐진 뒤) — 제목이 그 뒤에 빼앗지 않게.
      if (fixConnection) setConnectionRepair("focus");
    },
    [currentForm, live, setForm],
  );
  const replacementDialog = useRef<HTMLDialogElement>(null);
  const [replacement, setReplacement] = useState<{
    id: string; draft: AutomationFormState; client: AutomationPageClient | null;
    mode: "history" | "edit" | "copy"; warningKey: string; fixConnection: boolean; opener: HTMLButtonElement;
  } | null>(null);
  const cancelReplacement = () => {
    dismissConfirmation(replacementDialog.current, replacement?.opener ?? null);
    setReplacement(null);
  };
  const openRuleForm = useCallback((rule: AutomationRule, mode: "history" | "edit" | "copy", opener: HTMLButtonElement, fixConnection = false) => {
    const { rules, draft } = useAutomationStore.getState();
    if (draft && (mode === "copy" || draft.editingRuleId !== rule.rule_id)) {
      // 같은 규칙도 복사하면 저장된 내용으로 돌아간다. 전송 방식 전환으로 가려진 입력도 보호한다.
      const saved = rules.find(item => item.rule_id === draft.editingRuleId);
      const goalChanged = draft.goal !== (saved?.spec.writer?.goal ?? "");
      const base = draft.editBase;
      const textChanged = base && (draft.text !== base.text || (base.steps?.length
        ? !shallow(draft.steps, base.steps)
        : draft.steps.some(step => step !== "")));
      if (mode === "history" || goalChanged || textChanged) {
        const warningKey = mode === "history" ? "automation.history.replaceWarning"
          : goalChanged ? "automation.list.replaceWarning" : "automation.list.replaceTextWarning";
        setReplacement({ id: rule.rule_id, draft, client, mode, warningKey, fixConnection, opener });
        return;
      }
    }
    loadRuleForm(rule, mode === "copy" ? "copy" : "edit", fixConnection);
  }, [client, loadRuleForm]);

  // 기록에는 표시할 이름만 넘기고, 편집을 요청할 때 최신 규칙을 읽는다.
  const editHistoryRule = useCallback((id: string, opener: HTMLButtonElement) => {
    const rule = useAutomationStore.getState().rules.find(item => item.rule_id === id);
    if (rule) openRuleForm(rule, "history", opener);
  }, [openRuleForm]);

  // 목록 갱신 중에도 확인 대상은 규칙 ID와 당시 초안에 묶어 둔다.
  const replacementRule = replacement && rulesById.get(replacement.id);
  useLayoutEffect(() => {
    const dialog = replacementDialog.current;
    if (!replacement) return;
    if (replacement.client !== client || replacement.draft !== form || !replacementRule) {
      dialog?.close();
      setReplacement(null);
      formHeadingRef.current?.focus();
    } else if (dialog && !dialog.open) {
      showConfirmation(dialog);
    }
  }, [replacement, client, form, replacementRule]);

  const confirmReplacement = () => {
    if (!replacement || replacement.client !== client) return;
    const { rules, draft } = useAutomationStore.getState();
    const rule = rules.find(item => item.rule_id === replacement.id);
    replacementDialog.current?.close();
    setReplacement(null);
    if (rule && draft === replacement.draft && !busy && !pendingKeys.has(ruleErrorKey(rule.rule_id))) {
      loadRuleForm(rule, replacement.mode === "copy" ? "copy" : "edit", replacement.fixConnection);
    }
  };

  const cancelOnce = useCallback(
    (scheduleId: string) => {
      // 규칙 요청과 같은 길 — 진행 중 다시 누르지 않고, 실패는 페이지에 남는다.
      void run(
        onceErrorKey(scheduleId),
        async (c) => {
          const { cancelled } = await c.scheduleCancel({ schedule_id: scheduleId });
          if (!cancelled) return t("schedule.error.cancelTooLate");
        },
        (err, t) => requestOutcomeUnknown(err)
          ? t("schedule.error.cancel", { message: messageOf(err) })
          : ruleRequestErrorText(err, t),
        useScheduleStore.getState().refresh,
      );
    },
    [run, t],
  );

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const entry = jumpFocus.current;
    const inJump = entry && entry.body.isConnected && entry.trigger.isConnected && entry.scope.contains(target);
    if (event.key === "Tab" && !event.defaultPrevented && !isImeKey(event) &&
        !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (useWorkbenchStore.getState().modal !== null) return;
      if (inJump) {
        const following = modalControls(entry.scope).filter(control =>
          (entry.body.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
        stepTab(event, [entry.body, ...following]);
        return;
      }
      const header = target.closest<HTMLElement>(".automation-header");
      if (header && (reviewCount || draftCount)) {
        stepTab(event, modalControls(header), headingRef.current);
        if (event.defaultPrevented) return;
      }
      if (!target.closest(".automation-return, .automation-run-bar")) return;
      const bar = event.currentTarget.querySelector<HTMLElement>(".automation-run-bar");
      const back = event.currentTarget.querySelector<HTMLElement>(".automation-return");
      if (!bar || !back || getComputedStyle(bar).display === "none") return;
      stepTab(event, [back, ...bar.querySelectorAll<HTMLElement>("select:not(:disabled), button:not(:disabled)")]);
      return;
    }
    if (event.key !== "Escape" || isImeKey(event) || event.defaultPrevented || event.repeat) return;
    if (useWorkbenchStore.getState().modal !== null) return;
    event.preventDefault();
    if (confirmDelete && target.closest(".automation-rule")?.id === `automation-rule-${confirmDelete.id}`) {
      setConfirmDelete(null);
      return;
    }
    // 입력 칸의 Esc는 칸에서 빠져나오기만 한다 — 고치던 폼을 한 번에 잃지 않게. 한 번 더 누르면 나간다.
    if (target.matches("input, textarea, select") && !(inJump && target.matches('input[type="checkbox"]'))) {
      target.blur();
      headingRef.current?.focus();
      return;
    }
    if (inJump) {
      jumpFocus.current = null;
      entry.trigger.focus();
      return;
    }
    // 열린 기록 안에서 누른 Esc는 해당 행만 닫는다. 이미 보이는 제목은 움직이지 않는다.
    const detail = target.closest<HTMLDetailsElement>("details.automation-history-text[open]");
    if (detail) {
      const summary = detail.querySelector("summary");
      detail.open = false;
      if (summary) {
        summary.focus({ preventScroll: true });
        scrollInAutomation(summary, "if-needed");
      }
      return;
    }
    useWorkbenchStore.getState().setPage("terminal");
  };

  const { historyRules, historyTargets } = useMemo(() => {
    if (!historyOpen) return historyFilterOptions(new Map(), new Set());
    const options = new Map(rules.map((rule) => [rule.rule_id, auditText(ruleTitle(rule.spec, t))]));
    const ids = new Set<string>();
    for (const [id, name, session] of archive.catalog ?? []) {
      if (id && !options.has(id)) options.set(id, auditText(name || id));
      if (session) ids.add(session);
    }
    for (const entry of history) {
      if (!options.has(entry.rule_id)) options.set(entry.rule_id, entry.name || entry.rule_id);
      if (entry.session_id) ids.add(entry.session_id);
    }
    return historyFilterOptions(options, ids, paged ? historyRuleId : null, historyTarget);
  }, [history, historyOpen, rules, t, archive.catalog, paged, historyRuleId, historyTarget]);
  // 페이지 조회만 목록 정렬을 반영한다. 구 버전의 원본 기록은 항상 최신순이다.
  const timelines = useMemo(() => historyOpen ? proposalTimelines(history, paged && oldestFirst) : undefined,
    [history, historyOpen, paged, oldestFirst]);
  const shownHistoryRule = paged ? historyRuleId : historyRuleId !== null && historyRules.size > 1 && historyRules.has(historyRuleId) ? historyRuleId : null;
  const shownHistory = useMemo(() => {
    if (!historyOpen) return [];
    if (paged) return history.map(entry => ({ entry, key: entry.event_id! }));
    const entries = history.filter(entry => (!shownHistoryRule || entry.rule_id === shownHistoryRule)
      && (!historyState || historyStatus(entry) === historyState)
      && (!historyTarget || entry.session_id === historyTarget))
      .sort((a, b) => b.at_ms - a.at_ms);
    const occurrences = new Map<string, number>();
    const rows: { entry: AutomationChangedPayload; key: string }[] = [];
    // 구 버전의 기록에는 ID가 없다. 같은 이벤트가 같은 밀리초에 반복돼도 새 기록이 앞에
    // 붙을 때 읽던 행의 키가 바뀌지 않도록, 같은 내용끼리만 오래된 것부터 번호를 매긴다.
    for (let i = Math.min(entries.length, HISTORY_LIMIT) - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.event_id) {
        rows.push({ entry, key: entry.event_id });
        continue;
      }
      const identity = JSON.stringify([
        entry.rule_id, entry.change, entry.session_id, entry.at_ms, entry.name, entry.text, entry.reason_code, entry.detail,
      ]);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      rows.push({ entry, key: `${identity}:${occurrence}` });
    }
    return oldestFirst ? rows : rows.reverse();
  }, [history, historyOpen, shownHistoryRule, historyState, historyTarget, oldestFirst, paged]);
  // 행마다 날짜 서식을 만들지 않는다. 서머타임 종료 때 겹치는 현지 시각은 기록 당시의 시차로 구분한다.
  const historyTime = useMemo(() => historyOpen ? new Intl.DateTimeFormat(language, {
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric", timeZoneName: "longOffset",
  }) : null, [historyOpen, language]);
  // 목표 입력 등 폼만 바뀌면 펼쳐 둔 기록의 행도 다시 만들지 않는다.
  const visibleHistory = useMemo(() => !historyTime ? [] : shownHistory.slice(0, historyLimit).map(({ entry, key }) => (
    <HistoryRow
      key={key}
      timeFormat={historyTime}
      client={paged ? client ?? undefined : undefined}
      revision={page?.revision}
      entry={entry}
      timeline={entry.audit ? timelines?.get(entry.audit.proposal_id) : undefined}
      ruleName={rulesById.has(entry.rule_id) ? historyRules.get(entry.rule_id) : undefined}
      manualContext={rulesById.get(entry.rule_id)?.spec.trigger.kind === "manual_context"}
      live={entry.session_id != null && liveSessionIds.has(entry.session_id)}
      onEditRule={busy || pendingKeys.has(ruleErrorKey(entry.rule_id)) ? undefined : editHistoryRule}
      onRetry={client && !globalPause && !busy && !locks.ruleIds.has(entry.rule_id)
        && entry.session_id && !locks.sessions.has(entry.session_id)
        && !pendingKeys.has(PAUSE_ALL_KEY) && !pendingKeys.has(ruleErrorKey(entry.rule_id))
        ? retryAiTarget : undefined}
      labelFor={labelFor}
    />
  )), [historyTime, shownHistory, historyLimit, client, paged, page, timelines, rulesById, historyRules, liveSessionIds, busy, globalPause, pendingKeys, locks, editHistoryRule, retryAiTarget, labelFor]);
  const moreHistoryCount = Math.min(HISTORY_PAGE_SIZE, shownHistory.length - visibleHistory.length);
  const oncePending = useMemo(
    () =>
      scheduleItems
        .filter((item) => item.status === "pending" || item.status === "firing")
        .sort((a, b) => a.fire_at_ms - b.fire_at_ms),
    [scheduleItems],
  );
  const onceDone = useMemo(
    () =>
      scheduleItems
        .filter((item) => item.status !== "pending" && item.status !== "firing")
        .slice(0, ONCE_HISTORY_LIMIT),
    [scheduleItems],
  );
  const isOnce = form.trigger === "once";
  // 고급 설정이 접혀 있어도 언제 초안을 알리는지 보이게 한다("한 번"은 이 설정을 쓰지 않는다).
  // FULL ACCESS 규칙은 승인 대기를 만들지 않는다 — 초안 검토 안내도 띄우지 않는다.
  const fullAccessActive = form.fullAccess && form.trigger !== "manual_context" && !isOnce;
  const needsApproval = wantsAi && form.protected && !fullAccessActive;
  const agentSummary = isOnce ? null
    : form.agentMode === "anyAi" ? (needsApproval ? "automation.review.waits" : "automation.form.agentsSummary.waits")
      : form.agentMode === "any" && (form.targetKind === "all"
        || live.some((terminal) => terminal.agent !== null && form.sessionIds.includes(terminal.sessionId)))
        ? (needsApproval ? "automation.review.any" : "automation.form.agentsSummary.any") : null;
  const inputMode = needsApproval ? "automation.ai.approvalMode"
    : fullAccessActive || form.submit ? "automation.ai.directMode" : "automation.ai.insertMode";
  const staleEdit = useMemo(() => editedRule && form.editBase && (form.editBase.writer || editedRule.spec.writer)
    && editChanged(form.editBase, editedRule.spec), [editedRule, form.editBase]);
  const submitNotice = saving ? "automation.form.saving"
    : staleEdit ? "automation.form.editChanged"
    : creating ? "automation.form.creating"
    : existingRule ? (existingRule.status === "paused" ? "automation.form.existingPaused" : "automation.form.existingActive")
    : connectionNotice ?? (editing ? "automation.form.restartHint"
    : wantsAi && !fullAccessActive ? inputMode : null);
  const byteCounter = (
    <span id="automation-content-bytes" className="automation-content-bytes" data-over={contentBytes > contentLimit || undefined}>
      {t("automation.plan.bytes", { bytes: contentBytes, max: contentLimit })}
    </span>
  );
  const protection = (
    <div className="automation-protection" data-enabled={form.protected || undefined}>
      <label className="automation-check">
        <input
          id="automation-protected"
          type="checkbox"
          checked={form.protected}
          disabled={form.trigger === "manual_context"}
          aria-describedby="automation-protection-note"
          onChange={(event) => update({ protected: event.target.checked })}
        />
        {t("automation.form.protected")}
      </label>
      <p id="automation-protection-note" className="automation-safety-summary">
        {t(form.protected ? "automation.form.safetySummary.protected" : wantsAi ? inputMode : "automation.form.safetySummary")}
      </p>
    </div>
  );
  // FULL ACCESS는 승인 대기와 화면의 승인 메뉴·암호 입력 가드를 모두 건너뛰므로, 켜기 전에 한 줄로 확인받는다.
  const fullAccessBlocked = form.trigger === "manual_context";
  const fullAccess = (
    <div className="automation-protection automation-full" data-enabled={fullAccessActive || undefined}
      data-confirm={fullAccessConfirm && !fullAccessBlocked || undefined}>
      <label className="automation-check">
        <input
          id="automation-full-access"
          type="checkbox"
          checked={form.fullAccess && !fullAccessBlocked}
          disabled={fullAccessBlocked}
          aria-describedby="automation-full-access-note"
          onChange={(event) => {
            if (!event.target.checked) {
              setFullAccessConfirm(false);
              update({ fullAccess: false });
              return;
            }
            setFullAccessConfirm(true);
          }}
        />
        {t("automation.form.fullAccess")}
      </label>
      {fullAccessConfirm && !fullAccessBlocked ? (
        <div className="automation-hint">
          <p id="automation-full-access-note">{t("automation.form.fullAccess.confirm")}</p>
          <div className="automation-presets">
            <button type="button" onClick={() => {
              setFullAccessConfirm(false);
              update({ fullAccess: true, submit: true });
            }}>
              {t("automation.form.fullAccess.enable")}
            </button>
            <button type="button" onClick={() => setFullAccessConfirm(false)}>
              {t("automation.form.fullAccess.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <p id="automation-full-access-note" className="automation-hint">
          {t(fullAccessBlocked ? "automation.form.fullAccess.manual"
            : form.fullAccess ? "automation.form.fullAccess.on" : "automation.form.fullAccess.hint")}
        </p>
      )}
    </div>
  );
  const safetyToggles = (
    <div className="automation-modes" role="group" aria-label={t("automation.plan.delivery")}>
      {!fullAccessActive && protection}
      {fullAccess}
    </div>
  );
  const submitLabel = onceOutcomes ? "automation.once.retry" : !editing ? "automation.form.create"
    : restartsOnSave ? "automation.form.saveAndRestart" : "automation.form.save";
  const shownCreationFailure = creationFailure?.client === client && currentForm() === creationFailure.form
    ? creationFailure : null;

  return (
    <main className="automation-page" aria-labelledby="automation-title" {...compositionKeys} onKeyDown={onKeyDown}
      onFocusCapture={event => {
        if (jumpFocus.current && !jumpFocus.current.scope.contains(event.target)) jumpFocus.current = null;
      }}>
      <header className="automation-header">
        <div>
          <h1 id="automation-title" ref={headingRef} tabIndex={-1}>
            {t("automation.title")}
          </h1>
          <p>{t("automation.description")}</p>
        </div>
        <div className="automation-header-actions">
          <button type="button" className="automation-jump" onClick={() => formHeadingRef.current?.focus()}>
            {t(editing ? "automation.form.edit" : "automation.form.new")}
          </button>
          <button type="button" className="automation-jump" onClick={() => ruleSearchRef.current?.focus()}
            disabled={!loaded || unsupported}>
            {t("automation.list.title")}
          </button>
          {reviewCount > 0 && (
            <button type="button" className="automation-review-jump" onClick={event => jumpTo("review", event.currentTarget)}
              title={t(hasPartial ? "automation.review.checkInputHint" : "automation.review.jumpHint")}>
              {t(hasPartial ? "automation.review.checkInput" : "automation.review.jump", { n: reviewCount })}
            </button>
          )}
          {draftCount > 0 && (
            <button type="button" className="automation-review-jump" onClick={event => jumpTo("draft", event.currentTarget)}
              title={t("automation.review.draftJumpHint")}>
              {t("automation.review.draftJump", { n: draftCount })}
            </button>
          )}
          {(activeCount > 0 || pausedCount > 0) && (
            <button
              type="button"
              key={activeCount ? "pause" : "resume"}
              className={activeCount ? "automation-stop-all" : "automation-resume-all"}
              data-testid={activeCount ? "pause-all-automation" : "resume-all-automation"}
              title={activeCount ? t("automation.list.pauseAllHint", { n: activeCount }) : t("automation.resumeAllHint", { n: pausedCount })}
              disabled={[...pendingKeys].some(key => !activeCount || !fireAbort(pending, key)) || !client}
              onClick={event => {
                // 버튼이 사라질 때 키보드 탐색은 목록에서 이어간다. 탭으로 멈추면
                // 검색 키보드를 열거나 읽고 있던 위치를 옮기지 않는다.
                if (event.currentTarget === document.activeElement) {
                  if (event.detail === 0) ruleSearchRef.current?.focus();
                  else headingRef.current?.focus({ preventScroll: true });
                }
                void changeAll(activeCount > 0);
              }}
            >
              {activeCount ? t("automation.list.pauseAll", { n: activeCount }) : t("automation.list.resumeAll", { n: pausedCount })}
            </button>
          )}
          <button
            type="button"
            className="automation-return"
            onClick={() => useWorkbenchStore.getState().setPage("terminal")}
          >
            {t("automation.return")}
            <kbd>Esc</kbd>
          </button>
        </div>
      </header>
      <AutomationRunBar
        rules={rules}
        draftsOnly={draftsOnly}
        disabled={id => !client || busy || pendingKeys.has(PAUSE_ALL_KEY) || pendingKeys.has(ruleErrorKey(id))}
        stopDisabled={id => !client || stopBusy(id)}
        onReview={pauseForReview}
        onStop={id => void runRuleAction(id, "pause")}
        headingRef={headingRef}
      />
      <div className="automation-notices">
        <AutomationRecovery rules={loadError === null ? rules : []} visibleRules={visibleRules} live={liveSessionIds}
          headingRef={headingRef} requests={recoveries} pending={locks.ruleIds}
          labelFor={labelFor} onOpen={revealSession} onLocate={(ruleId, sessionId, clearSearch) => {
            if (clearSearch) {
              setConfirmDelete(null);
              setRuleQuery("");
              setRuleStatusFilter("all");
            }
            const draft = sessionId && captureDraft(rules.find(rule => rule.rule_id === ruleId), sessionId, handoffController?.registry);
            if (draft) {
              setReview(draft);
              return;
            }
            locateRule(sessionId ? { ruleId, sessionId, destination: "target" } : { ruleId, destination: "card" });
          }} />
        {review && <AutomationDraftReview key={`${review.rule_id}:${review.session_id}:${review.expected_rule_revision}:${review.draft_id}`}
          draft={review} client={client} rules={loadError === null ? rules : []}
          label={labelFor(review.session_id)} onEdit={text => setReview({ ...review, text })} onClose={() => {
            setReview(null);
            if (!rules.some(r => r.targets.some(t => t.draft_id === review.draft_id))) {
              locateRule({ ruleId: review.rule_id, sessionId: review.session_id, destination: "target" });
            }
          }} />}
        <AutomationDelivery rules={rules} labelFor={labelFor} live={liveSessionIds}
          onOpen={revealSession} headingRef={headingRef} />
      </div>
      {unsupported || daemonOutdated ? (
        <p className="automation-notice" role="status">
          {t(unsupported ? "automation.unsupported" : "automation.daemonOutdated")}{" "}
          <button
            type="button"
            className="automation-link"
            onClick={() => useWorkbenchStore.getState().openSettings("general")}
          >
            {t("automation.openDaemonSettings")}
          </button>
        </p>
      ) : null}
      <div className="automation-body">
        <form
          className="automation-form"
          aria-labelledby="automation-form-title"
          noValidate
          onFocus={event => {
            // 브라우저의 Tab 스크롤은 고정된 만들기 줄 뒤의 단추도 보이는 것으로 판단한다.
            const control = event.target;
            if (control.matches(":focus-visible") && !control.closest(".automation-form-actions")) {
              scrollInAutomation(control, "if-needed");
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (existingRule) {
              setRuleQuery("");
              setRuleStatusFilter("all");
              setConfirmDelete(null);
              locateRule({ ruleId: existingRule.rule_id, destination: "status" });
              return;
            }
            void submit(event.currentTarget);
          }}
        >
          <div className="automation-form-heading">
            <h2 id="automation-form-title" ref={formHeadingRef} tabIndex={-1}>{editing ? t("automation.form.edit") : t("automation.form.new")}</h2>
            <p>{t("automation.form.guide")}</p>
          </div>

          {/* AI가 쓰기를 이미 골랐으면 같은 길을 한 번 더 보이지 않는다. */}
          {!editing && !wantsAi ? (
            <div className="automation-ai-intro">
              <div>
                <strong>{t("automation.form.aiIntro.title")}</strong>
                <p>{t("automation.form.aiIntro.description")}</p>
              </div>
              <button
                type="button"
                disabled={busy && isOnce}
                onClick={() => {
                  focusGoalOnOpen.current = true;
                  chooseTextMode("ai");
                  if (form.trigger === "once") {
                    // 모든 터미널에는 앞으로 열릴 CLI도 포함된다. 필터가 없으면 완료 신호를 가정할 수 없다.
                    const agents = form.agentMode === "only" ? form.agents : form.targetKind === "all" ? []
                      : live.filter(terminal => form.sessionIds.includes(terminal.sessionId)).map(terminal => terminal.agent);
                    update({ trigger: defaultTriggerForAgents(agents) });
                  }
                }}
              >
                {t("automation.form.aiIntro.action")}
              </button>
            </div>
          ) : null}

          {/* 대상·언제는 폼이 넓으면 나란히 둔다(.automation-form-row). */}
          <div className="automation-form-row">
            <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
              <legend><span className="automation-section-number" aria-hidden="true">1</span>{t("automation.form.target")}</legend>
              <div className="automation-segmented">
                {(["sessions", "all"] as const).map((kind) => (
                  <label key={kind} className={form.targetKind === kind ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-target"
                      value={kind}
                      checked={form.targetKind === kind}
                      onChange={() => {
                        setTerminalQuery("");
                        update((current) => withAgentGuard(current, { ...current, targetKind: kind }, live));
                      }}
                    />
                    {t(`automation.form.target.${kind}`)}
                  </label>
                ))}
              </div>
              {form.targetKind === "all" ? (
                <small className="automation-hint">{t("automation.form.target.allHint")}</small>
              ) : (
                <>
                  <TerminalPicker
                    live={live}
                    selected={form.sessionIds}
                    homeDir={homeDir}
                    query={terminalQuery}
                    onQueryChange={setTerminalQuery}
                    onChange={(sessionIds) => update((current) => withAgentGuard(current, { ...current, sessionIds }, live))}
                  />
                  {endedTargets > 0 ? (
                    <small className="automation-hint">
                      {t("automation.form.target.ended", { n: endedTargets })}
                      {resumedPicked > 0 && " " + t("automation.form.target.resumed", { n: resumedPicked })}
                    </small>
                  ) : null}
                </>
              )}
            </fieldset>

            <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
              <legend><span className="automation-section-number" aria-hidden="true">2</span>{t("automation.form.trigger")}</legend>
              <div className="automation-segmented">
                {TRIGGER_CHOICES.map((kind) => (
                  <label
                    key={kind}
                    className={form.trigger === kind ? "selected" : undefined}
                    aria-disabled={kind === "once" && editing ? true : undefined}
                  >
                    <input
                      type="radio"
                      name="automation-trigger"
                      value={kind}
                      checked={form.trigger === kind}
                      // 규칙을 예약으로 바꿀 수는 없다 — 예약은 새로 만든다.
                      disabled={kind === "once" && editing}
                      onChange={() => {
                        if (kind === "manual_context") {
                          chooseTextMode("ai");
                          update({ trigger: kind, protected: true, continuous: false });
                        } else update({ trigger: kind });
                      }}
                    />
                    {t(`automation.form.trigger.${kind}`)}
                  </label>
                ))}
              </div>
              {form.trigger === "manual_context" && <small className="automation-hint">{t("context.hint")}</small>}
              {form.trigger === "agent_done" ? (
                <small className="automation-hint">{t("automation.form.agentDone.hint")}</small>
              ) : null}
              {form.trigger === "every" ? (
                <DurationInput
                  id="automation-every"
                  inputProps={invalidProps("automation-every")}
                  label={t("automation.form.every.label")}
                  value={form.everyValue}
                  unit={form.everyUnit}
                  onValue={(everyValue) => update({ everyValue })}
                  onUnit={(everyUnit) => update({ everyUnit })}
                />
              ) : null}
              {form.trigger === "idle" ? (
                <>
                  <DurationInput
                    id="automation-idle"
                    inputProps={invalidProps("automation-idle", "automation-idle-hint")}
                    label={t("automation.form.idle.label")}
                    value={form.idleValue}
                    unit={form.idleUnit}
                    onValue={(idleValue) => update({ idleValue })}
                    onUnit={(idleUnit) => update({ idleUnit })}
                  />
                  <small id="automation-idle-hint" className="automation-hint">{t("automation.form.idle.hint")}</small>
                </>
              ) : null}
              {form.trigger === "output" ? (
                <>
                  <label className="automation-inline" htmlFor="automation-phrase">
                    {t("automation.form.output.label")}
                  </label>
                  <input
                    id="automation-phrase"
                    {...phraseProps("automation-phrase", form.phrase)}
                    value={form.phrase}
                    maxLength={AUTOMATION_LIMITS.PHRASE_MAX_BYTES}
                    placeholder={t("automation.form.output.placeholder")}
                    onChange={(event) => update({ phrase: event.target.value })}
                  />
                  <PhraseBytes id="automation-phrase-bytes" phrase={form.phrase} t={t} />
                  <small className="automation-hint">{t("automation.form.output.hint")}</small>
                </>
              ) : null}
              {isOnce ? (
                <>
                  <label className="automation-inline" htmlFor="automation-once">
                    {t("automation.form.once.label")}
                  </label>
                  <input
                    id="automation-once"
                    {...invalidProps("automation-once", Number.isFinite(onceTime) ? "automation-once-picked" : undefined)}
                    type="datetime-local"
                    value={form.onceAt}
                    onChange={(event) => update({ onceAt: event.target.value, onceAtMs: undefined })}
                  />
                  <PickedTime id="automation-once-picked" ms={onceTime} />
                  <div className="automation-presets" role="group" aria-label={t("automation.form.once.label")}>
                    {ONCE_QUICK.map(([key, offset]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => update(oncePreset(Date.now() + offset))}
                      >
                        {t(key)}
                      </button>
                    ))}
                  </div>
                  <small className="automation-hint">{t("automation.form.once.hint")}</small>
                </>
              ) : null}
            </fieldset>
          </div>

          <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
            <legend><span className="automation-section-number" aria-hidden="true">3</span>{t("automation.form.textMode")}</legend>
            {isOnce ? null : (
              <div className="automation-segmented" role="radiogroup" aria-label={t("automation.form.textMode")}>
                {(["same", "steps", "ai"] as const satisfies readonly TextMode[]).map((mode) => (
                  <label key={mode} className={form.textMode === mode ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-text-mode"
                      value={mode}
                      checked={form.textMode === mode}
                      disabled={form.trigger === "manual_context" && mode !== "ai"}
                      onChange={() => chooseTextMode(mode)}
                    />
                    {t(`automation.form.textMode.${mode}`)}
                  </label>
                ))}
              </div>
            )}
            {isOnce ? <small className="automation-hint">{t("automation.form.aiIntro.once")}</small> : null}
            {wantsAi ? (
              <>
                <div className="automation-content-head">
                  <label className="automation-label" htmlFor="automation-goal">{t("automation.form.goal")}</label>
                  {byteCounter}
                </div>
                <textarea
                  id="automation-goal"
                  ref={attachGoal}
                  rows={4}
                  required
                  value={form.goal}
                  aria-invalid={goalProblem || goalFormError ? true : undefined}
                  aria-errormessage={goalProblem ? "automation-goal-error" : goalFormError ? "automation-form-error" : undefined}
                  aria-describedby={[goalProblem && "automation-goal-error", goalFormError && "automation-form-error", redactedGoal && "automation-goal-warning", "automation-goal-hint"].filter(Boolean).join(" ")}
                  placeholder={t("automation.form.goal.placeholder")}
                  onChange={(event) => update({ goal: event.target.value })}
                />
                {redactedGoal && (
                  <small id="automation-goal-warning" className="automation-goal-warning" role="status">
                    {t("automation.form.goal.redacted")}
                  </small>
                )}
                {goalProblem && (
                  <small id="automation-goal-error" className="automation-error">
                    {t(`automation.form.goal.${goalProblem.kind}`, { bytes: goalProblem.bytes, max: AUTOMATION_LIMITS.GOAL_MAX_BYTES })}
                  </small>
                )}
                <small id="automation-goal-hint" className="automation-hint">{t("automation.form.goal.hint")}</small>
                {safetyToggles}
                <label className="automation-check">
                  <input
                    id="automation-continuous"
                    aria-describedby="automation-continuous-hint"
                    type="checkbox"
                    checked={form.continuous}
                    disabled={form.trigger === "manual_context" || ai.status !== "ready" || (!ai.supportsContinuous && !form.continuous)}
                    onChange={(event) => update({ continuous: event.target.checked })}
                  />
                  {t("automation.form.continuous")}
                </label>
                <small id="automation-continuous-hint" className="automation-hint">
                  {t(ai.status === "ready" && !ai.supportsContinuous
                    ? "automation.form.continuous.unsupported" : "automation.form.continuous.hint")}
                </small>
                {form.trigger !== "manual_context" && (form.submit || fullAccessActive) && (
                  <>
                    <label className="automation-check">
                      <input type="checkbox" checked={form.suggestCommits} aria-describedby="automation-commit-hint"
                        onChange={event => update({ suggestCommits: event.target.checked })} />
                      {t(fullAccessActive ? "automation.commit.auto" : "automation.commit.enable")}
                    </label>
                    <small id="automation-commit-hint" className="automation-hint">
                      {t(fullAccessActive ? "automation.commit.delegated" : "automation.commit.hint")}
                    </small>
                  </>
                )}
              </>
            ) : !isOnce && form.textMode === "steps" ? (
              <>
                <StepsEditor steps={form.steps} onChange={updateSteps} />
                <small className="automation-hint">{t("automation.form.steps.hint")}</small>
              </>
            ) : (
              <>
                <div className="automation-content-head">
                  <label className="automation-label" htmlFor="automation-text">{t("automation.form.text")}</label>
                  {byteCounter}
                </div>
                <textarea
                  id="automation-text"
                  {...invalidProps("automation-text", "automation-content-bytes")}
                  aria-invalid={contentBytes > contentLimit || invalidField === "automation-text" || undefined}
                  rows={3}
                  value={form.text}
                  placeholder={t("automation.form.text.placeholder")}
                  onChange={(event) => update({ text: event.target.value })}
                />
                <div className="automation-presets">
                  <button type="button" onClick={() => update({ text: "continue", submit: true })}>
                    {t("automation.form.preset.continue")}
                  </button>
                  {isOnce ? null : (
                    <button type="button" onClick={() => update({ text: "", submit: true })}>
                      {t("automation.form.preset.enter")}
                    </button>
                  )}
                </div>
              </>
            )}
            {showConnection && (
              <AiConnectionPanel
                key={ai.status}
                client={client}
                state={ai}
                busy={aiAction}
                checks={checks}
                onDirtyChange={onConnectionDirtyChange}
                check={aiCheck}
                onRetry={retryConnection}
                onConfig={applyConnection}
                autoEdit={connectionRepair === "focus"}
                onAutoEdit={autoEditConnection}
              />
            )}
            {isOnce ? (
              <>
                <small className="automation-hint">{t("schedule.command.hint")}</small>
                {/* 한 번 예약은 셸이 입력을 받을 때만 쓰는 별도 경로다. */}
                <small className="automation-hint">{t("automation.form.text.hint")}</small>
              </>
            ) : (
              <label className="automation-check">
                <input
                  type="checkbox"
                  id="automation-submit-enter"
                  checked={fullAccessActive || form.submit}
                  disabled={fullAccessActive}
                  onChange={(event) => update({ submit: event.target.checked })}
                />
                {t("automation.form.submit")}
              </label>
            )}
          </fieldset>

          {!isOnce && handoffController ? (
            <HandoffSection
              value={form.handoffChoice}
              sources={formSources}
              ruleId={form.editingRuleId}
              blocked={handoffBlocked && t(handoffBlocked)}
              busy={busy}
              labelFor={labelFor}
              onChange={(handoffChoice) => update({ handoffChoice })}
            />
          ) : null}

          {!isOnce && !wantsAi && safetyToggles}
          {agentSummary ? (
            <p className="automation-safety-summary">{t(agentSummary)}</p>
          ) : null}
          {wantsAi && !form.continuous && form.maxFires.trim() ? (
            <p className="automation-safety-summary">{t("automation.form.aiLimitSummary", { n: form.maxFires })}</p>
          ) : null}
          {isOnce ? null : (
            <details className="automation-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
              <summary>
                <span>{t("automation.form.advanced")}</span>
                <small>{t("automation.form.advancedHint")}</small>
              </summary>
              <div className="automation-advanced-content">
            <fieldset className="automation-field">
              <legend>{t("automation.form.agents")}</legend>
              <div className="automation-segmented">
                {(["any", "anyAi", "only"] as const satisfies readonly AgentMode[]).map((mode) => (
                  <label key={mode} className={form.agentMode === mode ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-agents"
                      value={mode}
                      checked={form.agentMode === mode}
                      onChange={() => update({ agentMode: mode })}
                    />
                    {t(`automation.form.agents.${mode}`)}
                  </label>
                ))}
              </div>
              {form.agentMode === "only" ? (
                <div className="automation-agent-list">
                  {AUTOMATION_AGENTS.map((agent) => (
                    <label key={agent} className="automation-check">
                      <input
                        type="checkbox"
                        checked={form.agents.includes(agent)}
                        onChange={(event) =>
                          update({
                            agents: event.target.checked
                              ? [...form.agents, agent]
                              : form.agents.filter((candidate) => candidate !== agent),
                          })
                        }
                      />
                      {agentDisplayName(agent)}
                    </label>
                  ))}
                </div>
              ) : null}
              {form.agentMode !== "any" ? (
                <small className="automation-hint">{t("automation.form.agents.hint")}</small>
              ) : null}
              {targetAgentMismatch > 0 ? (
                <small className="automation-hint" role="status">
                  {t("automation.form.targetAgentMismatch", { n: targetAgentMismatch })}
                </small>
              ) : null}
            </fieldset>
            <fieldset className="automation-field">
              <legend>{t("automation.form.safety")}</legend>
              <label className="automation-label" htmlFor="automation-stop">
                {t("automation.form.stopPhrase")}
              </label>
              <input
                id="automation-stop"
                {...phraseProps("automation-stop", form.stopPhrase)}
                value={form.stopPhrase}
                maxLength={AUTOMATION_LIMITS.PHRASE_MAX_BYTES}
                placeholder={t("automation.form.stopPhrase.placeholder")}
                onChange={(event) => update({ stopPhrase: event.target.value })}
              />
              <PhraseBytes id="automation-stop-bytes" phrase={form.stopPhrase} t={t} />
              <small className="automation-hint">{t("automation.form.stopPhrase.hint")}</small>
              <label className="automation-label" htmlFor="automation-max">
                {t("automation.form.maxFires")}
              </label>
              <input
                id="automation-max"
                {...invalidProps("automation-max")}
                type="number"
                min={1}
                max={AUTOMATION_LIMITS.MAX_FIRES}
                step={1}
                disabled={wantsAi && form.continuous}
                value={wantsAi && form.continuous ? "" : form.maxFires}
                placeholder={t("automation.form.maxFires.placeholder")}
                onChange={(event) => update({ maxFires: event.target.value })}
              />
              <label className="automation-label" htmlFor="automation-stall">
                {t("automation.form.stallLimit")}
              </label>
              <input
                id="automation-stall"
                {...invalidProps("automation-stall", "automation-stall-hint")}
                type="number"
                min={1}
                max={AUTOMATION_LIMITS.MAX_STALL_LIMIT}
                step={1}
                value={form.stallLimit}
                placeholder={t("automation.form.stallLimit.placeholder")}
                onChange={(event) => update({ stallLimit: event.target.value })}
              />
              <small id="automation-stall-hint" className="automation-hint">{t("automation.form.stallLimit.hint")}</small>
              <label className="automation-label" htmlFor="automation-end">
                {t("automation.form.endAt")}
              </label>
              <input
                id="automation-end"
                {...invalidProps("automation-end", Number.isFinite(endTime) ? "automation-end-picked" : undefined)}
                type="datetime-local"
                value={form.endAt}
                onChange={(event) => update({ endAt: event.target.value })}
              />
              <PickedTime id="automation-end-picked" ms={endTime} />
              <div className="automation-presets" role="group" aria-label={t("automation.form.endAt")}>
                {END_QUICK.map(([key, offset]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => update({ endAt: toLocalInputValue(Date.now() + offset) })}
                  >
                    {t(key)}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => update({ endAt: toLocalInputValue(nextLocalHour(Date.now(), 7)) })}
                >
                  {t("automation.form.endAt.morning")}
                </button>
                {form.endAt !== "" ? (
                  <button type="button" onClick={() => update({ endAt: "" })}>
                    {t("automation.form.endAt.clear")}
                  </button>
                ) : null}
              </div>
              <small className="automation-hint">{t("automation.form.endAt.hint")}</small>
            </fieldset>
            <p className="automation-always-on">
              {t(!fullAccessActive && form.protected ? "automation.form.protected.hint" : "automation.form.alwaysOn")}
            </p>
            <div className="automation-field">
              <label className="automation-label" htmlFor="automation-name">
                {t("automation.form.name")}
              </label>
              <input
                id="automation-name"
                {...invalidProps("automation-name", form.name ? "automation-name-bytes" : undefined)}
                value={form.name}
                maxLength={AUTOMATION_LIMITS.NAME_MAX_BYTES}
                placeholder={t("automation.form.name.placeholder")}
                onChange={(event) => update({ name: event.target.value })}
              />
              {/* 한도는 바이트인데 칸은 글자로 80자까지 받는다 — 한글 27자부터는 만들기를 눌러야 알았다. 지금 크기를 보인다. */}
              {form.name ? (
                <small id="automation-name-bytes" className="automation-hint">
                  {t("automation.form.name.bytes", { bytes: utf8ByteLength(form.name), max: AUTOMATION_LIMITS.NAME_MAX_BYTES })}
                </small>
              ) : null}
              <label className="automation-label" htmlFor="automation-priority">
                {t("automation.form.priority")}
              </label>
              <input
                id="automation-priority"
                {...invalidProps("automation-priority", "automation-priority-hint")}
                type="number"
                step={1}
                value={form.priority}
                onChange={(event) => update({ priority: event.target.value })}
              />
              <small id="automation-priority-hint" className="automation-hint">{t("automation.form.priority.hint")}</small>
            </div>
              </div>
            </details>
          )}

          {wantsAi && !managed && client?.automationVersions && (!editing || rulesById.get(form.editingRuleId!)?.spec.writer) && (
            <button type="button" className="version-import" disabled={busy}
              onClick={() => importVersion(specFromForm(form))}>
              {t("automation.ver.import")}
            </button>
          )}
          {onceOutcomes ? (
            <ul className="automation-once-outcomes" role="alert">
              {[...onceOutcomes].map(([id, outcome]) => (
                <li key={id}>
                  {outcome.status === "scheduled"
                    ? t("automation.once.scheduledFor", { terminal: outcome.label })
                    : t(`automation.once.${outcome.status}`, { terminal: outcome.label, message: outcome.message })}
                </li>
              ))}
            </ul>
          ) : null}
          {/* 폼 아래에 붙어 늘 보이는 만들기·저장 — 폼이 길어도 스크롤하지 않고 누른다. */}
          <div className="automation-form-actions">
            <AutomationPlan form={form} spec={formSpec} labelFor={labelFor} live={liveSessionIds}
              busy={busy && isOnce} />
            {submitNotice && (
              <small id="automation-submit-notice" className={submitNotice === inputMode ? "automation-run-label" : "automation-hint"}
                role="status">{t(submitNotice)}</small>
            )}
            {connectionNotice && !aiAction && (ai.status === "ready" || ai.status === "error") && (
              <button type="button" className="automation-link" onClick={event => jumpToConnection(event.currentTarget.form)}>
                {t("automation.ai.jump")}
              </button>
            )}
            {error && !(invalidField === "automation-goal" && goalProblem) ? (
              <p id="automation-form-error" className="automation-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="automation-form-buttons">
              {discardedDraft && (
                <button type="button" onClick={() => {
                  const restored = discardedDraft;
                  setDiscardedDraft(null);
                  // 취소 전 요청의 응답이 복원한 초안을 제출 당시 폼으로 보고 지우지 않게 한다.
                  setForm({ ...restored });
                  setAdvancedOpen(restored.editingRuleId !== null);
                  formHeadingRef.current?.focus({ preventScroll: true });
                }}>
                  {t("automation.form.restoreDraft")}
                </button>
              )}
              {/* 고치던 규칙이나 쓰다 만 초안을 버리고 빈 폼으로 — 남아 있던 초안도 지운다. */}
              {editing || hasDraft ? (
                <button type="button" onClick={discardForm}>
                  {t("automation.form.cancel")}
                </button>
              ) : null}
              <button type="submit" className="primary"
                aria-describedby={submitNotice ? "automation-submit-notice automation-plan" : "automation-plan"}
                disabled={saving || creating || pendingKeys.size > 0 || !client || unsupported || (!existingRule && connectionNotice !== null)
                  || (onceOutcomes !== null && form.sessionIds.length === 0)}>
                {t(managed ? "automation.ver.import" : existingRule ? "automation.form.showExisting" : submitLabel)}
              </button>
            </div>
          </div>
        </form>

        <section ref={sideRef} className="automation-side" aria-label={t("automation.list.title")}>
          {reviewSyncRequired && <p className="automation-error" role="alert">{t("automation.review.disconnected")}</p>}
          {loadError ? (
            <p className="automation-error" role="alert">
              {t("automation.loadError", { message: loadError })}{" "}
              {/* 이 화면은 2초마다 목록을 다시 읽고 재접속 뒤에도 다시 읽어 대개 저절로 회복된다
                  — 기다리지 않고 바로 다시 읽는 길. */}
              <button
                type="button"
                disabled={busy || !client || retrying}
                onClick={event => {
                  if (!client) return;
                  retryOrigin.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
                  setRetrying(true);
                  void useAutomationStore.getState().refresh(client).finally(() => setRetrying(false));
                }}
              >
                {t("missions.error.action.retry")}
              </button>
            </p>
          ) : null}
          {retrying ? (
            // 사용자가 누른 다시 시도가 진행 중이다 — 버튼이 눌리지 않는 이유를 말한다. 오류와
            // 함께 둔다: 실패해도 목록이 직전 값으로 남아 있으면 목록 자리에는 띄울 수 없다.
            <p className="automation-hint" role="status">
              {t("automation.list.loading")}
            </p>
          ) : null}
          {client?.automationProviders && <ProviderPanel client={client} onPause={setGlobalPause}
            trace={paged ? id => openHistory(null, id) : undefined} />}
          <div className="automation-side-heading">
            <h2 ref={listHeading} tabIndex={-1} aria-describedby={listUnknown ? undefined : "automation-rule-search-count"}>
              {t("automation.list.title")}
            </h2>
            <button type="button" className="automation-history-link" onClick={() => {
              setHistoryOpen(true);
              focusInAutomation(historySummary.current);
            }}>{t("automation.history.title")}</button>
            <select className="automation-rule-sort" aria-label={t("automation.list.sortLabel")}
              value={ruleSort} onChange={event => useAutomationStore.setState({
                ruleSort: event.target.value as (typeof RULE_SORTS)[number],
              })}>
              {RULE_SORTS.map(sort => <option key={sort} value={sort}>{t(`automation.list.sort.${sort}`)}</option>)}
            </select>
            {!listUnknown && (
              <span id="automation-rule-search-count" aria-live="polite" aria-atomic="true">
                {ruleSearch || ruleStatusFilter !== "all"
                  ? t("automation.list.searchCount", { matches: visibleRules.length, total: rules.length })
                  : t("automation.list.count", { n: rules.length })}
              </span>
            )}
          </div>
          {unconfirmed.length > 0 && (
            <>
              <p className="automation-error" role="alert">
                {t("automation.list.pauseAllFailed", {
                  n: unconfirmed.length, reason: ruleRequestErrorText(pauseFailures.get(unconfirmed[0].rule_id), t),
                })}
              </p>
              <div className="automation-pause-issues">
                {unconfirmed.map(rule => (
                  <button type="button" key={rule.rule_id} onClick={() => {
                    setRuleQuery("");
                    setRuleStatusFilter("all");
                    setConfirmDelete(null);
                    locateRule({ ruleId: rule.rule_id, destination: "status" });
                  }}>
                    {t("automation.list.checkPause", { rule: ruleTitle(rule.spec, t) })}
                  </button>
                ))}
              </div>
            </>
          )}
          {loaded && !unsupported && (
            <>
              <div className="automation-status-filters" role="group" aria-label={t("automation.list.filterLabel")}>
                {RULE_STATUS_FILTERS.map(filter => (
                  <button type="button" key={filter} data-rule-filter={filter}
                    className={ruleStatusFilter === filter ? "selected" : undefined}
                    aria-label={`${t(`automation.list.filter.${filter}`)} · ${counts[filter]}`}
                    aria-pressed={ruleStatusFilter === filter}
                    onClick={() => {
                      setRuleStatusFilter(filter);
                      setConfirmDelete(null);
                    }}>
                    {t(`automation.list.filter.${filter}`)}
                    <span aria-hidden="true" data-count={counts[filter]} />
                  </button>
                ))}
              </div>
              <AutomationSearchField
                inputRef={ruleSearchRef}
                label={t("automation.list.search")}
                clearLabel={t("automation.list.clearSearch")}
                query={ruleQuery}
                describedBy={listUnknown ? undefined : "automation-rule-search-count"}
                controlsId={visibleRules.length > 0 ? "automation-rule-results" : undefined}
                onChange={query => {
                  setRuleQuery(query);
                  setConfirmDelete(null);
                }}
              />
            </>
          )}
          {hiddenConflicts.map(rule => (
            <div key={rule.rule_id}>
              <p className="automation-error" role="alert">
                {t("automation.list.hiddenConflict", { name: ruleTitle(rule.spec, t) })}
              </p>
              <button type="button" onClick={() => {
                locateRule({ ruleId: rule.rule_id, destination: "card" });
                setConfirmDelete(null);
                setRuleQuery("");
                setRuleStatusFilter("all");
              }}>{t("automation.list.showLatest")}</button>{" "}
              <button type="button" onClick={() => {
                setActionError(ruleErrorKey(rule.rule_id));
                ruleSearchRef.current?.focus();
              }}>{t("automation.list.cancelRetry")}</button>
            </div>
          ))}
          {shownCreationFailure && (
            <ul className="automation-rules automation-creation-failures">
              <CreationFailureCard spec={shownCreationFailure.spec} message={shownCreationFailure.message}
                busy={busy} labelFor={labelFor} onRetry={() => void submit(shownCreationFailure.formElement)} />
            </ul>
          )}
          {!loaded ? (
            // 불러오는 동안 "규칙이 없습니다"라고 하면 데몬이 늦게 일어나는 동안 규칙이 사라진
            // 것처럼 보인다. 다시 시도 중의 안내는 오류 줄 아래에 있다.
            <p className="automation-hint" role="status">
              {t("automation.list.loading")}
            </p>
          ) : listUnknown ? (
            // 불러오기가 실패해 비어 있는 때는 "규칙이 없다"고 하지 않는다 — 위 오류가 말한다.
            null
          ) : rules.length === 0 ? (
            shownCreationFailure ? null : <p className="automation-empty">{t("automation.list.empty")}</p>
          ) : visibleRules.length === 0 ? (
            <div className="automation-filter-empty">
              <p className="automation-empty">{t(ruleStatusFilter !== "all" ? "automation.list.noFilterMatches" : "automation.list.noMatches")}</p>
              <button type="button" onClick={() => {
                setRuleQuery("");
                setRuleStatusFilter("all");
                focusInAutomation(ruleSearchRef.current);
              }}>{t("automation.list.resetFilters")}</button>
            </div>
          ) : (
            <VirtualizedRuleList id="automation-rule-results" rules={visibleRules} focusRule={focusRuleStatus} revealRuleId={jump?.ruleId ?? location?.ruleId}
              label={t("automation.list.title")} hint={t("automation.list.keyboardHint")}
              hintId="automation-rules-keyboard-hint"
              renderRule={(rule, index) => (
                <RuleCard
                  expanded={expandedRules.get(rule.rule_id)}
                  onExpand={expandRule}
                  attentionCount={attention.get(rule.rule_id) ?? 0}
                  location={location?.ruleId === rule.rule_id ? location : null}
                  onLocated={finishLocation}
                  jump={jump?.ruleId === rule.rule_id ? jump : null}
                  onJumpDone={finishJump}
                  virtualPosition={index + 1}
                  virtualSetSize={visibleRules.length}
                  recoveryId={pendingKeys.has(ruleErrorKey(rule.rule_id)) ? undefined : recoveries.get(rule.rule_id)}
                  onCheckFire={checkFire}
                  onResolveEdit={resolveEdit}
                  onInterruption={resolveInterruption}
                  onPauseForReview={pauseForReview}
                  client={client}
                  searchRef={ruleSearchRef}
                  leafBySession={leafBySession}
                  key={rule.rule_id}
                  rule={rule}
                  processing={rule.status === "active" && rule.targets.some(isCoolingDown)
                    ? processing : undefined}
                  editing={form.editingRuleId === rule.rule_id}
                  current={rule.rule_id === contextRuleId}
                  justCreated={rule.rule_id === savedRule}
                  confirmingDelete={confirmDelete?.id === rule.rule_id}
                  canResume={
                    (rule.status === "paused"
                      // 도는 규칙도 멈춘 터미널(직접 입력·AI가 사람을 부름)이 있으면 다시 돌린다.
                      || (rule.status === "active" && rule.targets.some((target) => target.reason_code !== "edit-review" && target.reason_code !== "left-unsent" &&
                        target.phase === "paused" && !interruptionToken(target) && target.review_status !== "pending" && target.review_status !== "partial"))
                      || (rule.status === "ended"
                        && (rule.spec.target.kind === "all"
                          || rule.spec.target.session_ids.some((id) => liveSessionIds.has(id)))))
                  }
                  scopeChanged={rule.rule_id === changedScopeId}
                  verifying={locks.verifying.has(rule.rule_id)}
                  pendingExecution={locks.ruleIds.has(rule.rule_id)}
                  executionBlocked={executionBlocked(rule.rule_id)}
                  blockedSessions={rule.status === "active" && !locks.ruleIds.has(rule.rule_id)
                    && rule.targets.some(target => locks.sessions.has(target.session_id)
                      && (canFireTargetNow(target) || canRetryAiTarget(target) || target.reason_code === "edit-review")) ? locks.sessions : undefined}
                  canFireNow={rule.rule_id !== changedScopeId && !executionBlocked(rule.rule_id)
                    && !rule.targets.some((target: CachedTarget) => target.retryQueued) && rule.targets.some(canFireTargetNow)}
                  busy={busy || pendingKeys.has(PAUSE_ALL_KEY) || pendingKeys.has(ruleErrorKey(rule.rule_id)) || regenerating(rule.rule_id)}
                  stopBusy={stopBusy(rule.rule_id)}
                  error={actionErrors.get(ruleErrorKey(rule.rule_id))?.message ??
                    (pauseFailures.has(rule.rule_id) && !pendingKeys.has(ruleErrorKey(rule.rule_id)) && !pendingKeys.has(PAUSE_ALL_KEY)
                      ? ruleRequestErrorText(pauseFailures.get(rule.rule_id), t) : null)}
                  labelFor={labelFor}
                  onAction={runRuleAction}
                  onQuickHandoff={handoffController && rule.status === "active" && rule.spec.writer ? quickHandoff : undefined}
                  onRegenerate={regenerateDraft}
                  onRetryAiTarget={retryAiTarget}
                  onFireUnreceived={fireUnreceived}
                  onReview={reviewInput}
                  onUndo={undoPartial}
                  onOpenForm={busy || pendingKeys.has(ruleErrorKey(rule.rule_id)) ? undefined : openRuleForm}
                  onDelete={onDelete}
                />
              )}
            />
          )}

          <h2>{t("automation.once.title")}</h2>
          {!client || scheduleLoadError ? (
            <p className="automation-error" role="alert">
              {t("schedule.error.list")}{" "}
              {client && <button type="button" onClick={() => void useScheduleStore.getState().refresh(client)}>
                {t("schedule.list.retry")}
              </button>}
            </p>
          ) : scheduleListLoading ? (
            <p className="automation-hint" role="status">{t("automation.once.loading")}</p>
          ) : oncePending.length === 0 ? (
            <p className="automation-empty">{t("automation.once.empty")}</p>
          ) : null}
          {oncePending.length > 0 || onceDone.length > 0 || onceErrors.length > 0 ? (
            <ul className="automation-once">
              {[...oncePending, ...onceDone].map((item) => (
                <OnceRow
                  key={item.schedule_id}
                  item={item}
                  busy={busy || pendingKeys.has(onceErrorKey(item.schedule_id))}
                  label={labelFor(item.session_id)}
                  onCancel={item.status === "pending" ? () => cancelOnce(item.schedule_id) : null}
                />
              ))}
              {onceErrors.map(([key, { message }]) => (
                <li key={key} className="automation-error" role="alert">{message}</li>
              ))}
            </ul>
          ) : null}

          {client?.automationVersions && (
            <VersionPanel client={client} rules={rules} incoming={versionImport} labelFor={labelFor} />
          )}
          {client?.automationDiagnostics && (
            <DiagnosticsPanel client={client} trace={paged ? id => openHistory(null, id) : undefined} />
          )}
          {version && client?.automationQuality && (
            <QualityPanel client={client} revision={version} showHistory={openHistory} />
          )}
          <details
            className="automation-history-disclosure"
            open={historyOpen}
            onToggle={(event) => {
              setHistoryOpen(event.currentTarget.open);
              if (!event.currentTarget.open) { setSearchHistory(""); archive.reload(); }
              setHistoryLimit(HISTORY_PAGE_SIZE);
            }}
          >
            <summary ref={historySummary}>{t("automation.history.title")} <span>{page?.total ?? historyTotal ?? history.length}</span></summary>
            {historyOpen ? (
              <>
                <div className="automation-history-head">
                  <h2>{t("automation.history.title")}</h2>
                  {historyRules.size > 1 || (paged && historyRuleId) ? (
                    <select
                      aria-label={t("automation.history.filterLabel")}
                      value={shownHistoryRule ?? ""}
                      onChange={(event) => {
                        setHistoryRuleId(event.target.value === "" ? null : event.target.value);
                        setHistoryLimit(HISTORY_PAGE_SIZE);
                      }}
                    >
                      <option value="">{t("automation.history.allRules")}</option>
                      {[...historyRules].map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
                {paged && (
                  <input ref={historySearchRef} type="search" className="automation-audit-search" maxLength={200} autoComplete="off"
                    aria-label={t("automation.history.search")} placeholder={t("automation.history.search")}
                    value={searchHistory} onChange={e => setSearchHistory(e.currentTarget.value)}
                    onKeyDown={e => {
                      if (e.key === "Escape" && searchHistory) { e.preventDefault(); setSearchHistory(""); }
                    }} />
                )}
                <div className="automation-history-filters">
                  <label>{t("automation.history.status")}
                    <select ref={historyStatusRef} aria-label={t("automation.history.status")} value={historyState} onChange={e => { setHistoryState(e.target.value); setHistoryLimit(HISTORY_PAGE_SIZE); }}>
                      <option value="">{t("automation.history.allStates")}</option>
                      {statuses.map(status => <option key={status} value={status}>{t(`automation.history.state.${status}`)}</option>)}
                      {(["paused", "target_done", "ended", "created", "updated", "deleted"] as const).map(change =>
                        <option key={change} value={change}>{t(changeKey(change))}</option>)}
                    </select>
                  </label>
                  <label>{t("automation.history.target")}
                    <select aria-label={t("automation.history.target")} value={historyTarget} onChange={e => { setHistoryTarget(e.target.value); setHistoryLimit(HISTORY_PAGE_SIZE); }}>
                      <option value="">{t("automation.history.allTargets")}</option>
                      {historyTargets.map(id => <option key={id} value={id}>{auditText(labelFor(id))} · {id.slice(-8)}</option>)}
                    </select>
                  </label>
                  <label>{t("automation.history.order")}
                    <select aria-label={t("automation.history.order")} value={oldestFirst ? "asc" : "desc"} onChange={e => { setOldestFirst(e.target.value === "asc"); setHistoryLimit(HISTORY_PAGE_SIZE); }}>
                      <option value="desc">{t("automation.history.newest")}</option>
                      <option value="asc">{t("automation.history.oldest")}</option>
                    </select>
                  </label>
                </div>
                <div className="automation-history-stats">
                  <span role="status" aria-atomic="true">{page
                    ? t("automation.history.range", { total: page.total, n: page.matched, start: page.history.length ? archive.start + 1 : 0, end: archive.start + page.history.length })
                    : paged ? "" : t("automation.history.matches", { n: shownHistory.length, total: history.length })}</span>
                  {paged ? (
                    <HistoryPageReload status={archive.status} onReload={archive.reloadPage} label={t("automation.history.reload")} />
                  ) : archiveStatus === "ready" && (
                    <button type="button" onClick={legacy.reload}>{t("automation.history.reload")}</button>
                  )}
                  {(historyState || historyTarget || shownHistoryRule || searchHistory) && (
                    <HistoryFilterReset label={t("automation.history.reset")} searchRef={historySearchRef}
                      statusRef={historyStatusRef} focus={focusInAutomation} onReset={() => {
                        setSearchHistory(""); setNeedle(""); setHistoryRuleId(null);
                        setHistoryState(""); setHistoryTarget(""); setHistoryLimit(HISTORY_PAGE_SIZE);
                      }} />
                  )}
                </div>
                {archiveStatus && archiveStatus !== "ready" && !(paged && archiveStatus === "failed") && (
                  <div className="automation-history-notice" role="status">
                    {t(`automation.history.archive.${archiveStatus}`)}
                    {!paged && (archiveStatus === "failed" || archiveStatus === "pending") &&
                      <button type="button" onClick={legacy.reload}>{t("automation.history.reload")}</button>}
                  </div>
                )}
                <small className="automation-hint">{t("automation.history.retention")}</small>
                {paged && client && (
                  <>
                    <AuditTools client={client} filter={filters} page={searchHistory.trim() === needle && archiveStatus === "ready" ? page : undefined} reload={archive.reload} />
                    <nav className="automation-audit-nav" aria-label={t("automation.history.pages")}>
                      <button type="button" aria-disabled={!archive.canGoBack} onClick={() => archive.canGoBack && archive.back()}>{t("automation.history.prev")}</button>
                      <button type="button" aria-disabled={!page?.next_before} onClick={archive.next}>{t("automation.history.next")}</button>
                    </nav>
                  </>
                )}
                {paged && !page ? null : shownHistory.length === 0 ? (
                  <p className="automation-empty">
                    {t(shownHistoryRule || historyState || historyTarget || needle ? "automation.history.emptyFiltered" : "automation.history.empty")}
                  </p>
                ) : (
                  <ul className="automation-history">{visibleHistory}</ul>
                )}
                {moreHistoryCount > 0 && (
                  <button
                    type="button"
                    className="automation-history-more"
                    onClick={() => setHistoryLimit((current) => current + HISTORY_PAGE_SIZE)}
                  >
                    {t(oldestFirst ? "automation.history.newer" : "automation.history.more", { n: moreHistoryCount })}
                  </button>
                )}
              </>
            ) : null}
          </details>
        </section>
      </div>
      {replacement && replacementRule && (
        <dialog ref={replacementDialog} className="automation-history-edit"
          aria-labelledby="history-edit-title" aria-describedby="history-edit-warning"
          {...confirmationKeys(cancelReplacement)} onClose={() => setReplacement(null)}>
          <h3 id="history-edit-title">{t(replacement.mode === "copy" ? "automation.list.openCopy" : "automation.history.openRule", {
            name: replacement.mode === "history" ? historyRules.get(replacement.id) ?? "" : ruleTitle(replacementRule.spec, t),
          })}</h3>
          <p id="history-edit-warning">{t(replacement.warningKey)}</p>
          <button type="button" aria-keyshortcuts="Escape" onClick={cancelReplacement}>{t("automation.history.keepDraft")}</button>
          <button type="button" aria-describedby="history-edit-warning" className="danger" onClick={confirmReplacement}>
            {t(replacement.mode === "copy" ? "automation.list.replaceCopy" : "automation.history.replaceDraft")}
          </button>
        </dialog>
      )}
    </main>
  );
}

// 저장할 대상을 폼 하단에서도 확인한다. 명령 본문·목표·출력 문구는 여기에 되풀이하지 않는다.
function AutomationPlan({ form, spec, labelFor, live, busy }: {
  form: AutomationFormState;
  spec: AutomationSpec | null;
  labelFor: (id: string) => string;
  live: ReadonlySet<string>;
  busy: boolean;
}) {
  const { t } = useI18n();
  const ids = form.sessionIds.filter(id => live.has(id));
  const count = form.targetKind === "all" ? live.size : ids.length;
  const target = spec && form.targetKind === "all" ? t("automation.form.target.all")
    : count === 0 ? t("automation.plan.chooseTarget")
    : count === 1 && form.targetKind === "sessions" ? labelFor(ids[0])
    : t("automation.list.targetsCount", { n: count });
  const trigger = spec?.trigger;
  const timed = trigger?.kind === "idle" ? trigger.quiet_ms : trigger?.kind === "every" ? trigger.interval_ms : null;
  const when = !spec && form.onceAt ? form.onceAt.replace("T", " ")
    : trigger && timed !== null && Number.isFinite(timed) && timed > 0
      ? triggerSummary(trigger, t) : t(`automation.form.trigger.${form.trigger}`);
  const full = !!spec && specFullAccess(spec);
  const delivery = !spec ? t("automation.plan.schedule")
    : full ? `${t("automation.protection.fullAccess")} ⏎`
    : spec.writer && spec.protected ? t("automation.plan.approval")
    : !spec.submit ? t("automation.plan.insert")
    : !spec.writer && !spec.steps && !spec.text ? t("automation.plan.enter")
    : t("automation.plan.send");
  const parts = [
    { label: t("automation.form.target"), value: target, selector: '[name="automation-target"]:checked' },
    { label: t("automation.form.trigger"), value: when, selector: '[name="automation-trigger"]:checked' },
    { label: t("automation.plan.delivery"), value: delivery, selector: !spec ? "#automation-text"
      : full ? "#automation-full-access" : trigger?.kind === "manual_context" ? "#automation-goal"
      : spec.writer && spec.protected ? "#automation-protected" : "#automation-submit-enter" },
  ];
  return (
    <div className="automation-plan" id="automation-plan" role="group" aria-label={t("automation.plan.label")}>
      {parts.map(({ label, value, selector }, index) => (
        <button key={selector} type="button" aria-label={`${label} · ${value}`} title={`${label} · ${value}`}
          disabled={busy} data-full={index === 2 && full || undefined}
          data-missing={index === 0 && !count && !(form.targetKind === "all" && spec) || undefined}
          onClick={event => focusInAutomation(event.currentTarget.form?.querySelector<HTMLElement>(selector))}>
          <span aria-hidden="true">{index + 1}</span><b>{value}</b>
        </button>
      ))}
    </div>
  );
}

/**
 * 저장한 연결을 고르는 동안에는 활성 연결을 유지한다. 사용·저장할 때만 데몬에 적용하고
 * 확인한다. 화면은 저장된 키의 유무만 받는다.
 */
const AiConnectionPanel = memo(function AiConnectionPanel(props: {
  client: AutomationPageClient | null;
  state: AiConnectionState;
  busy: AiConnectionAction;
  checks: StoreApi<ConnectionCheck>;
  onDirtyChange: (dirty: boolean) => void;
  check: AutomationAiTestResult | null;
  onRetry: () => void;
  onConfig: (result: AutomationAiConfigResult) => void;
  /** 멈춘 규칙 카드의 "AI 연결"로 왔다 — 저장된 연결을 읽은 뒤 고치는 칸을 펼치고 키 칸에 초점을 둔다. */
  autoEdit?: boolean;
  onAutoEdit?: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { client, state, busy, checks, check, onDirtyChange } = props;
  const setBusy = (action: AiConnectionAction) => checks.setState({ action });
  const config = state.status === "ready" ? state.config : null;
  const endpoints = state.status === "ready" ? state.endpoints : null;
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const selected = endpoints?.find(entry => entry.base_url === selectedUrl) ?? config ?? endpoints?.[0] ?? null;
  const switching = selected !== null && selected.base_url !== config?.base_url;
  const [editing, setEditing] = useState<"edit" | "new" | null>(null);
  const draft = editing === "edit" ? selected : null;
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [{ value: model, manual: manualModel }, setModelField] =
    useState<{ value: string; manual: boolean; autoSelected?: boolean }>({ value: "", manual: false });
  const [apiKey, setApiKey] = useState("");
  const [dropKey, setDropKey] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [note, setNote] = useState<AiNote | null>(null);
  const [invalidSave, setInvalidSave] = useState<{ problem: string } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const errorId = useId();
  /** "AI 연결" 단추가 초점을 둘 주소·키 칸. */
  const urlFieldRef = useRef<HTMLInputElement>(null);
  const keyFieldRef = useRef<HTMLInputElement>(null);
  const [models, setModels] = useState<ModelListState>({ status: "idle" });
  const modelFailureId = useId();
  const focusAfterModelSwitch = useRef(false);
  const focusModelField = useCallback((field: HTMLInputElement | HTMLSelectElement | null) => {
    if (field && focusAfterModelSwitch.current) {
      focusAfterModelSwitch.current = false;
      field.focus();
    }
  }, []);
  const switchModelField = (manual: boolean) => {
    focusAfterModelSwitch.current = true;
    setModelField(current => ({ ...current, manual }));
  };
  /** 마지막으로 부른 (주소·키) — 같은 값으로 다시 부르지 않고, 늦게 온 옛 답은 버린다. */
  const modelsAsked = useRef<string | null>(null);
  const modelsRequest = useRef(0);
  /** 지금 목록을 불러온(부르는 중인) 주소 — 다른 서버로 바꾸면 그 목록은 버린다. */
  const modelsBase = useRef<string | null>(null);
  // 프리셋이나 경로를 바꿔도 입력한 키를 다른 API로 자동 전송하지 않는다.
  const keyAddress = (url: string) => {
    const origin = urlOrigin(url);
    return endpoints && origin ? aiBaseUrl(url) : origin;
  };
  const [typedFor, setTypedFor] = useState<string | null>(null);
  const keyBelongsElsewhere = (url: string, key: string, drop: boolean) =>
    !drop && key.trim() !== "" && typedFor !== null && keyAddress(url) !== typedFor;
  const keyHeld = keyBelongsElsewhere(baseUrl, apiKey, dropKey);
  const changedAddress = !!draft && endpoints !== null && aiBaseUrl(baseUrl) !== draft.base_url;
  const otherSavedEntry = (url: string) => endpoints?.find(entry =>
    entry.base_url === aiBaseUrl(url) && entry.base_url !== draft?.base_url);
  const duplicate = otherSavedEntry(baseUrl);
  const savedKey = draft?.has_key && !changedAddress;
  const keyMoved = endpoints === null && draft?.has_key && !dropKey && apiKey.trim() === "" && originChanged(draft.base_url, baseUrl);
  const keyNoticeId = useId();
  const privacyId = useId();
  const keyNotice = duplicate || keyHeld || keyMoved || changedAddress ? keyNoticeId : undefined;
  const showForm = state.status === "ready" && (editing !== null || selected === null);
  const feedback = note ?? (showForm || switching || !check ? null : {
    ok: check.ok,
    text: check.ok
      ? t("automation.ai.test.ok", { reply: check.message ?? "", seconds: (check.elapsed_ms / 1_000).toFixed(1) })
      : check.message?.trim()
        ? t("automation.ai.test.failed", { message: resultFailureText(check.message, t) })
        : t("automation.ai.test.noDetails"),
  });
  const params: AutomationAiSetParams = {
    base_url: baseUrl.trim(),
    model: model.trim(),
    ...(endpoints !== null ? {
      mode: draft && !changedAddress ? "update" as const : "create" as const,
      label: label.trim(),
    } : {}),
    // 비우면 저장된 키를 그대로 둔다. 지우기를 고르면 키 없이(로컬 서버).
    api_key: dropKey ? "" : apiKey.trim() || null,
  };
  const problem = aiConnectionError(params);
  const fieldProblem = invalidSave && problem === invalidSave.problem ? problem : null;
  const validationProps = (field: "url" | "model" | "key" | "label") => {
    const invalid = fieldProblem === `automation.ai.error.${field}`;
    return {
      "aria-invalid": invalid || undefined,
      "aria-errormessage": invalid ? errorId : undefined,
      "aria-describedby": [
        invalid && errorId,
        field === "model" && models.status === "fail" && modelFailureId,
        (field === "url" || field === "key") && keyNotice,
        field === "key" && privacyId,
      ].filter(Boolean).join(" ") || undefined,
    };
  };
  useEffect(() => {
    if (!invalidSave) return;
    if (fieldProblem) {
      focusInAutomation(panelRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]'));
    } else {
      setInvalidSave(null);
    }
  }, [invalidSave, fieldProblem]);
  const dirty = config !== null && (switching || editing === "new" || (!!draft && (
    baseUrl.trim() !== draft.base_url || model.trim() !== draft.model || apiKey.trim() !== "" || dropKey
    || label.trim() !== (draft.label ?? "")
  )));
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  /** 모델 목록을 처음 상태로 — 늦게 오는 답도 버린다. */
  const resetModels = () => {
    modelsRequest.current += 1;
    modelsAsked.current = null;
    modelsBase.current = null;
    setModels({ status: "idle" });
    // 한 개뿐이라 자동 선택한 모델은 그 목록에만 속한다. 직접 지정한 값은 유지한다.
    setModelField(current => current.autoSelected ? { value: "", manual: false }
      : current.manual ? { ...current, manual: false } : current);
  };

  /** 주소 전체가 목록의 범위다: 같은 서버의 다른 경로도 별도 API일 수 있다. */
  const changeBaseUrl = (url: string) => {
    setBaseUrl(url);
    if (endpoints && aiBaseUrl(url) !== draft?.base_url) setDropKey(false);
    if (modelsBase.current !== null && modelsBase.current !== url.trim()) resetModels();
  };

  /**
   * 입력을 마칠 때 저절로 불러 본다 — 키가 아직 없으면(로컬 서버도, 저장된 키도 아니면)
   * 401만 보일 테니 키를 넣을 때까지 기다린다.
   */
  const autoLoadModels = (url: string, key: string, drop: boolean) => {
    const keyless = drop || isLoopbackUrl(url);
    const typed = !drop && key.trim() !== "";
    if (otherSavedEntry(url)) return;
    if (!typed && !keyless && !(draft?.has_key && (!endpoints || aiBaseUrl(url) === draft.base_url))) return;
    if (keyBelongsElsewhere(url, key, drop)) return;
    void loadModels(url, key, drop);
  };

  /** 이 주소(와 키)에서 고를 수 있는 모델을 불러온다. 저장하지 않는다. */
  const loadModels = async (url: string, key: string, drop: boolean, force = false) => {
    const baseUrl = url.trim();
    if (!client || !/^https?:\/\/\S+$/i.test(baseUrl)) return;
    // 키를 비우면 같은 주소의 저장된 키를 쓴다. 지우기를 고르면 키 없이.
    const apiKey = drop ? "" : key.trim() !== "" ? key.trim() : null;
    const asked = JSON.stringify([baseUrl, apiKey]);
    if (!force && modelsAsked.current === asked) return;
    // 같은 주소와 키로 새로 고칠 때만 마지막으로 받은 선택지를 유지한다.
    const previous = modelsAsked.current === asked ? models.list : undefined;
    const request = ++modelsRequest.current;
    modelsAsked.current = asked;
    modelsBase.current = baseUrl;
    // 입력한 키를 이 서버로 보냈다 — 이제 이 서버의 키다.
    if (apiKey) setTypedFor(keyAddress(baseUrl));
    setModels({ status: "loading", list: previous });
    try {
      const result = await client.automationAiModels({ base_url: baseUrl, api_key: apiKey });
      if (modelsRequest.current !== request) return;
      if (result.ok && result.models.length > 0) {
        setModels({ status: "ok", list: result.models });
        // 한 모델만 있으면 기본값으로 고른다. 이미 직접 입력 중이면 빈 칸도 그대로 둔다.
        setModelField(current => {
          if (current.manual) return current;
          const removed = current.autoSelected && !result.models.includes(current.value);
          if (!removed && current.value.trim() !== "") return current;
          if (result.models.length === 1) return { value: result.models[0], manual: false, autoSelected: true };
          return removed ? { value: "", manual: false } : current;
        });
      } else {
        const message = resultFailureText(result.message, t) || t("automation.ai.models.empty");
        setModels({ status: "fail", message, list: previous });
      }
    } catch (err) {
      if (modelsRequest.current !== request) return;
      setModels({ status: "fail", message: messageOf(err), list: previous });
    }
  };

  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmClear]);

  const resetConnectionDraft = (saved: AutomationAiConfig | null, creating = false) => {
    resetModels();
    setSelectedUrl(saved?.base_url ?? null);
    setLabel(saved?.label ?? "");
    setBaseUrl(saved?.base_url ?? "");
    setModelField({ value: saved?.model ?? "", manual: false });
    setApiKey("");
    setDropKey(false);
    setTypedFor(null);
    setInvalidSave(null);
    setNote(null);
    setConfirmClear(false);
    setEditing(creating ? "new" : saved ? "edit" : null);
  };

  const startEdit = (entry: AutomationAiConfig) => {
    resetConnectionDraft(entry);
    // 저장된 주소(와 키)로 바로 목록을 불러 둔다.
    void loadModels(entry.base_url, "", false);
  };

  useLayoutEffect(() => {
    if (editing === "new") focusInAutomation(urlFieldRef.current);
  }, [editing]);

  // 멈춘 규칙 카드의 "AI 연결"로 왔다: 연결을 읽은 뒤 저장된 연결을 고치는 칸으로 바로 간다 —
  // "AI가 작성"을 다시 누르고 "변경"을 찾지 않아도 키를 고칠 수 있게.
  useEffect(() => {
    if (!props.autoEdit || state.status !== "ready") return;
    if (config !== null && draft?.base_url !== config.base_url) startEdit(config);
    if (!config && selected && !editing) {
      focusInAutomation(panelRef.current?.querySelector<HTMLElement>("#automation-ai-endpoint"));
      props.onAutoEdit?.();
    }
    // autoEdit·연결 상태가 바뀔 때만 본다 — 칸이 바뀐다고 다시 펼치지 않는다.
  }, [props.autoEdit, state.status]);
  // 초점은 칸이 그려진 뒤에(저장된 연결이면 펼친 다음 그린다) — 키 칸에 둔다.
  useEffect(() => {
    if (!props.autoEdit || !showForm || (config && draft?.base_url !== config.base_url)) return;
    focusInAutomation((config === null ? urlFieldRef : keyFieldRef).current);
    props.onAutoEdit?.();
  }, [props.autoEdit, showForm, draft?.base_url]);

  // 저장한 칸이 사라질 때 키보드 초점을 잃지 않는다. 기다리는 동안 다른 곳으로 옮긴 초점은 보존한다.
  const focusResult = useRef(false);
  useLayoutEffect(() => {
    if (!focusResult.current || busy) return;
    focusResult.current = false;
    if (document.activeElement !== document.body && !panelRef.current?.contains(document.activeElement)) return;
    const target = panelRef.current?.querySelector<HTMLElement>(props.check?.ok ? ".automation-ai-note" : ".automation-ai-actions button");
    focusInAutomation(target);
  }, [busy, props.check]);

  const runTest = async (saved: AutomationAiConfig | null) => {
    if (!client || !saved) {
      setBusy(null);
      return;
    }
    focusResult.current = true;
    checks.setState({ action: "test", config: saved, result: null });
    setNote(null);
    setConfirmClear(false);
    try {
      const result = await client.automationAiTest();
      checks.setState({ result, action: null });
    } catch (err) {
      checks.setState({ result: { ok: false, message: messageOf(err), elapsed_ms: 0 }, action: null });
    }
  };

  const apply = async (request: AutomationAiSetParams) => {
    if (!client || busy) return;
    let result: AutomationAiConfigResult;
    setBusy("save");
    setNote(null);
    setConfirmClear(false);
    try {
      result = await client.automationAiSet(request);
      props.onConfig(result);
      resetConnectionDraft(null);
    } catch (err) {
      setNote({ ok: false, text: keyStoreErrorText(err, request.api_key === "" ? "clear" : "save", t) });
      setBusy(null);
      return;
    }
    // 저장한 값으로 바로 불러 본다 — 주소·키·모델이 맞는지 그 자리에서 보인다.
    await runTest(result.config ?? null);
  };

  const save = async () => {
    if (!showForm || busy || keyHeld || duplicate) return;
    if (problem) {
      setNote(null);
      setInvalidSave({ problem });
      return;
    }
    if (params.api_key) setTypedFor(keyAddress(params.base_url));
    await apply(params);
  };

  const clear = async () => {
    if (!client || busy || !selected) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    setBusy("clear");
    setNote(null);
    try {
      const result = endpoints
        ? await client.automationAiClear({ base_url: selected.base_url })
        : await client.automationAiClear();
      props.onConfig(result);
      if (!result.config) checks.setState({ config: null, result: null });
      resetConnectionDraft(null);
    } catch (err) {
      setNote({ ok: false, text: keyStoreErrorText(err, "clear", t) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      ref={panelRef}
      className="automation-ai"
      role="group"
      aria-label={t("automation.ai.title")}
      aria-busy={busy !== null}
      // 연결 상자는 규칙 폼 안에 있다 — 입력 칸의 Enter가 규칙을 만들지 않고 연결을 저장하게.
      onKeyDown={(event) => {
        if (event.key !== "Enter" || isImeKey(event)) return;
        if (!(event.target as HTMLElement).matches("input")) return;
        event.preventDefault();
        void save();
      }}
    >
      <div className="automation-ai-head">
        <strong>{t("automation.ai.title")}</strong>
        {config && !showForm ? (
          <span className="automation-ai-summary">
            {endpoints && <b>{t("automation.ai.active")} · </b>}
            {config.label && `${config.label} · `}
            {t("automation.ai.summary", {
              model: config.model,
              host: endpoints ? config.base_url : aiHost(config.base_url),
              key: t(config.has_key ? "automation.ai.keySaved" : "automation.ai.keyNone"),
            })}
          </span>
        ) : null}
      </div>
      {state.status === "loading" || state.status === "idle" ? (
        <small className="automation-hint">{t("automation.ai.loading")}</small>
      ) : null}
      {state.status === "unsupported" ? (
        <p className="automation-error" role="alert">
          {t("automation.ai.unsupported")}
        </p>
      ) : null}
      {state.status === "error" ? (
        <p className="automation-error" role="alert">
          {t("automation.error.request", { message: state.error })}{" "}
          <button type="button" disabled={!client} onClick={props.onRetry}>{t("automation.ai.retryLoad")}</button>
        </p>
      ) : null}
      {state.status === "ready" && !endpoints && (
        <small className="automation-hint">{t("automation.ai.upgrade")}</small>
      )}
      {endpoints && selected && !showForm ? (
        <>
          <div className="automation-ai-picker">
            <label className="automation-label" htmlFor="automation-ai-endpoint">{t("automation.ai.saved")}</label>
            <select
              id="automation-ai-endpoint"
              value={selected.base_url}
              title={selected.base_url}
              disabled={busy !== null}
              onChange={event => {
                setSelectedUrl(event.target.value);
                setConfirmClear(false);
                setNote(null);
              }}
            >
              {endpoints.map(entry => (
                <option key={entry.base_url} value={entry.base_url}>
                  {[entry.base_url === config?.base_url && t("automation.ai.active"), entry.label, entry.model,
                    entry.base_url, t(entry.has_key ? "automation.ai.keySaved" : "automation.ai.keyNone")].filter(Boolean).join(" · ")}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy !== null} onClick={() => resetConnectionDraft(null, true)}>
              {t("automation.ai.add")}
            </button>
          </div>
          {switching ? (
            <small className="automation-hint automation-ai-selection" role="status">
              {t("automation.ai.useHint", { url: selected.base_url })}
            </small>
          ) : null}
          {confirmClear ? (
            <small className="automation-hint automation-ai-selection" role="alert">
              {t(switching ? "automation.ai.deleteHint" : "automation.ai.deleteActiveHint", { url: selected.base_url })}
            </small>
          ) : null}
        </>
      ) : null}
      {showForm ? (
        <fieldset className="automation-ai-edit" disabled={busy !== null}>
          <small className="automation-hint">{t(config ? "automation.ai.shared" : "automation.ai.needed")}</small>
          {endpoints && (
            <div className="automation-ai-field">
              <label className="automation-label" htmlFor="automation-ai-label">{t("automation.ai.label")}</label>
              <input
                id="automation-ai-label"
                {...validationProps("label")}
                value={label}
                placeholder={t("automation.ai.label.placeholder")}
                maxLength={AUTOMATION_LIMITS.AI_LABEL_MAX_BYTES}
                autoComplete="off"
                onChange={event => setLabel(event.target.value)}
              />
            </div>
          )}
          {/* 주소·키는 상자가 넓으면 나란히 둔다. */}
          <div className="automation-ai-fields">
            <div className="automation-ai-field">
              <label className="automation-label" htmlFor="automation-ai-url">
                {t("automation.ai.url")}
              </label>
              <input
                id="automation-ai-url"
                ref={urlFieldRef}
                {...validationProps("url")}
                value={baseUrl}
                maxLength={AUTOMATION_LIMITS.AI_URL_MAX_BYTES}
                placeholder={t("automation.ai.url.placeholder")}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => changeBaseUrl(event.target.value)}
                onBlur={() => autoLoadModels(baseUrl, apiKey, dropKey)}
              />
              <div className="automation-presets" role="group" aria-label={t("automation.ai.url")}>
                {AI_URL_PRESETS.map(([label, url]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => {
                      changeBaseUrl(url);
                      autoLoadModels(url, apiKey, dropKey);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="automation-ai-field">
              <label className="automation-label" htmlFor="automation-ai-key">
                {t("automation.ai.key")}
              </label>
              <input
                id="automation-ai-key"
                ref={keyFieldRef}
                {...validationProps("key")}
                type="password"
                value={apiKey}
                maxLength={AUTOMATION_LIMITS.AI_KEY_MAX_BYTES}
                placeholder={t(savedKey ? "automation.ai.key.keep" : "automation.ai.key.placeholder")}
                disabled={dropKey}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setApiKey(event.target.value);
                  if (modelsAsked.current !== null) resetModels();
                  setTypedFor(keyAddress(baseUrl));
                }}
                onBlur={() => autoLoadModels(baseUrl, apiKey, dropKey)}
              />
              {keyMoved ? (
                <small id={keyNoticeId} className="automation-hint" role="status">{t("automation.ai.key.moved")}</small>
              ) : null}
              {duplicate ? (
                <small id={keyNoticeId} className="automation-hint" role="status">
                  {t("automation.ai.duplicate")}{" "}
                  <button type="button" className="automation-link" onClick={() => {
                    resetConnectionDraft(null);
                    setSelectedUrl(duplicate.base_url);
                  }}>{t("automation.ai.pickSaved")}</button>
                </small>
              ) : changedAddress && !keyHeld ? (
                <small id={keyNoticeId} className="automation-hint" role="status">{t("automation.ai.newAddress")}</small>
              ) : null}
              {savedKey ? (
                <label className="automation-check">
                  <input
                    type="checkbox"
                    checked={dropKey}
                    onChange={(event) => {
                      const remove = event.target.checked;
                      setDropKey(remove);
                      setApiKey("");
                      setTypedFor(null);
                      resetModels();
                      autoLoadModels(baseUrl, "", remove);
                    }}
                  />
                  {t("automation.ai.key.drop")}
                </label>
              ) : null}
            </div>
          </div>
          <div className="automation-ai-model-head">
            <label className="automation-label" htmlFor="automation-ai-model">
              {t("automation.ai.model")}
            </label>
            <small role="status" className={models.status === "ok" ? "automation-hint" : "automation-step-status"}>
              {models.status === "loading" ? t("automation.ai.models.loading")
                : models.status === "ok" ? t("automation.ai.models.count", { count: models.list.length }) : null}
            </small>
            <button
              type="button"
              disabled={!client || !!duplicate || models.status === "loading" || !/^https?:\/\/\S+$/i.test(baseUrl.trim())}
              aria-describedby={keyHeld ? keyNoticeId : models.status === "fail" ? modelFailureId : undefined}
              onClick={() => void loadModels(baseUrl, apiKey, dropKey, true)}
            >
              {models.status === "loading" ? t("automation.ai.models.loading") : t("automation.ai.models.load")}
            </button>
          </div>
          {models.list && !manualModel ? (
            <select
              id="automation-ai-model"
              ref={focusModelField}
              {...validationProps("model")}
              value={model.trim() === "" ? "" : model}
              onChange={(event) => {
                if (event.target.value === MANUAL_MODEL) {
                  switchModelField(true);
                  return;
                }
                setModelField({ value: event.target.value, manual: false });
              }}
            >
              <option value="" disabled>
                {t("automation.ai.models.choose")}
              </option>
              {model.trim() !== "" && !models.list.includes(model) ? (
                <option value={model}>{t("automation.ai.models.notListed", { model })}</option>
              ) : null}
              {models.list.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
              <option value={MANUAL_MODEL}>{t("automation.ai.models.manual")}</option>
            </select>
          ) : (
            <input
              id="automation-ai-model"
              ref={focusModelField}
              {...validationProps("model")}
              value={model}
              maxLength={AUTOMATION_LIMITS.AI_MODEL_MAX_BYTES}
              placeholder={t("automation.ai.model.placeholder")}
              spellCheck={false}
              autoComplete="off"
              onFocus={() => setModelField(current => current.manual ? current : { ...current, manual: true })}
              onChange={(event) => setModelField({ value: event.target.value, manual: true })}
            />
          )}
          {models.list && manualModel ? (
            <button type="button" className="automation-link" onClick={() => switchModelField(false)}>
              {t("automation.ai.models.fromList")}
            </button>
          ) : null}
          {!duplicate && (keyHeld || models.status === "idle") ? (
            <small id={keyHeld ? keyNoticeId : undefined} className="automation-hint" role={keyHeld ? "status" : undefined}>
              {t(keyHeld ? "automation.ai.models.keyElsewhere" : "automation.ai.models.hint")}
            </small>
          ) : null}
          {models.status === "fail" ? (
            <small id={modelFailureId} className="automation-hint automation-ai-models-fail" role="alert">
              {t("automation.ai.models.failed", { message: models.message })}
              {models.list && <> {t("automation.ai.models.previous")}</>}
            </small>
          ) : null}
          <small id={privacyId} className="automation-hint">{t("automation.ai.privacy")}</small>
          <div className="automation-ai-actions">
            {selected !== null ? (
              <button type="button" disabled={busy !== null} onClick={() => resetConnectionDraft(null)}>
                {t("automation.form.cancel")}
              </button>
            ) : null}
            <button type="button" className="primary" disabled={busy !== null || !client || keyHeld || !!duplicate}
              aria-describedby={keyNotice ? `${keyNotice} ${privacyId}` : privacyId}
              onMouseDown={(event) => event.preventDefault()} onClick={() => void save()}>
              {busy === "save" ? t("automation.ai.saving") : t("automation.ai.save")}
            </button>
          </div>
        </fieldset>
      ) : null}
      {state.status === "ready" && selected !== null && !showForm ? (
        <div className="automation-ai-actions">
          {switching ? (
            <button type="button" className="primary" disabled={busy !== null || !client}
              onClick={() => void apply({ mode: "select", base_url: selected.base_url, model: selected.model })}>
              {busy === "save" ? t("automation.ai.applyingChanges") : t("automation.ai.use")}
            </button>
          ) : (
            <button type="button" disabled={busy !== null || !client} onClick={() => void runTest(config)}>
              {busy === "test" ? t("automation.ai.testing") : t("automation.ai.test")}
            </button>
          )}
          <button type="button" disabled={busy !== null} onClick={() => startEdit(selected)}>
            {t("automation.ai.edit")}
          </button>
          {endpoints && (
            <button type="button" disabled={busy !== null || !client} onClick={props.onRetry}>
              {t("automation.ai.refresh")}
            </button>
          )}
          <button
            type="button"
            className={confirmClear ? "danger" : undefined}
            disabled={busy !== null || !client}
            // 규칙 삭제와 같다 — 확인은 문구를 보고 다시 누른 새로운 누름이어야 한다. 두 번 누르기의 이어지는
            // 누름(detail이 2 이상)과 Enter를 길게 누른 반복(keydown 반복)은 받지 않는다.
            onClick={event => {
              if (event.detail > 1) return;
              void clear();
            }}
            onKeyDown={event => {
              if (event.repeat) event.preventDefault();
            }}
          >
            {confirmClear ? t("automation.ai.clearConfirm") : t("automation.ai.clear")}
          </button>
        </div>
      ) : null}
      {busy === "test" && showForm ? <small className="automation-hint">{t("automation.ai.testing")}</small> : null}
      {fieldProblem ? <p id={errorId} className="automation-ai-note fail" role="alert">{t(fieldProblem)}</p> : null}
      {feedback ? (
        <p tabIndex={-1} className={feedback.ok ? "automation-ai-note ok" : "automation-ai-note fail"} role={feedback.ok ? "status" : "alert"}>
          {feedback.text}
        </p>
      ) : null}
    </div>
  );
});

function DurationInput(props: {
  id: string;
  label: string;
  value: string;
  unit: DurationUnit;
  onValue: (value: string) => void;
  onUnit: (unit: DurationUnit) => void;
  inputProps?: InputHTMLAttributes<HTMLInputElement>;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="automation-duration">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        {...props.inputProps}
        id={props.id}
        type="number"
        min={1}
        step="any"
        inputMode="decimal"
        value={props.value}
        onChange={(event) => props.onValue(event.target.value)}
      />
      <label className="automation-unit-label" htmlFor={props.id + "-unit"}>{props.label} · {t("automation.form.unit")}</label>
      <select
        id={props.id + "-unit"}
        value={props.unit}
        onChange={(event) => props.onUnit(event.target.value as DurationUnit)}
      >
        <option value="s">{t("automation.form.unit.s")}</option>
        <option value="m">{t("automation.form.unit.m")}</option>
        <option value="h">{t("automation.form.unit.h")}</option>
      </select>
    </div>
  );
}

// WebKit에서 조합을 끝낸 키는 isComposing이 이미 false여도 229로 전달될 수 있다.
function isImeKey(event: ReactKeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

function AutomationSearchField(props: {
  inputRef?: RefObject<HTMLInputElement>;
  label: string;
  clearLabel: string;
  query: string;
  onChange: (query: string) => void;
  describedBy?: string;
  controlsId?: string;
}): JSX.Element {
  const localRef = useRef<HTMLInputElement>(null);
  const searchRef = props.inputRef ?? localRef;
  const clear = () => {
    props.onChange("");
    searchRef.current?.focus();
  };
  return (
    <div className="automation-search" onKeyDown={event => {
      if (event.defaultPrevented || isImeKey(event)) return;
      if (event.key === "Enter" && event.target === searchRef.current) event.preventDefault();
      if (event.key === "Escape" && props.query !== "") {
        if (event.ctrlKey || event.metaKey || event.altKey) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) clear();
      }
    }}>
      <input
        type="search"
        ref={searchRef}
        value={props.query}
        aria-label={props.label}
        aria-describedby={props.describedBy}
        aria-controls={props.controlsId}
        aria-keyshortcuts="Escape"
        placeholder={props.label}
        onChange={event => props.onChange(event.target.value)}
      />
      {props.query !== "" && (
        <button type="button" onClick={clear}>{props.clearLabel}</button>
      )}
    </div>
  );
}

function TerminalPicker(props: {
  live: readonly LiveTerminal[];
  selected: readonly string[];
  homeDir: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  onChange: (sessionIds: string[]) => void;
}): JSX.Element {
  const { t } = useI18n();
  const query = props.query.trim().toLowerCase();
  const [showSelected, setSelectedOnly] = useState(false);
  const selected = useMemo(() => new Set(props.selected), [props.selected]);
  const selectedOnly = showSelected && selected.size > 0 && props.live.length > 1;
  useEffect(() => {
    if (showSelected && !selectedOnly) setSelectedOnly(false);
  }, [showSelected, selectedOnly]);
  const selectionToggle = useRef<HTMLButtonElement>(null);
  const visible = useMemo(() => {
    if (selectedOnly) return props.live.filter(item => selected.has(item.sessionId));
    if (!query) return props.live;
    const terms = query.split(/\s+/);
    return props.live.filter(item => {
      const agent = item.agent ? agentDisplayName(item.agent) : "";
      const path = item.cwd ? abbreviateHome(item.cwd, props.homeDir) : "";
      const text = [item.tabName, item.title, item.agent, agent, item.cwd, path].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [query, props.live, props.homeDir, selectedOnly, selected]);
  const groups = useMemo(() => groupByTab(visible, props.live), [visible, props.live]);
  const labels = useMemo(() => terminalLabels(props.live), [props.live]);
  const hiddenSelected = useMemo(() => {
    if (!query) return 0;
    const hidden = new Set(selected);
    for (const item of visible) hidden.delete(item.sessionId);
    return hidden.size;
  }, [query, selected, visible]);
  if (props.live.length === 0) {
    return <p className="automation-empty">{t("automation.form.target.none")}</p>;
  }
  // 선택이 비면 토글도 단추도 비활성화라 초점을 받지 못한다 — 브라우저는 그 초점을 body로 떨어뜨린다. 다시 그린
  // 목록의 첫 터미널로, 목록이 비면 검색 칸으로 간다(그린 뒤에야 그 요소가 있다).
  const focusFirstTerminal = () => requestAnimationFrame(() => {
    const field = selectionToggle.current?.closest("fieldset");
    (field?.querySelector<HTMLInputElement>(".automation-picker-item input") ?? field?.querySelector<HTMLInputElement>("input[type='search']"))
      ?.focus({ preventScroll: true });
  });
  const toggle = (sessionId: string, on: boolean) => {
    const rest = props.selected.filter((id) => id !== sessionId);
    if (selectedOnly && !on) {
      // 체크를 끄면 그 줄이 사라진다. 마지막 항목을 해제하면 검색 결과로 돌아간다.
      if (rest.length) selectionToggle.current?.focus({ preventScroll: true });
      else {
        setSelectedOnly(false);
        focusFirstTerminal();
      }
    }
    props.onChange(on ? [...rest, sessionId] : rest);
  };
  return (
    <>
      {props.live.length > 1 && (
        <div className="automation-selection">
          <span>{t("automation.plan.selected", { n: selected.size, total: props.live.length })}</span>
          <button type="button" ref={selectionToggle} aria-pressed={selectedOnly}
            disabled={!selected.size} aria-disabled={!selected.size || undefined}
            onClick={() => { if (selected.size) setSelectedOnly(!selectedOnly); }}>
            {t("automation.plan.selectedOnly")}
          </button>
          <button type="button" disabled={!selected.size} onClick={() => {
            // 이 단추도 선택이 비면 비활성화라 초점을 못 받는다.
            focusFirstTerminal();
            setSelectedOnly(false);
            props.onChange([]);
          }}>{t("automation.plan.clearSelection")}</button>
        </div>
      )}
      {!selectedOnly && (props.live.length > 1 || props.query !== "") && (
        <AutomationSearchField
          label={t("automation.form.target.search")}
          clearLabel={t("automation.form.target.clearSearch")}
          query={props.query}
          onChange={props.onQueryChange}
        />
      )}
      {!selectedOnly && query && (
        <small className="automation-hint" role="status">
          {t("automation.form.target.searchCount", { matches: visible.length, selected: selected.size })}
          {hiddenSelected > 0 && " · " + t("automation.form.target.hiddenSelected", { n: hiddenSelected })}
        </small>
      )}
      {groups.length > 0 && (
        <div className="automation-picker">
          {groups.map((group) => (
            <div key={group.tabId} className="automation-picker-group">
              <div className="automation-picker-head">
                <span className="automation-picker-tab">{group.tabName}</span>
                {!selectedOnly && group.items.length > 1 && (
                  <button
                    type="button"
                    aria-label={`${t(query ? "automation.form.target.selectMatches" : "automation.form.target.selectTab")} · ${group.tabName}`}
                    onClick={() => {
                      const ids = group.items.map((item) => item.sessionId);
                      props.onChange([...new Set([...props.selected, ...ids])]);
                    }}
                  >
                    {t(query ? "automation.form.target.selectMatches" : "automation.form.target.selectTab")}
                  </button>
                )}
              </div>
              {group.items.map((item) => (
                <label key={item.leafId} className="automation-picker-item" title={item.cwd ?? undefined}>
                  <input
                    type="checkbox"
                    aria-label={labels.get(item.sessionId) ?? item.title}
                    checked={selected.has(item.sessionId)}
                    onChange={(event) => toggle(item.sessionId, event.target.checked)}
                  />
                  <span className="automation-picker-title" title={labels.get(item.sessionId) ?? item.title}>
                    {labels.get(item.sessionId) ?? item.title}
                  </span>
                  {item.agent && <span className="automation-picker-agent">{agentDisplayName(item.agent)}</span>}
                  {item.cwd && (
                    <span className="automation-picker-cwd" title={item.cwd}>
                      {abbreviateHome(item.cwd, props.homeDir)}
                    </span>
                  )}
                </label>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * 4. 한도 전환 — 규칙의 AI 터미널이 한도에 걸리면 다른 CLI가 목표와 최근 기록을 받아 한 번 이어간다.
 * 고르는 것은 이 규칙의 예약이고, 모델·추론 강도는 모든 전환이 같이 쓰는 기본값이다.
 */
function HandoffSection({ value, sources, ruleId, blocked, busy, labelFor, onChange }: {
  value: AutomationFormState["handoffChoice"];
  sources: HandoffSource[];
  ruleId: string | null;
  /** 고를 수 없는 까닭(AI가 쓰지 않는 규칙·멈춘 규칙). */
  blocked: string | null;
  busy: boolean;
  labelFor: (sessionId: string) => string;
  onChange: (choice: AutomationFormState["handoffChoice"]) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [choices, setChoices] = useState<HandoffCandidate[] | null>(null);
  const [opened, setOpened] = useState(Boolean(value));
  const [expanded, setExpanded] = useState(!blocked || Boolean(value));
  useEffect(() => {
    if (!blocked || value) setExpanded(true);
  }, [blocked, value]);
  const switchAt = usePreferences(s => s.handoffSwitchPercent);
  const models = usePreferences(s => s.handoffModels);
  const setSwitchAt = usePreferences(s => s.setHandoffSwitchPercent);
  const handoffRows = useHandoffRules(s => s.rules);
  const { reserved, pending, conflict } = useMemo(() => {
    const rows = Object.values(handoffRows);
    return {
      reserved: rows.filter(row => ruleId !== null && row.automation_rule_id === ruleId && row.status === "armed"),
      ...handoffAvailability(sources, rows, ruleId),
    };
  }, [sources, handoffRows, ruleId]);
  // The list is a preview. Saving rechecks availability before creating the rule.
  useEffect(() => {
    if (!opened) return;
    let active = true;
    handoffCandidates(null).then(rows => { if (active) setChoices(rows); })
      .catch(() => { if (active) setChoices(null); });
    return () => { active = false; };
  }, [opened]);
  function preview(choice: Exclude<typeof value, "">): string {
    if (!sources.length) return t("automation.handoff.noSources");
    if (conflict) return t("automation.handoff.conflict", { terminal: labelFor(conflict.sessionId) });
    if (!pending.length) return t("automation.handoff.alreadyReserved");
    const routes = new Set<string>();
    if (choices) {
      // 모델을 바꿀 때마다 CLI를 다시 탐지하지 않고 조회한 사용량으로 전환 가능 여부를 계산한다.
      const candidates = choices.map(candidate => {
        const selection = models[candidate.provider] ?? CLI_MODEL_DEFAULT;
        return selection.model === candidate.selection.model ? candidate : withHandoffModel(candidate, selection);
      });
      for (const source of pending) {
        const target = chooseHandoff(candidates, source, choice);
        routes.add(`${agentDisplayName(source.agent)} → ${target ? handoffTargetName(target.provider) : t("automation.handoff.noneAvailable")}`);
      }
    }
    return [t("automation.handoff.scope"), ...routes].join(" · ");
  }
  return (
    <fieldset className="automation-field automation-basic-field">
      <legend><span className="automation-section-number" aria-hidden="true">4</span>{t("automation.handoff.onLimit")}</legend>
      <small className="automation-hint">{t("automation.handoff.help")}</small>
      {blocked ? <small className="automation-hint">{blocked}</small> : null}
      <details className="automation-handoff-details" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>{t("automation.handoff.configure")}</summary>
        <div className="automation-handoff-fields">
        <label className="automation-label" htmlFor="automation-handoff">{t("automation.handoff.target")}</label>
        <select id="automation-handoff" value={value} disabled={busy || blocked !== null} onFocus={() => setOpened(true)}
          onChange={event => { setOpened(true); setExpanded(true); onChange(event.target.value as AutomationFormState["handoffChoice"]); }}>
          <option value="">{t("automation.handoff.off")}</option>
          <option value="auto">{t("automation.handoff.auto")}</option>
          {HANDOFF_TARGET_AGENTS.filter(agent => agent === value || !choices || choices.some(c => c.kind === agent))
            .map(agent => <option key={agent} value={agent}>{agentDisplayName(agent)}</option>)}
        </select>
        {!blocked && value ? <small className="automation-hint" role="status">
          {preview(value)}
        </small> : null}
        <label className="automation-label" htmlFor="automation-handoff-percent">{t("automation.handoff.switchAt")}</label>
        <input id="automation-handoff-percent" type="number" min={0} max={100} step={1} value={switchAt}
          onChange={event => setSwitchAt(Number(event.target.value))} />
        <small className="automation-hint">{t("automation.handoff.switchAtHint")}</small>
        <HandoffModelSettings />
        </div>
      </details>
      {reserved.length ? <small className="automation-hint">
        {t("automation.handoff.current", {
          list: reserved.map(row => `${labelFor(row.source_id)} → ${handoffTargetName(row.provider)}`).join(", "),
        })}
      </small> : null}
    </fieldset>
  );
}

type InterruptionDecision = (ruleId: string, sessionId: string, revision: string, token: string, resume: boolean) => void;

function interruptionToken(state: AutomationTargetState) {
  return state.phase === "paused" && !state.in_flight && !state.review_status &&
    (state.reason_code === "ai-focus-changed" || state.reason_code === "ai-input-changed" ||
      state.reason_code === "ai-input-cancelled") ? state.review_id : undefined;
}

function isPendingReview(state: AutomationTargetState): boolean {
  return state.phase === "paused" && state.reason_code === "ai-approval" && state.review_status === "pending"
    && state.pending_text != null && !state.in_flight;
}

function isPartialRecovery(state: AutomationTargetState): boolean {
  return state.phase === "paused" && state.reason_code === "left-unsent" && state.review_status === "partial"
    && state.pending_text != null && !state.in_flight;
}

/**
 * 데몬이 쓴 초안이 검토를 기다리는 대상인가 — 대상 행의 `data-draft-ready`와 같은 조건이다.
 * 승인 대기(ai-approval)와 달리 규칙이 멈춰 있어야 하고, 그래서 머리글 수에서도 따로 센다.
 */
function isDraftReady(rule: AutomationRule, target: AutomationTargetState): boolean {
  return rule.status !== "ended" && !!rule.spec.writer && target.phase === "paused" && target.reason_code === "cli-draft";
}

type ReviewInput = (ruleId: string, sessionId: string, reviewId: string, action: "approve" | "reject",
  submit: boolean, feedback?: AutomationFeedback, riskConfirmed?: boolean) => Promise<void>;

function RuleCallBudget({ remaining, limit }: NonNullable<AutomationRuleSnapshot["call_budget"]>) {
  const { t } = useI18n();
  const label = t("automation.budget.remaining", { remaining, limit });
  return (
    <details className="automation-call-budget" data-low={remaining * 10 <= limit || undefined}>
      <summary>
        <span role="meter" aria-label={t("automation.budget.label")} aria-valuetext={label}
          aria-valuemin={0} aria-valuemax={limit} aria-valuenow={remaining}
          style={{ backgroundSize: `${remaining / limit * 100}% 100%` }}>
          {label}
        </span>
      </summary>
      <p>{t("automation.budget.hint", { limit })}</p>
    </details>
  );
}

type RuleJump = {
  ruleId: string;
  sessionId: string;
  kind: "pending-review" | "partial-recovery" | "commit-review" | "draft-ready";
};
type RuleJumpRequest = RuleJump & { trigger: HTMLButtonElement };

const RuleCard = memo(function RuleCard(props: {
  expanded: boolean | undefined;
  onExpand: (id: string, open: boolean) => void;
  attentionCount: number;
  location: RuleLocation | null;
  onLocated: () => void;
  jump: RuleJumpRequest | null;
  onJumpDone: (trigger: HTMLButtonElement, body?: HTMLElement | null) => void;
  client: AutomationPageClient | null;
  searchRef: RefObject<HTMLInputElement>;
  leafBySession: ReadonlyMap<string, string>;
  rule: AutomationRuleSnapshot;
  processing?: ReadonlyMap<string, AutomationRule | null>;
  editing: boolean;
  /** 화면을 연 터미널을 보는 규칙 — 표시하고 처음 한 번 보이는 곳으로 스크롤한다. */
  current: boolean;
  justCreated: boolean;
  virtualPosition?: number;
  virtualSetSize?: number;
  confirmingDelete: boolean;
  canResume: boolean;
  verifying: boolean;
  scopeChanged: boolean;
  pendingExecution: boolean;
  executionBlocked: boolean;
  blockedSessions?: ReadonlySet<string>;
  canFireNow: boolean;
  recoveryId?: string;
  onCheckFire: () => Promise<void>;
  onPauseForReview: (ruleId: string, revision: string) => void;
  onResolveEdit: (ruleId: string, sessionId: string, revision: string, apply: boolean) => Promise<void>;
  onInterruption: InterruptionDecision;
  /** 요청이 진행 중이다 — 다시·지금 보내기·삭제는 다시 눌리지 않는다. */
  busy: boolean;
  /** 멈춤은 실행 응답을 기다리지 않는다. */
  stopBusy: boolean;
  /** 이 규칙의 마지막 요청이 실패한 까닭 — 누른 버튼 바로 아래에 보인다(보조 기술은 alert로 읽는다). */
  error: string | null;
  labelFor: (sessionId: string) => string;
  onAction: (ruleId: string, action: AutomationAction) => void;
  onRegenerate: (ruleId: string, sessionId: string, reviewId?: string) => void;
  onRetryAiTarget: (ruleId: string, sessionId: string) => void;
  /** 받지 않은 터미널만 보낸다 — 이 액션을 모르는 이전 데몬이면 "unsupported". */
  onFireUnreceived: (rule: AutomationRule) => Promise<"sent" | "unsupported" | "skipped">;
  onReview: ReviewInput;
  onUndo: (ruleId: string, sessionId: string, reviewId: string) => void;
  onQuickHandoff?: (rule: AutomationRule) => void;
  onOpenForm?: (rule: AutomationRule, mode: "edit" | "copy", opener: HTMLButtonElement, fixConnection?: boolean) => void;
  onDelete: (rule: AutomationRule) => void;
}): JSX.Element {
  const { t, language } = useI18n();
  const { rule, searchRef, current, jump, onJumpDone } = props;
  const budget = rule.spec.writer && rule.status !== "ended" ? rule.call_budget : undefined;
  // Approval and recovery targets retain their own reasons. Only older snapshots
  // need a history lookup, since that event can be cleared or fall off the page.
  const legacyBudgetPause = useAutomationStore(s => !budget && rule.status === "paused" && !!rule.spec.writer
    && s.history.some(event => event.rule_id === rule.rule_id && event.session_id == null
      && event.change === "paused" && event.reason_code === "ai-budget" && event.at_ms >= rule.updated_at_ms));
  const showBudgetPause = rule.status === "paused" && (budget?.remaining === 0 || legacyBudgetPause)
    && !rule.targets.some(target => target.reason_code === "ai-budget");
  const cardRef = useRef<HTMLLIElement | null>(null);
  const statusRef = useRef<HTMLOutputElement>(null);
  const statusId = useId();
  useLayoutEffect(() => {
    const status = statusRef.current;
    if (status && document.activeElement === status) scrollInAutomation(status);
  }, [rule.status, props.error, props.busy]);
  // 멈춤과 재개가 서로 바뀌는 순간 두 번째 Enter가 반대 동작을 실행하지 않게 한다.
  const changeRunning = (action: "pause" | "resume") => {
    statusRef.current?.focus({ preventScroll: true });
    props.onAction(rule.rule_id, action);
  };
  // React가 카드를 떼기 전에 확인해야 그 안에 있던 초점을 찾을 수 있다.
  const attachCard = useCallback((node: HTMLLIElement | null) => {
    if (node === null && cardRef.current?.contains(document.activeElement)) searchRef.current?.focus();
    cardRef.current = node;
  }, [searchRef]);
  useEffect(() => {
    // 처음 열 때만 규칙을 찾아간다. 승인 뒤 다른 규칙이 우선이 돼도 작업 중인 초점을 가리지 않는다.
    const card = cardRef.current;
    if (!current || !card || (document.activeElement !== document.body && document.activeElement?.id !== "automation-title")) return;
    const body = card.closest(".automation-body");
    if (body && card.offsetHeight > body.clientHeight) scrollInAutomation(card);
    else card.scrollIntoView({ block: "nearest" });
  }, [current]);
  const spec = rule.spec;
  // 종료 시각의 표기는 날짜가 바뀔 때, 재개 가능 여부는 기한을 넘겼을 때만 바뀐다.
  const end = spec.end_at_ms;
  useSyncExternalStore(end == null ? noSubscription : subscribeSecond,
    () => end == null ? null : new Date().toDateString() + (Date.now() >= end), () => null);
  const now = Date.now();
  const canResume = props.canResume && (end == null || end > now);
  const compose = !specFullAccess(spec) && spec.protected && spec.writer;
  const manual = spec.trigger.kind === "manual_context";
  const mayAuto = !manual && !specFullAccess(spec) && (spec.writer?.policy?.safety?.low === "auto" ||
    (!!spec.writer?.policy && new Set(rule.targets.map(row => row.config_version)).size > 1));
  const firstDraft = !manual && !mayAuto && props.justCreated && !!compose && rule.status === "active" && props.canFireNow
    && rule.targets.every(target => !target.review_status && target.fires === 0 && target.phase === "watching");
  // 사용자가 직접 요청한 새 지시만 따라간다. 다른 곳으로 이동했거나 기존 대기가 있으면 가로채지 않는다.
  const followDraft = useRef(false);
  // 한 글 규칙에 아직 받지 않은 터미널이 있으면 전체 실행은 받은 터미널에 같은 글을 다시 준다. 먼저 받지 않은
  // 터미널만 보내고, 이 액션을 모르는 이전 데몬에서만 먼저 알리고 한 번 더 눌러야 전체를 보낸다(삭제 확인과
  // 같은 시간). 받지 못한 상태가 풀리면 확인도 풀린다.
  const risk = manual ? null : repeatSendRisk(rule);
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const unreceived = risk === "repeat" && !confirmRepeat;
  // 이전 데몬은 첫 누름을 곧바로 거절하므로 단추가 그 자리에서 "그래도 보내기"로 바뀐다. 이어지는 누름(두 번
  // 누르기·Enter를 길게 누르기)은 안내를 읽은 누름이 아니니 전체 실행으로 넘기지 않는다.
  const confirmArmedAt = useRef(0);
  const confirmationTargets = rule.targets.filter(canFireTargetNow).map(target =>
    `${target.session_id}:${target.fires > 0 && !canRetryAiTarget(target) ? "repeat" : "new"}`,
  ).sort().join("\0");
  useEffect(() => {
    // 대상이나 받은 상태가 바뀌면 이전 확인은 만료한다.
    setConfirmRepeat(false);
  }, [risk, confirmationTargets]);
  useEffect(() => {
    if (!confirmRepeat) return;
    const timer = setTimeout(() => setConfirmRepeat(false), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmRepeat]);
  const fireNow = () => {
    if (unreceived) {
      void props.onFireUnreceived(rule).then(outcome => {
        if (outcome !== "unsupported") return;
        confirmArmedAt.current = Date.now();
        setConfirmRepeat(true);
      });
      return;
    }
    if (confirmRepeat && Date.now() - confirmArmedAt.current < REPEAT_CONFIRM_MIN_MS) return;
    setConfirmRepeat(false);
    if (spec.writer) {
      // 직접 전송도 요청 직후 버튼이 비활성화된다. Esc와 Tab이 같은 카드에서 이어지게 한다.
      followDraft.current = !!compose && !rule.targets.some(isPendingReview);
      if (followDraft.current) props.onExpand(rule.rule_id, true);
      statusRef.current?.focus({ preventScroll: true });
    }
    props.onAction(rule.rule_id, "fire_now");
  };
  useLayoutEffect(() => {
    if (!followDraft.current || props.busy) return;
    const draft = cardRef.current?.querySelector<HTMLElement>("[data-pending-review]");
    if (draft && document.activeElement === statusRef.current) {
      focusInAutomation(draft);
    }
    if (draft || props.error || rule.status !== "active") followDraft.current = false;
  }, [rule, props.busy, props.error]);
  const fireLabel = t(!specFullAccess(spec) && spec.writer?.policy?.safety?.low === "auto" ? "automation.safe.run" : compose ? "automation.list.composeNow" : "automation.list.fireNow");
  const fireText = confirmRepeat ? t("automation.list.fireAnyway")
    : unreceived ? t("automation.list.fireUnreceived") : fireLabel;
  const title = ruleTitle(spec, t);
  const actionLabel = (action: string) => `${action} · ${title}`;
  const goalWarningId = useId();
  const redactedGoal = isRedactedGoal(spec.writer?.goal);
  const editLabel = t(redactedGoal ? "automation.list.editGoal" : "automation.list.edit");
  const editButton = (
    <button type="button" disabled={!props.onOpenForm} aria-label={actionLabel(editLabel)}
      aria-describedby={redactedGoal ? goalWarningId : undefined}
      onClick={e => props.onOpenForm?.(rule, "edit", e.currentTarget)}>
      {editLabel}
    </button>
  );
  const recoveryHintId = useId();
  const [checkingFire, setCheckingFire] = useState(false);
  const revision = rule.rule_revision;
  const recoveryId = props.recoveryId;
  const outcome = recoveryId ? fireOutcome(rule.targets, recoveryId) : null;
  const scopeHintId = useId();
  const overlap = props.blockedSessions && rule.targets.some(target =>
    canFireTargetNow(target) && props.blockedSessions?.has(target.session_id));
  const scopeHint = overlap ? t("automation.list.overlapWait")
    : risk === "partial" ? t("automation.list.checkPartial")
    : risk === "failed" ? t("automation.list.retryOnly", { retry: t("automation.target.retry") })
    : risk === "processing" ? t("automation.list.waitForTargets")
    : risk === "repeat" ? t(unreceived ? "automation.list.unreceivedHint" : "automation.list.repeatWarning")
    : props.scopeChanged && rule.status === "active" ? t("automation.list.unsavedScope")
    : mayAuto && rule.status === "active" ? t("automation.safe.runHint") : null;
  const hasCommit = rule.targets.some(target => target.progress?.commit);
  const [resultsOpen, setResultsOpen] = useState(hasCommit);
  const { location, onLocated } = props;
  useLayoutEffect(() => {
    if (!location) return;
    if (location.destination === "target" && rule.status === "ended" && !resultsOpen) {
      setResultsOpen(true);
      return;
    }
    const destination = location.destination === "target"
      ? document.getElementById(`automation-target-${location.ruleId}-${location.sessionId}`)
      : location.destination === "card" ? cardRef.current : statusRef.current;
    focusInAutomation(destination ?? statusRef.current);
    onLocated();
  }, [location, onLocated, resultsOpen, rule.status]);
  useLayoutEffect(() => {
    if (!jump) return;
    if (jump.kind === "commit-review" && rule.status === "ended" && hasCommit && !resultsOpen) {
      setResultsOpen(true);
      return;
    }
    // Enter가 승인·전송·복사로 이어지지 않도록 요청한 행의 본문에만 초점을 둔다.
    const row = document.getElementById(`automation-target-${jump.ruleId}-${jump.sessionId}`);
    const marker = `[data-${jump.kind}]`;
    const body = row && cardRef.current?.contains(row)
      ? row.matches(marker) ? row : row.querySelector<HTMLElement>(marker)
      : null;
    focusInAutomation(body);
    onJumpDone(jump.trigger, body);
  }, [jump, onJumpDone, rule.status, hasCommit, resultsOpen]);
  const target =
    spec.target.kind === "all"
      ? t("automation.list.targetsAll")
      : spec.target.session_ids.length === 1
        ? props.labelFor(spec.target.session_ids[0])
        : t("automation.list.targetsCount", { n: spec.target.session_ids.length });
  const agents =
    spec.agents == null
      ? null
      : spec.agents.length === 0
        ? t("automation.list.agentsAnyAi")
        : t("automation.list.agentsOnly", { names: spec.agents.map((agent) => agentDisplayName(agent)).join(", ") });
  const fullText = outgoingFullText(spec);
  const submitMark = (spec.submit || specFullAccess(spec)) && (spec.text !== "" || spec.steps != null || spec.writer != null) ? " ⏎" : null;
  const trigger = triggerSummary(spec.trigger, t);
  // 이름이 없어도 복구 위치를 읽을 때 작성 목표나 보낼 문장을 반복하지 않는다.
  const ruleLabel = spec.name.trim() || trigger;
  const meta = [
    trigger,
    spec.priority != null && spec.priority !== 0 ? t("automation.list.priority", { value: spec.priority }) : null,
    target,
    agents,
    t(specFullAccess(spec) ? "automation.protection.fullAccess"
      : spec.protected === true ? "automation.protection.on" : "automation.protection.off"),
    spec.writer?.policy ? [t("automation.ver.title"), auditText(spec.writer.policy.model),
      t(`automation.ver.value.${spec.writer.policy.threshold}`)].join(" · ") : null,
    spec.writer?.policy?.safety ? policySummary(spec.writer.policy.safety, t) : null,
    spec.stop_phrase ? t("automation.list.stopPhrase", { phrase: spec.stop_phrase }) : null,
    spec.writer?.continuous ? t("automation.form.continuous") : null,
    specCommitsEnabled(spec)
      ? t(specFullAccess(spec) ? "automation.ver.field.delegateCommits" : "automation.ver.field.suggestCommits") : null,
    !spec.writer?.continuous && spec.max_fires != null ? t("automation.list.maxFires", { n: spec.max_fires }) : null,
    spec.stall_limit != null ? t("automation.list.stallLimit", { n: spec.stall_limit }) : null,
    spec.end_at_ms != null ? t("automation.list.endAt", { time: endTimeText(spec.end_at_ms, now, language) }) : null,
  ].filter((part): part is string => part !== null);
  // AI API가 키·요청을 받지 않아 멈춘 터미널 — 연결을 고치면(저장하면) 저절로 다시 돈다. 끝난 규칙은
  // 연결을 고쳐도 다시 돌지 않으므로(편집으로 다시 만들어야 한다) 단추를 내지 않는다.
  const aiConnectionBlocked = rule.status !== "ended" && rule.targets.some(
    (state) => aiConnectionPauseReason(state) !== null,
  );
  const targetList = rule.targets.length > 0 && (rule.status !== "ended" || resultsOpen) ? (
    <ul className="automation-targets">
      {rule.targets.map((state) => (
        <TargetRow
          client={props.client}
          key={state.session_id}
          state={state}
          goal={spec.writer?.goal}
          processingRule={isCoolingDown(state) ? props.processing?.get(state.session_id) : undefined}
          ruleStatus={rule.status}
          leafId={props.leafBySession.get(state.session_id)}
          handoffRuleId={spec.writer && rule.status === "active" && state.phase !== "done" ? rule.rule_id : undefined}
          steps={spec.steps?.length ?? null}
          label={props.labelFor(state.session_id)}
          ruleTitle={ruleLabel}
          submit={state.pending_submit ?? (spec.submit || specFullAccess(spec))}
          ruleId={rule.rule_id}
          ruleRevision={revision}
          scopeHintId={props.scopeChanged ? scopeHintId : undefined}
          verifying={props.verifying}
          // 검토·복구·초안 동작은 멈춘 대상에만 있다. 나머지는 재시도 버튼이 있을 때만 잠근다.
          busy={(props.busy && state.phase === "paused") || (canRetryAiTarget(state)
            && (props.busy || props.executionBlocked || !!props.blockedSessions?.has(state.session_id)))}
          executionBlocked={props.executionBlocked}
          onRegenerate={!manual && spec.writer && rule.status === "active" ? props.onRegenerate : undefined}
          aiWriter={!!spec.writer}
          manualContext={manual}
          onRetryAiTarget={!manual && spec.writer && rule.status === "active" ? props.onRetryAiTarget : undefined}
          onReview={props.onReview}
          onUndo={props.onUndo}
          onInterruption={props.onInterruption}
        />
      ))}
    </ul>
  ) : null;
  // 이미 응답을 기다리는 항목은 처음부터 보인다. 상태 갱신 때문에 읽던 카드가 갑자기 접히지 않게 한다.
  const [initiallyOpen] = useState(() => manual || props.pendingExecution || rule.targets.some(row =>
    row.in_flight === true || isPendingReview(row) || isPartialRecovery(row) || !!row.progress?.commit || isDraftReady(rule, row)));
  const open = (props.expanded ?? initiallyOpen) || props.confirmingDelete || confirmRepeat || !!props.error || !!jump || !!location;
  const toggle = () => {
    if (!props.confirmingDelete) props.onExpand(rule.rule_id, !open);
  };
  const summaryId = useId();
  const nextFire = rule.status === "active" && !props.attentionCount
    ? rule.targets.reduce((next, row) => row.phase === "watching" && !row.in_flight && row.next_fire_at_ms != null
      ? Math.min(next, row.next_fire_at_ms) : next, Infinity) : Infinity;
  const writing = writingProgress(rule, draftsOnly, { t, language });
  const onlyIssue = props.attentionCount === 1 ? rule.targets.find(needsIntervention) : undefined;
  const overview = props.error ? t("automation.list.hasError")
    : onlyIssue && isPendingReview(onlyIssue) ? t("automation.review.jump", { n: 1 })
    : onlyIssue && isPartialRecovery(onlyIssue) ? t("automation.review.checkInput", { n: 1 })
    : onlyIssue?.progress?.commit ? t("automation.commit.pending")
    : onlyIssue && aiConnectionPauseReason(onlyIssue) && onlyIssue.reason_code !== "ai-quota" ? t("automation.list.fixConnection")
    : props.attentionCount ? t("automation.list.needsAttention", { n: props.attentionCount })
    : writing ? writing.overview
    : !rule.targets.length ? t("automation.list.noTargets") : target;
  return (
    <li
      ref={attachCard}
      id={`automation-rule-${rule.rule_id}`}
      tabIndex={props.error || recoveryId || rule.targets.some(t => t.reason_code === "edit-review") ? -1 : undefined}
      aria-label={recoveryId ? ruleLabel : undefined}
      aria-describedby={[props.error && statusId, recoveryId && outcome && recoveryHintId].filter(Boolean).join(" ") || undefined}
      className={`automation-rule status-${rule.status}${props.editing ? " editing" : ""}${props.current ? " current" : ""}${open ? "" : " collapsed"}`}
      data-attention={!!props.attentionCount || undefined}
      aria-current={props.current || undefined}
      aria-posinset={props.virtualPosition}
      aria-setsize={props.virtualSetSize}
    >
      <div className="automation-rule-head">
        <output ref={statusRef} tabIndex={-1} data-rule-status={rule.rule_id}
          className={`automation-status status-${rule.status}`} aria-label={`${title} · ${t(`automation.status.${rule.status}`)}`}
          onBlur={() => { followDraft.current = false; }}
          onKeyDown={event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            if (event.metaKey || event.ctrlKey || event.altKey || isImeKey(event)) return;
            event.preventDefault();
            if (!event.repeat) toggle();
          }}
          aria-describedby={props.error || firstDraft ? statusId : undefined}>
          {t(`automation.status.${rule.status}`)}
        </output>
        <button type="button" className="automation-rule-toggle automation-collapse-toggle"
          tabIndex={firstDraft ? -1 : undefined}
          aria-expanded={open} aria-disabled={props.confirmingDelete || undefined}
          aria-label={actionLabel(t(open ? "automation.list.collapse" : "automation.list.expand"))}
          aria-describedby={summaryId} onClick={toggle}>
          <strong className="automation-rule-title" title={title}>{title}</strong>
          <span id={summaryId} className="automation-rule-summary">
            {specFullAccess(spec) && <b>{t("automation.protection.fullAccess")}</b>}
            <span title={overview}>{overview}</span>
            {!open && !writing && Number.isFinite(nextFire) && <span><Countdown at={nextFire} /></span>}
          </span>
        </button>
        <div className="automation-rule-actions">
          {aiConnectionBlocked && props.onOpenForm ? (
            <button type="button" title={t("automation.list.fixConnectionHint")} onClick={e => props.onOpenForm?.(rule, "edit", e.currentTarget, true)} aria-label={actionLabel(t("automation.list.fixConnection"))}>
              {t("automation.list.fixConnection")}
            </button>
          ) : null}
          {rule.status === "active" && !manual ? (
            <button
              type="button"
              disabled={!!recoveryId || props.busy || !props.canFireNow || overlap || (risk !== null && risk !== "repeat")}
              aria-describedby={[redactedGoal && goalWarningId, recoveryId ? recoveryHintId : scopeHint && scopeHintId].filter(Boolean).join(" ") || undefined}
              title={scopeHint ?? t(mayAuto ? "automation.safe.runHint" : compose ? "automation.list.composeNowHint" : "automation.list.fireNowHint")}
              className={(firstDraft ? "automation-rule-fire primary" : "automation-rule-fire") + (confirmRepeat ? " danger" : "")}
              onClick={fireNow}
              aria-label={actionLabel(fireText)}
            >
              {fireText}
            </button>
          ) : null}
          {!open && rule.status === "active" && rule.targets.filter(canRetryAiTarget).map(target => (
            <button type="button" className="automation-rule-retry" key={target.session_id}
              disabled={props.busy || props.executionBlocked || props.blockedSessions?.has(target.session_id)}
              aria-label={`${t("automation.target.retry")} · ${ruleLabel} · ${props.labelFor(target.session_id)}`}
              onClick={() => {
                statusRef.current?.focus({ preventScroll: true });
                props.onRetryAiTarget(rule.rule_id, target.session_id);
                requestAnimationFrame(() => focusInAutomation(
                  document.querySelector<HTMLElement>(`#automation-target-${rule.rule_id}-${target.session_id} .automation-phase`),
                ));
              }}>
              {t("automation.target.retry")}
            </button>
          ))}
          {props.onQuickHandoff && <button type="button" disabled={props.busy} onClick={() => props.onQuickHandoff?.(rule)} aria-label={actionLabel(t("automation.handoff.quick"))}>
            {t("automation.handoff.quick")}
          </button>}
          {rule.status === "active" && canResume ? (
            <button type="button" title={t("automation.list.resumePausedHint")} disabled={props.busy || props.verifying} onClick={() => changeRunning("resume")} aria-label={actionLabel(t("automation.list.resume"))}>
              {t("automation.list.resume")}
            </button>
          ) : null}
          {revision && rule.status === "active" && spec.writer && !specFullAccess(spec) && !draftsOnly(rule)
            && rule.targets.some(target => target.in_flight && target.reason_code === "ai-writing") ? (
            <button type="button" disabled={props.busy || props.verifying} aria-label={actionLabel(t("automation.list.pauseForReview"))}
              onClick={() => props.onPauseForReview(rule.rule_id, revision)}>
              {t("automation.list.pauseForReview")}
            </button>
          ) : null}
          {rule.status === "active" ? (
            <button type="button" className="automation-rule-run" disabled={props.stopBusy || props.verifying} onClick={() => changeRunning("pause")} aria-label={actionLabel(t("automation.list.pause"))}>
              {t("automation.list.pause")}
            </button>
          ) : canResume ? (
            <button type="button" className="automation-rule-run" disabled={props.busy || props.verifying} onClick={() => changeRunning("resume")} aria-label={actionLabel(t("automation.list.resume"))}>
              {t("automation.list.resume")}
            </button>
          ) : null}
          {!redactedGoal && editButton}
          <button type="button" onClick={e => props.onOpenForm?.(rule, "copy", e.currentTarget)} disabled={!props.onOpenForm} aria-label={actionLabel(t("automation.list.copy"))}>
            {t("automation.list.copy")}
          </button>
          <button
            type="button"
            className={props.confirmingDelete ? "danger" : undefined}
            disabled={props.busy}
            // 확인은 문구를 보고 다시 누른 새로운 누름이어야 한다. 두 번 누르기의 이어지는 누름(detail이 2 이상)과
            // Enter를 길게 누른 반복(keydown 반복)은 받지 않는다.
            onClick={event => {
              if (event.detail > 1) return;
              props.onDelete(rule);
            }}
            onKeyDown={event => {
              if (event.repeat) event.preventDefault();
            }}
            aria-label={actionLabel(props.confirmingDelete ? t("automation.list.deleteConfirm") : t("automation.list.delete"))}
          >
            {props.confirmingDelete ? t("automation.list.deleteConfirm") : t("automation.list.delete")}
          </button>
        </div>
      </div>
      {redactedGoal && (
        <div className="automation-goal-warning">
          <span id={goalWarningId}>{t("automation.form.goal.redacted")}</span>
          {editButton}
        </div>
      )}
      {props.error ? (
        <p className="automation-error" role="alert" aria-label={title}>
          <span id={statusId}>{props.error}</span>
        </p>
      ) : null}
      {!props.error && firstDraft && <p id={statusId} className="automation-safety-summary">{t("automation.review.first")}</p>}
      {showBudgetPause && (
        <p className="automation-safety-summary" role="status">{t("automation.reason.ai-budget")}</p>
      )}
      {rule.recovered_approval && (
        <p className="automation-safety-summary" role="status" aria-atomic="true">
          {t(`automation.recovered.${rule.recovered_approval}`)}
        </p>
      )}
      {spec.writer && <AiCompletion targets={rule.targets} name={spec.name} labelFor={props.labelFor} />}
      {manual && rule.status === "active" && <ContextReview client={props.client} rule={rule}
        key={(rule as AutomationRuleSnapshot).rule_revision} labelFor={props.labelFor}
        blocked={props.busy || props.executionBlocked || props.scopeChanged || overlap || risk !== null} />}
      {revision && spec.writer && rule.status === "active" && rule.targets.map(target => {
        if (target.reason_code !== "edit-review" || target.phase !== "paused") return null;
        const id = target.session_id;
        const label = props.labelFor(id);
        const disabled = props.busy || props.executionBlocked;
        const decide = (apply: boolean) => {
          cardRef.current?.focus();
          void props.onResolveEdit(rule.rule_id, id, revision, apply);
        };
        // 다시 저장되면 열린 검토도 닫는다. 편집 폼의 초안과 저장된 목표는 분리한다.
        return (
          <div key={JSON.stringify([id, revision])} className="automation-safety-summary">
            <p role="alert">{t("automation.editReview.notice", { target: label })}</p>
            <details>
              <summary>{t("automation.editReview.review")}</summary>
              <p style={{ whiteSpace: "pre-wrap" }}>{spec.writer?.goal}</p>
              {target.in_flight && <p role="status">{t("automation.editReview.wait")}</p>}
              <p>{t(spec.submit || specFullAccess(spec) ? "automation.editReview.submit" : "automation.editReview.type", { target: label })}</p>
              <button type="button" disabled={disabled || target.in_flight || !!recoveryId || props.blockedSessions?.has(id)}
                onClick={() => decide(true)}>{t("automation.editReview.apply")}</button>
            </details>
            <button type="button" disabled={disabled} onClick={() => decide(false)}>
              {t("automation.editReview.cancel")}
            </button>
          </div>
        );
      })}
      {recoveryId && outcome && (
        <div className="automation-safety-summary">
          <p id={recoveryHintId} role="status" aria-atomic="true">{t(`automation.recovery.${outcome}`)}</p>
          <button type="button" aria-describedby={recoveryHintId} disabled={checkingFire} onClick={() => {
            setCheckingFire(true);
            void props.onCheckFire().finally(() => setCheckingFire(false));
          }}>{t("automation.recovery.check")}</button>
          {outcome !== "pending" && !props.busy && (
            <button type="button" aria-describedby={recoveryHintId} onClick={() => {
              acknowledgeFire(rule.rule_id, recoveryId);
              cardRef.current?.focus();
            }}>{t("automation.recovery.dismiss")}</button>
          )}
        </div>
      )}
      {scopeHint && <p id={scopeHintId} className="automation-safety-summary" role="status">{scopeHint}</p>}
      <div className="automation-rule-meta">
        {budget && <RuleCallBudget {...budget} />}
        {meta.join(" · ")}
        {/* 가려진 내용이 있으면 펼쳐 전체를 본다(마우스를 올려도 된다). summary는 키보드·터치·
            보조 기술이 연다 — 편집을 열지 않으니 폼에 있는 초안은 그대로다. */}
        {fullText ? (
          <details className="automation-rule-text automation-rule-full">
            <summary>
              <code title={fullText}>{outgoingPreview(spec, t)}</code>
              {submitMark}
            </summary>
            <code>{fullText}</code>
          </details>
        ) : (
          <span className="automation-rule-text">
            <code>{outgoingPreview(spec, t)}</code>
            {submitMark}
          </span>
        )}
      </div>
      {rule.status === "ended" ? (
        <>
          <div className="automation-rule-ended">{automationReasonText(rule.ended_reason, t) ?? ""}</div>
          {rule.targets.length > 0 && (
            <details
              className="automation-target-results"
              open={resultsOpen}
              onToggle={(event) => setResultsOpen(event.currentTarget.open)}
            >
              <summary data-commit-review={hasCommit && !resultsOpen ? "" : undefined}>
                {t("automation.list.targetResults", { n: rule.targets.length })}
                {hasCommit && ` · ${t("automation.commit.pending")}`}
              </summary>
              {targetList}
            </details>
          )}
        </>
      ) : targetList ?? (
        <div className="automation-empty">{t("automation.list.noTargets")}</div>
      )}
    </li>
  );
});

// 조회 사이에 작성과 입력이 모두 끝나면 단계는 계속 "감시 중"이다.
// 첫 조회는 기준으로만 쓰고, 대상 목록이 접혀도 규칙에 알림 영역을 유지한다.
function AiCompletion({ targets, name, labelFor }: {
  targets: AutomationRule["targets"];
  name: string;
  labelFor: (sessionId: string) => string;
}): JSX.Element {
  const { t } = useI18n();
  const previous = useRef(targets);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (previous.current === targets) return;
    const prior = new Map(previous.current.map(target => [target.session_id, target]));
    previous.current = targets;
    const messages: string[] = [];
    let changed = prior.size !== targets.length;
    for (const target of targets) {
      const before = prior.get(target.session_id);
      if (!before || before.fires !== target.fires || before.in_flight !== target.in_flight ||
        before.reason_code !== target.reason_code) changed = true;
      // CLI에 초안만 남긴 경우도 횟수에 포함된다.
      if (!before || target.fires <= before.fires || target.reason_code === "cli-draft") continue;
      // 확인된 PTY 결과는 상단에서 Enter 여부와 함께 알린다.
      if (typeof target.last_pty_submitted === "boolean") continue;
      messages.push(t("automation.list.aiComplete", {
        target: [name.trim(), labelFor(target.session_id)].filter(Boolean).join(" · "),
        n: target.fires,
      }));
    }
    if (changed) setNotice(messages.join(" "));
  }, [targets, name, labelFor, t]);
  return <span className="automation-completion" role="status" aria-live="polite" aria-atomic="true">{notice}</span>;
}

type StepNotice = { action: "added" | "moved" | "removed" | "cleared"; params?: Record<string, number> };
type StepEdit = (steps: string[]) => string[];
type StepDirection = "up" | "down";

/** 차례대로 보낼 단계 목록: 번호·고치기·순서 바꾸기·빼기·더하기. */
const StepsEditor = memo(function StepsEditor(props: { steps: readonly string[]; onChange: (edit: StepEdit) => void }): JSX.Element {
  const { t } = useI18n();
  const { steps, onChange } = props;
  const listRef = useRef<HTMLOListElement>(null);
  const [notice, setNotice] = useState<(StepNotice & { sequence: number }) | null>(null);
  const limitHintId = useId();
  const count = steps.length;
  const atLimit = count >= AUTOMATION_LIMITS.MAX_STEPS;
  const pendingFocus = useRef<{ index: number; direction?: StepDirection } | null>(null);
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    const row = listRef.current?.children[target.index];
    const moveButton = target.direction
      ? row?.querySelector<HTMLButtonElement>(`button[data-move="${target.direction}"]`)
      : null;
    if (moveButton && !moveButton.disabled) moveButton.focus();
    else row?.querySelector("textarea")?.focus();
  }, [steps]);

  const changeSteps = useCallback((edit: StepEdit, index: number, change: StepNotice, direction?: StepDirection) => {
    pendingFocus.current = { index, direction };
    setNotice(previous => ({ ...change, sequence: (previous?.sequence ?? 0) + 1 }));
    onChange(edit);
  }, [onChange]);
  const editText = useCallback((index: number, value: string) => {
    onChange(current => current.map((step, i) => i === index ? value : step));
  }, [onChange]);
  const move = useCallback((index: number, direction: StepDirection) => {
    const target = index + (direction === "up" ? -1 : 1);
    changeSteps(current => {
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    }, target, { action: "moved", params: { from: index + 1, to: target + 1 } }, direction);
  }, [changeSteps]);
  const remove = useCallback((index: number, last: boolean) => {
    if (last && index === 0) {
      changeSteps(() => [""], 0, { action: "cleared" });
      return;
    }
    const focusIndex = last ? index - 1 : index;
    changeSteps(current => current.filter((_, i) => i !== index), focusIndex, {
      action: "removed", params: { n: index + 1, position: focusIndex + 1 },
    });
  }, [changeSteps]);
  return (
    <div className="automation-steps">
      <ol ref={listRef} aria-label={t("automation.form.steps")}>
        {steps.map((step, index) => (
          <StepRow
            key={index}
            index={index}
            step={step}
            last={index === count - 1}
            limitHintId={atLimit && index === count - 1 ? limitHintId : undefined}
            t={t}
            onEdit={editText}
            onMove={move}
            onRemove={remove}
          />
        ))}
      </ol>
      <div className="automation-presets">
        <button
          type="button"
          disabled={atLimit}
          aria-describedby={atLimit ? limitHintId : undefined}
          onClick={() => changeSteps(current => [...current, ""], count, { action: "added", params: { n: count + 1 } })}
        >
          {t("automation.form.step.add")}
        </button>
        {atLimit && <small id={limitHintId} className="automation-hint">
          {t("automation.form.step.limit", { max: AUTOMATION_LIMITS.MAX_STEPS })}
        </small>}
      </div>
      <span className="automation-step-status" role="status" aria-atomic="true">
        {notice && <span key={notice.sequence}>{t(`automation.form.step.${notice.action}`, { ...notice.params, count })}</span>}
      </span>
    </div>
  );
});

const StepRow = memo(function StepRow({
  index, step, last, limitHintId, t, onEdit, onMove, onRemove,
}: {
  index: number;
  step: string;
  last: boolean;
  limitHintId?: string;
  t: TFunc;
  onEdit: (index: number, value: string) => void;
  onMove: (index: number, direction: StepDirection) => void;
  onRemove: (index: number, last: boolean) => void;
}): JSX.Element {
  const onlyStep = index === 0 && last;
  const errorId = useId();
  const bytes = utf8ByteLength(step);
  const issue = step.trim() === "" ? null : automationTextIssue(step, bytes);
  const description = [limitHintId, issue && errorId].filter(Boolean).join(" ") || undefined;
  return (
    <li className="automation-step">
      <span className="automation-step-number" aria-hidden="true">
        {index + 1}
      </span>
      <div className="automation-step-input">
        <textarea
          rows={2}
          value={step}
          aria-label={t("automation.form.step", { n: index + 1 })}
          aria-invalid={issue ? true : undefined}
          aria-describedby={description}
          placeholder={index === 0 ? t("automation.form.step.placeholder") : undefined}
          onChange={(event) => onEdit(index, event.target.value)}
        />
        {issue && <small className="automation-error" id={errorId}>
          {t(`automation.form.step.${issue}`, { n: index + 1, bytes, max: AUTOMATION_LIMITS.TEXT_MAX_BYTES })}
        </small>}
      </div>
      <span className="automation-step-actions">
        <button
          type="button"
          aria-label={t("automation.form.step.up", { n: index + 1 })}
          title={t("automation.form.step.up", { n: index + 1 })}
          disabled={index === 0}
          data-move="up"
          onClick={() => onMove(index, "up")}
        >
          ↑
        </button>
        <button
          type="button"
          aria-label={t("automation.form.step.down", { n: index + 1 })}
          title={t("automation.form.step.down", { n: index + 1 })}
          disabled={last}
          data-move="down"
          onClick={() => onMove(index, "down")}
        >
          ↓
        </button>
        <button
          type="button"
          aria-label={t(onlyStep ? "automation.form.step.clear" : "automation.form.step.remove", { n: index + 1 })}
          title={t(onlyStep ? "automation.form.step.clear" : "automation.form.step.remove", { n: index + 1 })}
          disabled={onlyStep && step === ""}
          onClick={() => onRemove(index, last)}
        >
          ×
        </button>
      </span>
    </li>
  );
});

// React가 검토 버튼을 교체하기 전에 초점을 확인한다. 이미 다른 곳으로 이동했다면 따라가지 않는다.
function useReviewControlRef(restore: { current: boolean }) {
  const control = useRef<HTMLElement | null>(null);
  return useCallback((node: HTMLElement | null) => {
    if (!node && control.current?.contains(document.activeElement)) restore.current = true;
    control.current = node;
  }, [restore]);
}

// 원문을 React key로 노출하지 않는다. 이전 원문으로 되돌아와도 그때의 편집값이나 승인은 재사용하지 않는다.
function useReviewKey(source: string | undefined): string | undefined {
  const [previous, setPrevious] = useState({ source, revision: 0 });
  const revision = previous.source === source ? previous.revision : previous.revision + 1;
  if (previous.source !== source) setPrevious({ source, revision });
  return source === undefined ? undefined : String(revision);
}

const WorkProgress = memo(function WorkProgress({ progress, goal }: {
  progress: NonNullable<CachedTarget["progress"]>;
  goal?: string;
}): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="automation-work-progress" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{t("automation.progress.title")}</summary>
      {open && <>
        <dl>
          {(["goal", "completed", "remaining", "blocker", "basis"] as const).map(field => {
            const value = field === "goal" ? goal : progress[field];
            return value ? (
              <div key={field}>
                <dt>{t(`automation.progress.${field}`)}</dt>
                <dd>{auditText(value)}</dd>
              </div>
            ) : null;
          })}
        </dl>
        {progress.strategy_change && <p>{t("automation.progress.strategy")}</p>}
        {progress.steps.length > 0 && (
          <>
            <strong>{t("automation.progress.history")}</strong>
            <ol>
              {progress.steps.map((step, index) => (
                <li key={index}>
                  <b>{step.submitted === false ? t("automation.progress.typed")
                    : t(`automation.progress.${step.outcome}`)}</b>{" "}
                  {step.instruction ? auditText(step.instruction) : t("automation.progress.hidden")}
                </li>
              ))}
            </ol>
            <small>{t("automation.progress.hint")}</small>
          </>
        )}
      </>}
    </details>
  );
});

const TargetRow = memo(function TargetRow(props: {
  client: AutomationPageClient | null;
  leafId?: string;
  handoffRuleId?: string;
  state: CachedTarget;
  goal?: string;
  processingRule?: AutomationRule | null;
  ruleStatus: AutomationRule["status"];
  /** 차례대로 보내는 규칙이면 단계 수. */
  steps: number | null;
  label: string;
  ruleTitle: string;
  submit: boolean;
  ruleId: string;
  ruleRevision?: string;
  scopeHintId?: string;
  verifying: boolean;
  busy: boolean;
  executionBlocked: boolean;
  onRegenerate?: (ruleId: string, sessionId: string, reviewId?: string) => void;
  aiWriter: boolean;
  manualContext: boolean;
  onRetryAiTarget?: (ruleId: string, sessionId: string) => void;
  onInterruption: InterruptionDecision;
  onReview: ReviewInput;
  onUndo: (ruleId: string, sessionId: string, reviewId: string) => void;
}): JSX.Element {
  const { t, language } = useI18n();
  const { state } = props;
  const peer = props.processingRule;
  // 멈춤 때 쓰기 중이던 작업은 데몬이 버린다. 재개해도 그 작업이 끝날 때까지 대상은 in_flight인데 재개가
  // 이유를 지워 대기("감시 중")로 보인다 — 카드의 "일부 터미널에서 처리 중" 안내와 어긋나지 않게 풀릴 때까지
  // "취소 중"으로 보인다.
  const lastEvent = useAutomationStore(s => state.in_flight
    ? s.history.find(e => e.session_id === state.session_id)?.event_id
    : undefined);
  const windingDown = useRef({ on: false, seen: lastEvent });
  if (!state.in_flight) windingDown.current.on = false;
  else if (props.ruleStatus === "paused") windingDown.current = { on: true, seen: lastEvent };
  // 조회 사이에 그 작업이 끝나고 새 작업(승인 메뉴 자동 응답 — 역시 이유 없이 in_flight)이 시작될 수 있다.
  // 버려진 작업의 끝은 기록을 남기지 않고 새 작업의 시작은 남기므로, 멈춤 때 본 이 터미널의 최근 기록이
  // 바뀌었으면 더는 버려진 작업이 아니다.
  else if (windingDown.current.on && lastEvent != null && lastEvent !== windingDown.current.seen) windingDown.current.on = false;
  const cancellation = state.phase !== "done" && props.aiWriter
    ? state.reason_code === "ai-cancelled" && props.ruleStatus === "paused" ? t("automation.target.cancelled")
      : state.reason_code === "ai-review-writing" && state.in_flight ? t("automation.target.reviewWriting")
      : state.in_flight && (state.reason_code === "ai-writing" ? props.ruleStatus === "paused"
        : windingDown.current.on && !state.reason_code) ? t("automation.target.cancelling") : null
    : null;
  // 검토한 초안의 적용 상태(적용 중·적용됨·결과 미확인·버림). 규칙이 멈춘 동안에도 이 상태는
  // 지금의 사실이다 — 아래 `reason`이 "재개할 때까지 멈춤"으로 덮으면 행에서 사라진다.
  const draftStatus = reviewedDraftStatus(state.reason_code, language);
  const targetReason = !peer || peer.rule_id === props.ruleId
    ? (props.manualContext ? contextFailureText(state.reason_code, t) : null)
      ?? draftStatus ?? automationReasonText(state.reason_code, t)
    : peer.spec.name.trim()
      ? t("automation.reason.otherRuleProcessing", { name: peer.spec.name.trim() })
      : t("automation.reason.unnamedRuleProcessing");
  // 초안으로 멈춘 터미널: 보낼 글이 든 알림은 이 화면에서 보이지 않는다(벨은 터미널 화면에만 있다) — 여기서 복사한다.
  const draftEvent = useAutomationStore((s) =>
    state.phase === "paused" && state.reason_code === "cli-draft"
      ? s.history.find((e) => e.rule_id === props.ruleId && e.session_id === state.session_id && e.reason_code === "cli-draft") ?? null
      : null,
  );
  // 검토 초안은 원문이 잘리거나 가려지면 미리보기가 빠진다. 이전 기록으로 대신 복사하지 않는다.
  const historyText = draftEvent?.text || null;
  const draft = state.draft_id && state.draft_preview !== historyText ? null : historyText;
  const stale = draftEvent !== null && isAutomationDraftStale(state.session_id, draftEvent.at_ms, state);
  // 터미널 출력은 고빈도이므로 검토 중인 초안만 초당 한 번 확인한다. 복사 직전에는 직접 다시 읽는다.
  const revision = useSyncExternalStore(draftEvent ? subscribeSecond : noSubscription,
    () => draftEvent ? sessionOutputRevision(state.session_id) : 0, () => 0);
  const [reviewedDraft, setReviewedDraft] = useState<{ text: string; at: number; stale: boolean; revision: number } | null>(null);
  const reviewed = draftEvent !== null && reviewedDraft?.text === draft
    && reviewedDraft.at === draftEvent.at_ms && reviewedDraft.stale === stale && reviewedDraft.revision === revision;
  // 다른 상태를 거쳐 같은 초안으로 돌아와도 이전 확인을 복원하지 않는다.
  if (reviewedDraft && !reviewed) setReviewedDraft(null);
  const copyDraft = async (text: string): Promise<void> => {
    if (!draftEvent) return;
    // 렌더링 뒤 터미널 출력이 도착할 수 있으므로 클릭할 때도 신선도를 확인한다.
    const currentStale = isAutomationDraftStale(state.session_id, draftEvent.at_ms, state);
    const currentRevision = sessionOutputRevision(state.session_id);
    const currentReviewed = reviewedDraft?.text === text && reviewedDraft.at === draftEvent.at_ms
      && reviewedDraft.stale === currentStale && reviewedDraft.revision === currentRevision;
    if ((currentStale || automationDraftNeedsReview(text)) && !currentReviewed) {
      setReviewedDraft({ text, at: draftEvent.at_ms, stale: currentStale, revision: currentRevision });
      return;
    }
    if (!(await copyText(text))) {
      flashToast(t("automation.draft.copyFailed"));
      return;
    }
    revealSession(state.session_id);
    flashToast(t("notifications.draft.copied"));
  };
  const pane = useWorkbenchStore(s => props.handoffRuleId && props.leafId ? s.panes[props.leafId] : undefined);
  const reservation = useHandoffRules(s => s.rules[state.session_id]);
  const source = pane?.phase === "live" && pane.sessionId === state.session_id ? handoffSource(pane) : null;
  // 규칙을 멈춰도 데몬은 직전 단계·이유를 남긴다. 중단된 작성이나 재시도를 현재 동작으로 읽지 않는다.
  const suspended = props.ruleStatus === "paused" && state.phase !== "done";
  const phase = suspended ? "paused" : state.phase;
  const ownerChanged = state.phase === "paused"
    && (state.reason_code === "ai-owner-changed" || state.reason_code === "ai-shell-changed"
      || state.reason_code === "ai-input-cancelled" || state.reason_code === "ai-input-changed"
      || state.reason_code === "ai-focus-changed");
  const interrupted = props.ruleStatus === "active" && interruptionToken(state);
  // 초안 적용 상태는 멈춤 안내로 덮지 않는다. 적용 중·결과 미확인은 사람이 직접 다시 치기 전에
  // 터미널을 확인해야 하는 상태다 — 같은 초안 id를 다시 보내도 서버는 재생할 뿐 두 번 쓰지 않는다
  // (automation/draft.rs `draft-{token}` → term-pty input.rs의 검토 전용 링).
  const reason = suspended && draftStatus === null
    && state.reason_code !== "left-unsent" && state.reason_code !== "ai-budget"
    ? t(state.review_status === "pending" ? "automation.target.reviewPaused" : "automation.target.rulePaused")
    : targetReason;
  const phaseText = !suspended && state.retryQueued
    ? t("automation.target.retryQueued")
    : [t(`automation.phase.${phase}`), ownerChanged ? null : reason].filter(Boolean).join(" · ");
  const context = `${props.ruleTitle} · ${props.label}`;
  const phaseId = useId();
  const reasonId = `${phaseId}-reason`;
  const interruptionHintId = `${phaseId}-interruption`;
  const attention = (state.phase === "held" && holdNeedsAttention(state.reason_code))
    || RETRY_FAILURE_REASONS.has(state.reason_code ?? "");
  const aiFailure = !suspended && props.aiWriter && AI_FAILURE_REASONS.has(state.reason_code ?? "") && !state.in_flight;
  const aiDraftReady = props.aiWriter && state.phase === "paused" && state.reason_code === "cli-draft";
  const reviewTextId = useId();
  const phaseRef = useRef<HTMLSpanElement>(null);
  // 검토 결과로 행 높이가 달라진 뒤에도 초점이 여전히 여기에 있을 때만 따라간다.
  useLayoutEffect(() => {
    const phase = phaseRef.current;
    if (phase && phase === document.activeElement) scrollInAutomation(phase);
  }, [state.review_status, state.review_id, state.phase, state.reason_code, props.busy]);
  const reviewPending = props.ruleStatus === "active" && isPendingReview(state);
  const regeneration = useAutomationStore(s => reviewPending && state.draft_stale
    ? s.regenerations.find(item => item.ruleId === props.ruleId && item.sessionId === state.session_id &&
      item.reviewId === state.review_id)?.phase : undefined);
  const regenerating = regeneration === "requesting" || regeneration === "accepted";
  const partialRecovery = props.ruleStatus !== "ended" && isPartialRecovery(state);
  const reviewTextRef = useRef<HTMLElement>(null);
  const restoreReview = useRef(false);
  // 다른 창에서 중단을 해결하거나 새 실행으로 바뀌면 기존 버튼의 초점을 상태로 돌린다.
  const interruptionRef = useReviewControlRef(restoreReview);
  const primaryRef = useReviewControlRef(restoreReview);
  const rejectRef = useReviewControlRef(restoreReview);
  const confirmationRef = useReviewControlRef(restoreReview);
  const undoRef = useReviewControlRef(restoreReview);
  const fieldReviewRef = useReviewControlRef(restoreReview);
  const draftActionRef = useRef<HTMLButtonElement>(null);
  const draftNoteRef = useReviewControlRef(restoreReview);
  const closeDraftRef = useReviewControlRef(restoreReview);
  const focusDraftNote = useCallback((node: HTMLSpanElement | null) => {
    draftNoteRef(node);
    // 검토를 연 Enter가 이어서 복사까지 하지 않도록 본문에서 멈춘다.
    if (node) focusInAutomation(node);
  }, [draftNoteRef]);
  useLayoutEffect(() => {
    if (!restoreReview.current) return;
    restoreReview.current = false;
    // 연속 Enter가 새 제안을 승인하지 않게 지시문에서 다시 읽는다.
    if (document.activeElement === document.body) {
      focusInAutomation(reviewPending || partialRecovery ? reviewTextRef.current : phaseRef.current);
    }
  });
  const multiline = /[\r\n]/.test(state.pending_text ?? "");
  const latestReviewEvent = useAutomationStore(s => reviewPending || partialRecovery
    ? s.history.find(e => e.rule_id === props.ruleId && e.session_id === state.session_id)
    : undefined);
  // 새 제안마다 paused 이벤트가 먼저 온다. 기록의 본문은 길면 잘리므로 원문과 비교하지 않는다.
  const failure = latestReviewEvent?.change === "failed"
    ? automationReasonText(latestReviewEvent.reason_code, t) : null;
  // 같은 검토 ID라도 원문이나 Enter 설정이 바뀌면 줄별 선택·검증·위험 확인을 다시 받는다.
  const previewOnly = state.safety?.action === "preview";
  const reviewKey = useReviewKey(reviewPending && state.review_id
    ? JSON.stringify([props.ruleId, state.session_id, state.review_id, state.pending_text, props.submit,
      !!state.fields_applied, !!state.draft_stale, previewOnly])
    : undefined);
  const [editor, setEditor] = useState<{
    key: string; mode: "clean" | "modified" | "conflict"; client: AutomationPageClient | null; edits?: FieldEdit[];
  }>();
  const [applyingKey, setApplyingKey] = useState<string>();
  const onModified = useCallback((modified: boolean, edits: FieldEdit[]) => {
    const mode = modified ? "modified" : "clean";
    setEditor(current => {
      if (!current || current.mode === "conflict") return current;
      if (current.mode === mode && !edits.length && !current.edits) return current;
      return { ...current, mode, edits: edits.length ? edits : undefined };
    });
  }, []);
  // 만료된 제안을 재생성하면 새 제안이 올 때까지 검토 ID가 사라진다.
  // 접수 직후의 대기 상태와 AI 작성 중에도 직접 고친 줄은 복사할 수 있게 남긴다.
  const replacingProposal = editor?.mode === "conflict" && props.aiWriter && props.ruleStatus === "active" && (
    (reviewPending && state.draft_stale) ||
    (state.phase === "watching" && !state.review_id && !state.review_status &&
      (state.reason_code == null || state.reason_code === "writer-queued" || state.reason_code === "ai-writing"))
  );
  // 다른 창에서 승인하면 검토 ID가 사라지고 부분 입력에는 별도 복구 ID가 붙는다.
  // 이 창에서 직접 고친 줄만 복사용으로 남긴다. 승인·검증 결과는 재사용하지 않는다.
  const recoveryEdits = props.ruleStatus !== "ended" && editor?.client === props.client &&
    (replacingProposal || (state.review_status === "approved" && state.in_flight) || partialRecovery || state.review_status === "undone")
    ? editor?.edits : undefined;
  // 목록을 기다리는 사이 사용자가 수정했으면 교체된 검토본에만 충돌을 알린다.
  // 직접 적용한 결과도 새 ID로 오므로 이 경우에는 경고하지 않는다.
  if (editor && editor.client !== props.client) {
    setEditor(undefined);
  } else if (editor && editor.key !== reviewKey && !recoveryEdits) {
    const appliedHere = state.fields_applied && applyingKey === editor.key;
    setEditor(reviewKey && (editor.mode === "modified" || editor.edits) && !appliedHere
      ? { ...editor, key: reviewKey, mode: "conflict", edits: state.fields_applied ? undefined : editor.edits }
      : undefined);
  }
  const editConflict = !!reviewKey && editor?.key === reviewKey && editor.mode === "conflict";
  const previousEdits = editConflict && state.pending_text && !state.draft_stale && !previewOnly && props.client?.automationFields
    ? editor.edits : undefined;
  const fieldOpen = !state.draft_stale && !!reviewKey && editor?.key === reviewKey && !editConflict;
  // 적용·되돌리기에 성공하면 데몬이 검토 ID를 교체한다. 이전 ID로는 다시 결정하지 않는다.
  const fieldMutation = useAutomationStore(s => reviewPending && state.review_id
    ? fieldMutationFor(s, props.ruleId, state.session_id, state.review_id) : undefined);
  const fieldBusy = !!fieldMutation && !fieldMutation.committed;
  const awaitingReview = !!fieldMutation?.committed;
  // 일시정지 중에도 거절·되돌리기는 가능하지만, 목록 조회 실패 후에는 검토 ID를 먼저 다시 확인한다.
  const reviewSyncRequired = useAutomationStore(s => (reviewPending || partialRecovery) && s.reviewSyncRequired);
  const listFailed = useAutomationStore(s => (reviewPending || partialRecovery) && s.error !== null);
  const decision = useAutomationStore(s => (reviewPending || partialRecovery) && state.review_id
    ? reviewRequestFor(s, props.ruleId, state.session_id, state.review_id) : undefined);
  const reviewOutdated = reviewSyncRequired || listFailed || decision?.blockedExecution != null;
  const deciding = decision?.phase === "pending" ? decision.action : undefined;
  const decisionError = decision && decision.phase !== "pending" ? `${reviewTextId}-decision-error` : undefined;
  const undoLocked = props.busy || !!deciding || reviewSyncRequired || (listFailed && !!decisionError);
  const reviewLocked = !!deciding || props.busy || fieldOpen || !!fieldMutation || reviewOutdated;
  const approvalLocked = reviewLocked || !!previousEdits;
  // 같은 원안도 정책이 바뀌면 위험 확인을 다시 받는다. 줄별 편집은 그대로 유지한다.
  const safety = state.safety;
  const validationKey = reviewKey
    ? JSON.stringify([reviewKey, props.ruleRevision, state.config_version, !!state.risk_confirmation_required, !!state.duplicate_proposal,
      safety?.risk, safety?.action, safety?.reason, safety?.confidence, safety?.min_confidence, safety?.successes])
    : "";
  const riskKey = !previewOnly && !state.draft_stale && reviewKey && (state.risk_confirmation_required || automationDraftNeedsReview(state.pending_text))
    ? validationKey : null;
  const [feedbackSelection, setFeedback] = useState<{ id: string; reason: AutomationFeedback }>();
  const showFeedback = !!reviewKey && state.duplicate_proposal != null;
  const feedback = showFeedback && feedbackSelection && feedbackSelection.id === reviewKey ? feedbackSelection.reason : undefined;
  // 새 목록에서 사유 선택이 사라지면 숨겨진 사유로 승인·Undo를 막거나 거절을 기록하지 않는다.
  useEffect(() => {
    if (feedbackSelection && (!showFeedback || feedbackSelection.id !== reviewKey)) setFeedback(undefined);
  }, [feedbackSelection, reviewKey, showFeedback]);
  const feedbackRef = useReviewControlRef(restoreReview);
  const [confirmedRisk, setConfirmedRisk] = useState<string | null>(null);
  const needsConfirmation = riskKey !== null && confirmedRisk !== riskKey;
  useEffect(() => { setConfirmedRisk(null); }, [riskKey, reviewOutdated]);
  const recoveryContext = partialRecovery ? t("automation.recovery.context", {
    rule: props.ruleTitle, target: props.label,
  }) : null;
  const undo = () => {
    if (!partialRecovery || multiline || !state.review_id || undoLocked) return;
    phaseRef.current?.focus({ preventScroll: true });
    props.onUndo(props.ruleId, state.session_id, state.review_id);
  };
  const reviewContext = reviewPending ? t(previewOnly ? "automation.safe.previewContext" : props.submit ? "automation.review.withEnter" : "automation.review.withoutEnter", {
    rule: props.ruleTitle, target: props.label,
  }) : null;
  const primaryAction = state.draft_stale ? t("automation.draft.regenerate")
    : t(props.submit ? "automation.review.approve" : "automation.review.insert");
  const primaryHint = t(state.draft_stale ? "automation.review.stale"
    : props.submit ? "automation.review.approveHint" : "automation.review.insertHint");
  const reviewDescription = [reviewTextId, decisionError, editConflict && `${reviewTextId}-conflict`,
    state.safety && `${reviewTextId}-policy`, state.draft_stale && `${reviewTextId}-stale`,
    reviewPending && state.duplicate_proposal && `${reviewTextId}-repeat`].filter(Boolean).join(" ");
  const showFieldReview = reviewPending && state.review_id && state.pending_text && props.client?.automationFields
    && (awaitingReview || (!previewOnly && (!state.draft_stale || state.fields_applied)));
  const appliedDescription = showFieldReview && state.fields_applied && `${reviewTextId}-applied`;
  const approvalDescription = [
    reviewDescription,
    props.scopeHintId,
    regeneration === "failed" && `${reviewTextId}-regenerate-error`,
    feedback && !state.draft_stale && `${reviewTextId}-feedback`,
    appliedDescription,
    riskKey && `${reviewTextId}-risk`,
    multiline && !state.draft_stale && `${reviewTextId}-multiline`,
    `${reviewTextId}-approve-hint`,
  ].filter(Boolean).join(" ");
  const review = (action: "approve" | "reject" | "regenerate") => {
    if (!reviewPending || !reviewKey || !state.review_id || reviewLocked ||
      (action !== "reject" && (props.executionBlocked || props.scopeHintId || previousEdits)) ||
      (action === "approve" && (previewOnly || needsConfirmation || feedback))) return;
    setConfirmedRisk(null);
    // 처리 뒤 검토 버튼이 사라져도 같은 터미널에서 Tab 탐색을 이어간다.
    phaseRef.current?.focus({ preventScroll: true });
    if (action === "regenerate") {
      props.onRegenerate?.(props.ruleId, state.session_id, state.review_id);
      return;
    }
    void props.onReview(props.ruleId, state.session_id, state.review_id, action, props.submit,
      action === "reject" ? feedback : undefined, !!state.risk_confirmation_required && !!riskKey && confirmedRisk === riskKey);
  };
  const reviewBadge = state.draft_stale && props.ruleStatus === "paused" ? t("automation.status.paused")
    : regeneration === "requesting" ? t("automation.review.regenerating")
    : regeneration === "accepted" ? t("automation.review.regenerationAccepted")
    : deciding === "undo" ? t("automation.recovery.undoing")
    : deciding ? t(deciding === "approve" ? "automation.review.approving" : "automation.review.rejecting")
    : state.review_status === "approved" && state.in_flight ? t("automation.review.sending")
    : fieldBusy ? t(state.fields_applied ? "automation.review.undoing" : "automation.review.applying")
    : awaitingReview || (reviewOutdated && (state.fields_applied || fieldOpen)) ? t("automation.review.refreshRequired")
    : state.review_status === "pending" && previewOnly ? t("automation.safe.preview")
    : fieldOpen ? t("automation.review.editing")
    : feedback && !state.draft_stale ? t("automation.review.reasonSelected")
    : reviewPending && state.fields_applied && !state.draft_stale ? t("automation.review.ready")
    : state.review_status ? t(`automation.review.${state.review_status}`) : null;
  const canRetryAi = !!props.onRetryAiTarget && canRetryAiTarget(state);
  // 규칙 전체 멈춤이 아니면 한도 복구 약속도 숨기지 않는다.
  const countdownAt = scheduledQuotaRetryAt(state)
    ?? (state.phase === "watching" ? state.next_fire_at_ms : null);
  const next = props.ruleStatus === "active" && countdownAt != null
    ? <Countdown at={countdownAt} />
    : null;
  const delivery = props.aiWriter && deliveryLabel(state, language);
  const last =
    state.last_fired_at_ms != null
      ? t("automation.list.last", { time: new Date(state.last_fired_at_ms).toLocaleTimeString(language) })
      : null;
  const riskyDraft = automationDraftNeedsReview(draft);
  const draftNoteId = reviewed && (stale || riskyDraft) ? `${phaseId}-note` : undefined;
  const closeDraftReview = () => {
    setReviewedDraft(null);
    draftActionRef.current?.focus({ preventScroll: true });
  };
  const onDraftKeyDown = (event: ReactKeyboardEvent) => {
    if (!draftNoteId || event.key !== "Escape" || event.defaultPrevented || event.repeat || isImeKey(event)) return;
    event.preventDefault();
    closeDraftReview();
  };
  const copyAction = stale
    ? reviewed ? "automation.draft.copyStale" : "automation.draft.reviewStale"
    : riskyDraft
      ? reviewed ? "notifications.action.copyReviewedDraft" : "notifications.action.reviewDraft"
      : "notifications.action.copyDraft";
  const actionLabel = (action: string) => t("automation.draft.actionFor", { action, target: props.label });
  // 기본은 한 줄(터미널·단계·횟수)이다 — 초안·검토·근거는 눌러서 본다.
  // 검토·복구·커밋·초안이 있는 행은 접지 않는다: 바로가기와 승인 단추가 가려지면 안 된다.
  const needsAction = needsIntervention(state) || aiFailure || reviewPending || partialRecovery || aiDraftReady || attention;
  const [expanded, setExpanded] = useState(false);
  const open = needsAction || expanded;
  return (
    <li data-cooldown={isCoolingDown(state) || undefined}
      data-draft-ready={(aiDraftReady && props.ruleStatus !== "ended") || undefined}
      id={`automation-target-${props.ruleId}-${state.session_id}`} tabIndex={-1}
      aria-labelledby={phaseId}
      aria-describedby={aiDraftReady ? `${phaseId}-draft` : undefined}
      className={`automation-target phase-${phase}${attention ? " attention" : ""}${state.reason_code === "ai-duplicate" || state.reason_code === "ai-no-step" ? " repeat-held" : ""}${open ? "" : " collapsed"}`}>
      {!needsAction && (
        <button type="button" className="automation-collapse-toggle" aria-expanded={open}
          aria-label={actionLabel(t(open ? "automation.list.collapse" : "automation.list.expand"))}
          onClick={() => setExpanded(!open)}>
          {t(open ? "automation.list.collapse" : "automation.list.expand")}
        </button>
      )}
      {props.leafId ? (
        <button type="button" className="automation-target-name" onClick={() => revealSession(state.session_id)}>
          {props.label}
        </button>
      ) : <span className="automation-target-name">{props.label}</span>}
      <span ref={phaseRef} id={phaseId} tabIndex={-1} role="group" aria-label={`${context} · ${phaseText}`}
        aria-describedby={state.review_status ? `${reviewTextId}-status` : ownerChanged ? reasonId : undefined}
        aria-live={props.aiWriter && !state.review_status && !targetAnnouncement(props.ruleStatus, state) ? "polite" : undefined}
        aria-atomic="true"
        className={`automation-phase phase-${phase}${attention ? " attention" : ""}`}>
        {phaseText}
      </span>
      {state.config_version != null && <span className="automation-target-detail">{t("automation.roll.version", {n: state.config_version})}</span>}
      {ownerChanged && (
        <span className="automation-target-detail" role="alert">
          {props.label} · <span id={reasonId}>{targetReason}</span>
        </span>
      )}
      {interrupted && props.ruleRevision != null && (
        <div key={JSON.stringify([props.ruleRevision, interrupted])} ref={interruptionRef} className="automation-target-detail">
          <p id={interruptionHintId}>{t("automation.interruption.hint")}</p>
          {[true, false].map(resume => {
            const label = t(resume ? "automation.interruption.resume" : "automation.interruption.cancel");
            return <button type="button" key={resume ? "resume" : "cancel"} aria-disabled={props.verifying || undefined}
              disabled={props.busy || (resume && ((!props.verifying && props.executionBlocked) || !!props.scopeHintId))}
              aria-label={actionLabel(label)} aria-describedby={`${reasonId} ${interruptionHintId}`}
              onClick={() => {
                if (props.verifying) return;
                phaseRef.current?.focus({ preventScroll: true });
                props.onInterruption(props.ruleId, state.session_id, props.ruleRevision!, interrupted, resume);
              }}>{label}</button>;
          })}
        </div>
      )}
      {state.phase === "paused" && state.reason_code === "left-unsent" && (
        <span className="automation-target-detail" role="alert">
          {t("automation.target.unsentLine", { target: props.label })}
        </span>
      )}
      {/* 자동 안내는 검색과 무관한 AutomationDelivery에서 대상 이름과 함께 한 번만 읽는다. */}
      {cancellation && (
        <span className="automation-target-detail" role="status" aria-atomic="true" aria-live="off">
          {props.label} · {cancellation}
        </span>
      )}
      {aiDraftReady ? (
        <span id={`${phaseId}-draft`} className="automation-target-detail" role="status" aria-atomic="true" aria-live="off">
          {state.draft_stale ? t("automation.target.promptChanged") : t("automation.target.draftReady")}
        </span>
      ) : null}
      {state.safety && <span className="automation-safety-decision" aria-live="polite" aria-atomic="true"
        id={`${reviewTextId}-policy`}>{safetyExplanation(state.safety, t)}</span>}
      {state.review_status ? (
        <output className={`automation-review-status review-${state.review_status}`} aria-label={context} aria-live="polite" aria-atomic="true">
          <span id={`${reviewTextId}-status`}>{reviewBadge}</span>
        </output>
      ) : null}
      {decisionError && (
        <span id={decisionError} className="automation-review-warning" role="alert">
          {t(decision?.phase === "conflict" ? "automation.review.planChanged" : "automation.review.unconfirmed")}
        </span>
      )}
      {editConflict && (
        <span className="automation-review-warning" id={`${reviewTextId}-conflict`} role="alert">
          {t("automation.review.editConflict")}
        </span>
      )}
      {state.pending_text != null ? (
        <figure ref={reviewTextRef} tabIndex={-1} data-pending-review={reviewPending || undefined} data-partial-recovery={partialRecovery || undefined} className="automation-review-text"
          aria-labelledby={reviewPending ? `${reviewTextId}-context` : partialRecovery ? `${reviewTextId}-recovery` : undefined}
          aria-describedby={partialRecovery ? `${reviewDescription} ${reviewTextId}-recovery-hint` : reviewDescription}>
          <code id={reviewTextId}>{state.pending_text}</code>
        </figure>
      ) : null}
      {state.pending_text != null && state.draft_stale ? (
        <output className="automation-review-stale"><span id={`${reviewTextId}-stale`}>
          {t(props.ruleStatus === "paused" ? "automation.review.regenerationStopped"
            : reviewPending && !props.onRegenerate ? "automation.review.staleManual" : "automation.review.stale")}
        </span></output>
      ) : null}
      {regeneration === "failed" && (
        <span id={`${reviewTextId}-regenerate-error`} className="automation-review-warning" role="alert">
          {t("automation.review.regenerationFailed")}
        </span>
      )}
      {reviewPending && (
        <span id={`${reviewTextId}-context`} className="automation-review-context">{reviewContext}</span>
      )}
      {reviewPending && <>
        <span id={`${reviewTextId}-approve-hint`} hidden>{primaryHint}</span>
        <span id={`${reviewTextId}-reject-hint`} hidden>{t("automation.review.rejectHint")}</span>
      </>}
      {failure && (
        <span className="automation-review-warning" role="status">
          {reviewPending && !state.draft_stale ? t("automation.review.failed", { reason: failure }) : failure}
        </span>
      )}
      {reviewPending && state.duplicate_proposal && (
        <span className="automation-review-warning" id={`${reviewTextId}-repeat`} role="status">
          {t("automation.feedback.repeated")}
        </span>
      )}
      {reviewPending && !state.draft_stale && multiline && (
        <span className="automation-review-multiline" id={`${reviewTextId}-multiline`}>{t("automation.review.multiline")}</span>
      )}
      {riskKey && (
        <div className="automation-review-warning">
          <strong id={`${reviewTextId}-risk`}>{t(state.safety ? "automation.safe.confirm" : automationDraftNeedsReview(state.pending_text) ? "automation.review.risk" : "automation.ver.thresholdReview")}</strong>
          <label className="automation-check">
            <input ref={confirmationRef} key={riskKey} type="checkbox" checked={!needsConfirmation} disabled={approvalLocked}
              aria-describedby={`${reviewTextId}-risk ${reviewTextId}-context ${reviewDescription}`}
              onChange={e => setConfirmedRisk(e.currentTarget.checked ? riskKey : null)} />
            {t("automation.review.confirmRisk")}
          </label>
        </div>
      )}
      {partialRecovery && (
        <span id={`${reviewTextId}-recovery`} className="automation-review-context">{recoveryContext}</span>
      )}
      {partialRecovery && (
        <span id={`${reviewTextId}-recovery-hint`} className="automation-review-context">{t(multiline ? "automation.recovery.multiline" : "automation.recovery.hint")}</span>
      )}
      {recoveryEdits && <div className="automation-fields">
        <PreviousFieldEdits edits={recoveryEdits} hint={t("automation.recovery.localEdits")} />
      </div>}
      {partialRecovery && <span id={`${reviewTextId}-undo-hint`} hidden>{t("automation.recovery.undoHint")}</span>}
      {partialRecovery && !multiline && !state.review_id ? (
        <span className="automation-target-detail" role="alert">{t("automation.review.unavailable")}</span>
      ) : null}
      {partialRecovery && !multiline && state.review_id ? (
        <button
          ref={undoRef}
          type="button"
          className="danger"
          disabled={undoLocked}
          aria-busy={deciding === "undo"}
          key={`undo-${state.review_id}`}
          aria-describedby={`${reviewDescription} ${reviewTextId}-recovery-hint ${reviewTextId}-undo-hint`}
          title={t("automation.recovery.undoHint")}
          aria-label={`${t("automation.recovery.undo")} · ${recoveryContext}`}
          onClick={undo}
        >
          {t("automation.recovery.undo")}
        </button>
      ) : null}
      {reviewPending && !state.review_id ? (
        <span className="automation-target-detail" role="alert">{t("automation.review.unavailable")}</span>
      ) : null}
      {reviewPending && state.review_id ? (
        <>
          {(state.draft_stale ? !!props.onRegenerate : !previewOnly) && <button
            ref={primaryRef}
            type="button"
            className="primary"
            disabled={approvalLocked || props.executionBlocked || !!props.scopeHintId || needsConfirmation || (!!feedback && !state.draft_stale)}
            key={`approve-${props.ruleRevision}-${riskKey ?? reviewKey}`}
            aria-busy={deciding === "approve" || regenerating}
            aria-details={`${reviewTextId}-status`}
            aria-describedby={approvalDescription}
            title={primaryHint}
            aria-label={`${primaryAction} · ${reviewContext}`}
            onClick={() => review(state.draft_stale ? "regenerate" : "approve")}
          >
            {primaryAction}
          </button>}
          <button
            ref={rejectRef}
            type="button"
            className="danger"
            disabled={reviewLocked}
            key={`reject-${reviewKey}`}
            aria-busy={deciding === "reject"}
            aria-details={`${reviewTextId}-status`}
            aria-describedby={[reviewDescription, appliedDescription, showFeedback && `${reviewTextId}-feedback`, `${reviewTextId}-reject-hint`].filter(Boolean).join(" ")}
            title={t("automation.review.rejectHint")}
            aria-label={`${t("automation.review.reject")} · ${reviewContext}`}
            onClick={() => review("reject")}
          >
            {t("automation.review.reject")}
          </button>
          {showFeedback && (
            <label className="automation-feedback">
              {t("automation.feedback.label")}
              <select ref={feedbackRef} key={reviewKey} disabled={reviewLocked} value={feedback ?? ""}
                aria-label={`${t("automation.feedback.label")} · ${reviewContext}`}
                aria-describedby={`${reviewTextId}-feedback`}
                onChange={e => setFeedback(e.target.value && reviewKey ? {
                  id: reviewKey, reason: e.target.value as AutomationFeedback,
                } : undefined)}>
                <option value="">{t("automation.feedback.none")}</option>
                {feedbackOptions.map(reason => <option key={reason} value={reason}>{t(`automation.feedback.${reason}`)}</option>)}
              </select>
              <small id={`${reviewTextId}-feedback`} role="status">
                {feedback ? t("automation.feedback.selected", { reason: t(`automation.feedback.${feedback}`) })
                  : t("automation.feedback.hint")}
              </small>
            </label>
          )}
        </>
      ) : null}
      {showFieldReview && reviewKey && state.review_id && state.pending_text && props.client && (
        <FieldReview key={reviewKey} sectionRef={fieldReviewRef} client={props.client} rule={props.ruleId} session={state.session_id}
          review={state.review_id} validationKey={validationKey} context={context} text={state.pending_text} submit={props.submit}
          reviewTextId={reviewTextId} onFocusIssue={focusInAutomation} scrollControl={scrollInAutomation}
          applied={!!state.fields_applied} awaitingReview={awaitingReview}
          disabled={props.busy || !!deciding || !!fieldMutation || reviewOutdated || !!feedback || (props.executionBlocked && !state.fields_applied)}
          open={fieldOpen} onOpen={open => setEditor(open ? { key: reviewKey, mode: "clean", client: props.client } : undefined)}
          previousEdits={previousEdits} onModified={onModified}
          onMutation={phase => {
            if (phase === "pending") {
              setApplyingKey(reviewKey);
              setConfirmedRisk(null);
              focusInAutomation(reviewTextRef.current);
            } else {
              setApplyingKey(current => current === reviewKey ? undefined : current);
            }
          }} />
      )}
      {aiFailure ? <span className="automation-target-detail">{t("automation.target.aiFailed")}</span> : null}
      {state.detail && aiFailure && phase === "watching" ? (
        <details className="automation-failure-detail">
          <summary>
            {t("automation.target.failureDetail")}
            <span aria-hidden="true" className="automation-target-detail" title={state.detail}>{state.detail}</span>
          </summary>
          <p id={`${phaseId}-detail`}>{state.detail}</p>
        </details>
      ) : state.detail ? (
        <span id={`${phaseId}-detail`} className="automation-target-detail" title={state.detail}>
          {state.detail}
        </span>
      ) : null}
      <span className="automation-target-fires">
        {props.steps != null
          ? t("automation.list.stepProgress", { done: Math.min(state.fires, props.steps), total: props.steps })
          : t("automation.list.fires", { n: state.fires })}
      </span>
      {next ? <span className="automation-target-when">{next}</span> : null}
      {last ? <span className="automation-target-when">{last}</span> : null}
      {delivery && <span className="automation-delivery-last">{delivery}</span>}
      {state.progress && props.aiWriter && <WorkProgress progress={state.progress} goal={props.goal} />}
      {state.progress?.last_commit && <span className="automation-commit-last" role="status">
        {t(state.progress.last_commit_by_ai ? "automation.commit.lastAi" : "automation.commit.last",
          { oid: state.progress.last_commit.slice(0, 10) })}
      </span>}
      {state.progress?.commit_index_warning && <span className="automation-commit-last automation-error" role="alert">
        {t("automation.commit.index")}
      </span>}
      {state.progress?.commit_mixed_blocked && <span className="automation-commit-last automation-error" role="alert">
        {t("automation.commit.mixedBlocked")}
      </span>}
      {state.progress?.commit_skipped && <span className="automation-commit-last" role="status">
        {t("automation.commit.skipped")}
      </span>}
      {state.progress?.commit && props.client?.automationCommit && (
        <CommitReview key={state.progress.last_commit} client={props.client} context={context}
          proposal={state.progress.commit} ruleId={props.ruleId} sessionId={state.session_id}
          disabled={props.busy || !!state.in_flight || props.executionBlocked || !!props.scopeHintId} />
      )}
      {canRetryAi ? (
        <button type="button" disabled={props.busy}
          aria-label={`${t("automation.target.retry")} · ${context}`}
          aria-describedby={state.detail ? `${phaseId} ${phaseId}-detail` : phaseId}
          onClick={() => {
            phaseRef.current?.focus({ preventScroll: true });
            props.onRetryAiTarget?.(props.ruleId, state.session_id);
          }}>
          {t("automation.target.retry")}
        </button>
      ) : null}
      {historyText && stale ? (
        <span className="automation-target-detail" role="status">
          {t("automation.draft.stale")}
        </span>
      ) : null}
      {historyText && stale && props.onRegenerate ? (
        <button
          type="button"
          aria-label={actionLabel(t("automation.draft.regenerate"))}
          disabled={props.busy || props.executionBlocked}
          onClick={() => {
            phaseRef.current?.focus({ preventScroll: true });
            props.onRegenerate?.(props.ruleId, state.session_id);
          }}
        >
          {t("automation.draft.regenerate")}
        </button>
      ) : null}
      {draft && draftNoteId ? (
        <span className="automation-target-detail" role="note" id={draftNoteId}
          ref={focusDraftNote} tabIndex={-1} onKeyDown={onDraftKeyDown}>
          {stale ? `${t("automation.draft.stale")} ` : ""}
          {riskyDraft ? `${t("notifications.draft.riskWarning")} ` : ""}
          <code>{draft}</code>
        </span>
      ) : null}
      {draft ? (
        <button type="button" ref={draftActionRef} aria-label={actionLabel(t(copyAction))}
          aria-describedby={draftNoteId} onKeyDown={onDraftKeyDown} onClick={() => void copyDraft(draft)}>
          {t(copyAction)}
        </button>
      ) : null}
      {draftNoteId && (
        <button type="button" ref={closeDraftRef} aria-label={actionLabel(t("automation.draft.closeReview"))}
          aria-keyshortcuts="Escape" onKeyDown={onDraftKeyDown} onClick={closeDraftReview}>
          {t("automation.draft.closeReview")}
        </button>
      )}
      {source && props.handoffRuleId && <button type="button" onClick={() =>
        useWorkbenchStore.getState().openModal({ kind: "handoff", source, automationRuleId: props.handoffRuleId })}>
        {reservation ? t("automation.handoff.reserved", { name: handoffTargetName(reservation.provider) }) : t("automation.handoff.choose")}
      </button>}
    </li>
  );
});

/**
 * 날짜·시간 칸은 브라우저가 앱 언어(lang)가 아니라 시스템 언어로 그린다 — 한국어 앱에서
 * "12/08/2026, 03:45 PM"을 읽고 시각을 정하게 된다. 고른 시각을 앱 언어로 한 번 더 쓴다.
 */
function PickedTime(props: { id: string; ms: number }): JSX.Element | null {
  const { language } = useI18n();
  if (!Number.isFinite(props.ms)) return null;
  const at = new Date(props.ms);
  // "+1분" 같은 바로 고르기는 초까지 채운다 — 그때는 초도 보인다.
  const text = at.toLocaleString(language, { dateStyle: "full", timeStyle: at.getSeconds() === 0 ? "short" : "medium" });
  return <small id={props.id} className="automation-hint">{text}</small>;
}

function CreationFailureCard({ spec, message, busy, labelFor, onRetry }: {
  spec: AutomationSpec;
  message: string;
  busy: boolean;
  labelFor: (sessionId: string) => string;
  onRetry: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const title = ruleTitle(spec, t);
  const target = spec.target.kind === "all" ? t("automation.list.targetsAll")
    : spec.target.session_ids.length === 1 ? labelFor(spec.target.session_ids[0])
      : t("automation.list.targetsCount", { n: spec.target.session_ids.length });
  return (
    <li className="automation-rule automation-creation-failure">
      <div className="automation-rule-head">
        <output className="automation-status">{t("automation.form.createFailed")}</output>
        <strong className="automation-rule-title" title={title}>{title}</strong>
        <div className="automation-rule-actions">
          <button type="button" disabled={busy} onClick={onRetry}
            aria-label={`${t("automation.form.retryCreate")} · ${title}`}>
            {t("automation.target.retry")}
          </button>
        </div>
      </div>
      <p className="automation-error" role="alert">{message}</p>
      <p className="automation-hint">{t("automation.form.createFailedHint")}</p>
      <div className="automation-rule-meta">{triggerSummary(spec.trigger, t)} · {target}</div>
    </li>
  );
}

function OnceRow(props: {
  item: ScheduledCommand;
  /** 요청이 진행 중이다 — 취소는 다시 눌리지 않는다. */
  busy: boolean;
  label: string;
  onCancel: (() => void) | null;
}): JSX.Element {
  const { t, language } = useI18n();
  const { item } = props;
  const pending = item.status === "pending" || item.status === "firing";
  // 기본은 한 줄 요약이다 — 긴 명령은 눌러서 전체를 본다.
  const [expanded, setExpanded] = useState(false);
  return (
    <li className={`automation-once-row status-${item.status}${expanded ? " expanded" : ""}`}>
      <span className="automation-once-status" tabIndex={-1} data-schedule-status={item.schedule_id}>
        {t(scheduleStatusKey(item.status, item.reason_code))}
      </span>
      <code className="automation-once-command" title={item.command}>
        {item.command}
      </code>
      <span className="automation-once-target">{props.label}</span>
      <span className="automation-once-when">
        {pending
          ? <Countdown once at={item.fire_at_ms} />
          : item.status === "fired" && item.fired_at_ms != null
            ? new Date(item.fired_at_ms).toLocaleTimeString(language)
            : (scheduleReasonText(item.reason_code, t) ?? "")}
      </span>
      {props.onCancel ? (
        <button type="button" disabled={props.busy} onClick={props.onCancel}>
          {t("schedule.list.cancel")}
        </button>
      ) : null}
      <button type="button" className="automation-collapse-toggle" aria-expanded={expanded}
        aria-label={`${t(expanded ? "automation.list.collapse" : "automation.list.expand")} · ${props.label}`}
        onClick={() => setExpanded(!expanded)}>
        {t(expanded ? "automation.list.collapse" : "automation.list.expand")}
      </button>
      {expanded ? <code className="automation-once-full">{item.command}</code> : null}
    </li>
  );
}

// 새 기록이 오면 제안별 배열은 모두 새로 생긴다. 같은 제안의 결과나 순서가 바뀐 행만 갱신한다.
function sameTimeline(previous?: AutomationChangedPayload[], next?: AutomationChangedPayload[]): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  return previous.every((item, index) => item === next[index]);
}

// 선택지가 사라져도 적용 중인 조건을 '모든 규칙'이나 '모든 대상'으로 표시하지 않는다.
export function historyFilterOptions(
  rules: Map<string, string>, targets: Set<string>, ruleId?: string | null, sessionId?: string,
) {
  if (ruleId && !rules.has(ruleId)) rules.set(ruleId, auditText(ruleId));
  if (sessionId) targets.add(sessionId);
  return { historyRules: rules, historyTargets: [...targets] };
}

export function HistoryFilterReset({ label, searchRef, statusRef, onReset, focus }: {
  label: string;
  searchRef: RefObject<HTMLInputElement>;
  statusRef: RefObject<HTMLSelectElement>;
  onReset: () => void;
  focus: (field: HTMLElement | null) => void;
}): JSX.Element {
  return (
    <button type="button" onClick={event => {
      // 초기화 버튼이 사라지기 전에 키보드 탐색을 이어 준다. 터치로는 화면 키보드를 열지 않는다.
      if (event.detail === 0) focus(searchRef.current ?? statusRef.current);
      onReset();
    }}>{label}</button>
  );
}

// 재조회 중에도 버튼을 유지해 키보드 초점이 문서로 빠지지 않게 한다.
export function HistoryPageReload({ status, onReload, label }: {
  status?: HistoryPageStatus;
  onReload: () => void;
  label: string;
}): JSX.Element {
  const { t } = useI18n();
  const noticeId = useId();
  const loading = status === "loading";
  return (
    <>
      <button type="button" aria-disabled={loading} aria-describedby={status === "failed" ? noticeId : undefined}
        onClick={() => { if (!loading) onReload(); }}>
        {label}
      </button>
      {status === "failed" && (
        <span className="automation-history-notice" role="status" id={noticeId}>
          {t("automation.history.archive.pageFailed")}
        </span>
      )}
    </>
  );
}

// 제안별 이력은 항상 발생 순서로 읽는다. 승인과 전송이 같은 밀리초여도
// 시각으로 다시 정렬하지 않고 데몬이 정한 순서를 보존한다.
export function proposalTimelines<T extends { audit?: { proposal_id: string } | null }>(
  history: readonly T[], oldestFirst: boolean,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (let i = 0; i < history.length; i++) {
    const entry = history[oldestFirst ? i : history.length - 1 - i];
    const id = entry.audit?.proposal_id;
    if (!id) continue;
    const group = groups.get(id) ?? [];
    group.push(entry);
    groups.set(id, group);
  }
  return groups;
}

// 기록에는 터미널 출력이 없다. 화면에 표시한 입력이나 실패 상세만 그대로 복사한다.
// 기록을 펼친 동안에만 복사 상태를 두어 다른 행의 갱신과 분리한다.
function HistoryResultCopy({ result, useDetail, name, time }: {
  result: string; useDetail: boolean; name: string; time: string;
}): JSX.Element | null {
  const { t } = useI18n();
  const [status, setStatus] = useState<"copying" | "copied" | "copyFailed" | null>(null);
  const warningId = useId();
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus(null), 3000);
    return () => clearTimeout(timer);
  }, [status]);

  if (!result.trim() || auditText(result).trim() === "[redacted]") return null;
  const warning = !useDetail && automationDraftNeedsReview(result);
  const target = t(useDetail ? "automation.history.copyDetail" : "automation.history.copyInput");
  const copy = async () => {
    if (status === "copying") return;
    setStatus("copying");
    setStatus(await copyText(result) ? "copied" : "copyFailed");
  };
  return (
    <div className="automation-history-copy">
      {warning && <span className="automation-review-warning" id={warningId}>{t("notifications.draft.riskWarning")}</span>}
      <button type="button" onClick={copy} aria-disabled={status === "copying"}
        aria-label={`${t("automation.history.copy")} · ${target} · ${name} · ${time}`}
        aria-describedby={warning ? warningId : undefined}>
        {t("automation.history.copy")}
      </button>
      <span aria-hidden="true">{target}</span>
      <span role="status" aria-atomic="true" className={status === "copyFailed" ? "automation-error" : undefined}>
        {status && t(`automation.history.${status}`)}
      </span>
    </div>
  );
}

const latestHistoryEvents = new WeakMap<readonly AutomationChangedPayload[], Map<string, AutomationChangedPayload>>();

function latestHistoryEvent(history: readonly AutomationChangedPayload[], ruleId: string, sessionId: string) {
  let latest = latestHistoryEvents.get(history);
  if (!latest) {
    latest = new Map();
    for (const item of history) {
      const key = JSON.stringify([item.rule_id, item.session_id]);
      if (!latest.has(key)) latest.set(key, item);
    }
    latestHistoryEvents.set(history, latest);
  }
  return latest.get(JSON.stringify([ruleId, sessionId]));
}

// 검색·정렬된 첫 행은 최신 실패가 아닐 수 있다. 데몬이 현재 대상과 함께 보낸
// 최근 기록에서 같은 규칙·세션의 마지막 이벤트임을 확인할 수 있을 때만 허용한다.
function historyRetrySpec(store: ReturnType<typeof useAutomationStore.getState>, entry: AutomationChangedPayload) {
  if (store.error !== null || !entry.event_id || !entry.session_id || entry.change !== "failed") return;
  const rule = store.rules.find(item => item.rule_id === entry.rule_id);
  if (rule?.status !== "active" || !rule.spec.writer || rule.spec.trigger.kind === "manual_context") return;
  const target = rule.targets.find(item => item.session_id === entry.session_id);
  if (!target || !canRetryAiTarget(target) || target.reason_code !== entry.reason_code) return;
  const latest = latestHistoryEvent(store.history, entry.rule_id, entry.session_id);
  if (latest?.event_id === entry.event_id) return rule.spec;
}

type RetryAi = (ruleId: string, sessionId: string) => void;

// 재실행을 접수하거나 대상이 바뀌면 호출 버튼이 사라질 수 있다. 취소·Escape는 기본 복귀를 유지한다.
function closeRetryToSummary(dialog: HTMLDialogElement) {
  if (!dialog.open) return;
  const summary = dialog.closest("details")?.querySelector("summary");
  dialog.close();
  if (summary) {
    summary.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (document.activeElement === summary) scrollInAutomation(summary, "if-needed");
    });
  }
}

function HistoryRetry({ entry, label, live, onRetry }: {
  entry: AutomationChangedPayload; label: string; live: boolean; onRetry?: RetryAi;
}): JSX.Element | null {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const spec = useAutomationStore(store => live ? historyRetrySpec(store, entry) : undefined);
  const [review, setReview] = useState<{ spec: AutomationRule["spec"]; retry: RetryAi } | null>(null);
  useLayoutEffect(() => {
    if (!review || !dialog.current) return;
    if (review.spec !== spec || review.retry !== onRetry) {
      closeRetryToSummary(dialog.current);
      setReview(null);
      flashToast(t("automation.error.rejected.automation_target_not_retryable"));
    } else if (!dialog.current.open) {
      showConfirmation(dialog.current);
    }
  }, [review, spec, onRetry, t]);

  if (!spec && !review) return null;
  const cancel = () => {
    dismissConfirmation(dialog.current, retryButton.current);
    setReview(null);
  };
  const confirm = () => {
    if (!review || !entry.session_id || !dialog.current?.open) return;
    closeRetryToSummary(dialog.current);
    setReview(null);
    if (review.retry !== onRetry || review.spec !== historyRetrySpec(useAutomationStore.getState(), entry)) {
      flashToast(t("automation.error.rejected.automation_target_not_retryable"));
      return;
    }
    // 기록의 텍스트는 잘리거나 가려질 수 있다. 현재 한 대상만 다시 작성하고 fire_now로 대체하지 않는다.
    review.retry(entry.rule_id, entry.session_id);
  };
  return (
    <>
      <button ref={retryButton} type="button" aria-haspopup="dialog" disabled={!spec || !onRetry}
        aria-label={`${t("automation.history.retry")} · ${label}`}
        onClick={() => spec && onRetry && setReview({ spec, retry: onRetry })}>
        {t("automation.history.retry")}
      </button>
      {review && (
        <dialog ref={dialog} className="automation-history-edit" aria-labelledby={id} aria-describedby={id + "-mode"}
          {...confirmationKeys(cancel)} onClose={() => setReview(null)}>
          <h3 id={id}>{t("automation.history.retryTitle", { target: label })}</h3>
          <p id={id + "-mode"}>
            {t("automation.history.retryHint", { rule: auditText(ruleTitle(review.spec, t)) })}{" "}
            {t(specFullAccess(review.spec) ? "automation.ai.directMode"
              : review.spec.writer?.policy?.safety?.low === "auto" ? "automation.safe.runHint" : review.spec.protected ? "automation.ai.approvalMode"
              : review.spec.submit ? "automation.ai.directMode" : "automation.ai.insertMode")}
          </p>
          <button type="button" aria-keyshortcuts="Escape" onClick={cancel}>{t("automation.history.cancel")}</button>
          <button type="button" aria-describedby={id + "-mode"} onClick={confirm}>{t("automation.history.retryConfirm")}</button>
        </dialog>
      )}
    </>
  );
}

const HistoryRow = memo(function HistoryRow(props: {
  entry: AutomationChangedPayload;
  timeFormat: Intl.DateTimeFormat;
  timeline?: AutomationChangedPayload[];
  client?: AutomationPageClient;
  revision?: string;
  ruleName?: string;
  manualContext: boolean;
  /** 입력이 들어간 터미널이 아직 열려 있는가 — 그러면 이름을 눌러 그곳으로 간다. */
  live: boolean;
  /** 이 기록의 규칙을 편집 폼으로 연다 — 요청이 진행 중이면 없다(이름은 눌리지 않는다). */
  onEditRule?: (id: string, opener: HTMLButtonElement) => void;
  onRetry?: RetryAi;
  labelFor: (sessionId: string) => string;
}): JSX.Element {
  const { t } = useI18n();
  const { entry } = props;
  const rowId = useId();
  const [expanded, setExpanded] = useState(false);
  const decision = entry.change === "updated" && (entry.reason_code === "approved" || entry.reason_code === "rejected")
    ? entry.reason_code : null;
  const linked = useProposal(props.client, props.revision, expanded ? entry.audit?.proposal_id : undefined);
  const timeline = linked?.rows ?? props.timeline;
  const next = timeline?.[timeline.findIndex(item => item.event_id === entry.event_id) + 1];
  const reasonText = (code: string | null | undefined) =>
    (props.manualContext ? contextFailureText(code, t) : null) ?? automationReasonText(code, t);
  const reason = decision !== "approved" ? reasonText(entry.reason_code)
    : !entry.audit || (props.client && !linked?.rows && !next) ? t("automation.history.approvalHint")
    : next?.change === "fired" ? t("automation.history.sent")
    : next?.change === "failed" || next?.reason_code === "no-progress"
      ? t("automation.history.failed", { reason: reasonText(next.reason_code) ?? t("automation.history.state.failed") })
    : t("automation.history.unconfirmed");
  const name = entry.name ?? props.ruleName ?? t("automation.title");
  const sessionId = entry.session_id ?? null;
  const at = new Date(entry.at_ms);
  const time = Number.isNaN(at.getTime()) ? at.toString() : props.timeFormat.format(at);
  // 보낸(보내려던) 텍스트 — 차례대로 보내기에서는 어느 단계였는지가 여기 보인다.
  const text = entry.text != null && entry.text !== "" ? entry.text : null;
  const useDetail = expanded && !!entry.detail?.trim() && (entry.change === "failed" || !text?.trim());
  const result = useDetail ? entry.detail : text;
  // 기본은 한 줄(시각·변경·규칙·대상·사유)이다 — 입력 내용과 근거는 눌러서 본다.
  const [open, setOpen] = useState(false);
  const [skipCollapseFocus, setSkipCollapseFocus] = useState(false);
  return (
    <li className={`automation-history-row change-${entry.change}${open ? "" : " collapsed"}`}>
      <span id={rowId + "-time"} className="automation-history-time">{time}</span>
      <span id={rowId + "-change"} className="automation-history-change">{t(decision ? `automation.review.${decision}` : historyStatus(entry) === "pending" ? "automation.history.state.pending" : changeKey(entry.change))}</span>
      {props.ruleName !== undefined ? (
        // 이 입력을 만든 규칙을 목록에서 찾지 않고 바로 고친다(규칙 카드의 "편집"과 같다).
        // 요청이 진행 중인 동안은 글자로 바꾸지 않고 눌리지 않게만 한다 — 깜빡이지 않게.
        <button
          type="button"
          id={rowId + "-rule"}
          className="automation-target-name automation-history-rule"
          title={t("automation.form.edit")}
          disabled={!props.onEditRule}
          onClick={e => props.onEditRule?.(entry.rule_id, e.currentTarget)}
        >
          {name}
        </button>
      ) : (
        <span id={rowId + "-rule"} className="automation-history-rule" title={name}>
          {name}
        </span>
      )}
      <details className="automation-history-text"
        onKeyDown={event => {
          if (event.key === "Escape" && expanded) setSkipCollapseFocus(true);
        }}
        onToggle={e => {
          setExpanded(e.currentTarget.open);
          if (e.currentTarget.open) {
            setOpen(true);
            setSkipCollapseFocus(false);
          }
        }}>
        <summary aria-labelledby={`${rowId}-details ${rowId}-rule ${rowId}-change ${rowId}-time${sessionId ? ` ${rowId}-target` : ""}`}>
          <span id={rowId + "-details"}>{t("automation.history.details")}</span>
        </summary>
        {text && <code>{text}</code>}
        {expanded && (
          <>
            {useDetail && <span className="automation-history-copy-detail">{entry.detail}</span>}
            {result && entry.reason_code !== "secret-prompt" && (
              <HistoryResultCopy result={result} useDetail={useDetail} name={name} time={time} />
            )}
            {entry.change === "failed" && sessionId && (
              <HistoryRetry entry={entry} live={props.live} label={auditText(props.labelFor(sessionId))} onRetry={props.onRetry} />
            )}
            <dl>
              <dt>{t("automation.history.timestamp")}</dt><dd><time dateTime={new Date(entry.at_ms).toISOString()}>{new Date(entry.at_ms).toISOString()}</time></dd>
              <dt>{t("automation.history.ruleId")}</dt><dd>{entry.rule_id}</dd>
              {entry.config_version != null && <><dt>{t("automation.roll.number")}</dt><dd>v{entry.config_version}</dd></>}
              {sessionId && <><dt>{t("automation.history.sessionId")}</dt><dd>{sessionId}</dd></>}
              {entry.event_id && <><dt>{t("automation.history.eventId")}</dt><dd>{entry.event_id}</dd></>}
              {entry.reason_code && <><dt>{t("automation.history.reason")}</dt><dd>{reason} ({entry.reason_code})</dd></>}
              {entry.audit && <>
                {entry.audit.fields && <><dt>{t("automation.fields.history")}</dt>
                  <dd>{entry.audit.fields.map((decision, i) => (i + 1) + " · " + t(`automation.fields.${decision}`)).join(" / ")}</dd></>}
                {entry.audit.safety && <><dt>{t("automation.ver.field.safety")}</dt>
                  <dd>{safetyExplanation(entry.audit.safety, t)}</dd></>}
                {entry.audit.feedback && <><dt>{t("automation.quality.reasons")}</dt><dd>{t(`automation.feedback.${entry.audit.feedback}`)}</dd></>}
                {entry.audit.duplicate && <><dt>{t("automation.feedback.repeatLabel")}</dt><dd>{t("automation.feedback.repeatDetail")}</dd></>}
                <dt>{t("automation.history.proposalId")}</dt><dd>{entry.audit.proposal_id}</dd>
                <dt>{t("automation.history.trigger")}</dt><dd>{t(`automation.history.trigger.${entry.audit.trigger}`)}</dd>
                <dt>{t("automation.history.delivery")}</dt><dd>{t(entry.audit.submit ? "automation.history.enter" : "automation.history.type")}</dd>
              </>}
            </dl>
            {props.client && entry.audit && !linked?.rows && (
              <span role="status">{t(linked ? "automation.history.archive.failed" : "automation.history.archive.loading")}</span>
            )}
            {timeline && (
              <ol aria-label={t("automation.history.timeline")}>
                {timeline.map(item => {
                  const status = historyStatus(item);
                  return <li key={item.event_id}>
                    <time dateTime={new Date(item.at_ms).toISOString()}>{props.timeFormat.format(item.at_ms)}</time>
                    {" · "}{t(status === item.change ? changeKey(item.change) : `automation.history.state.${status}`)}
                    {item.audit?.feedback && <> · {t(`automation.feedback.${item.audit.feedback}`)}</>}
                    {item.change === "failed" && item.reason_code && <> · {reasonText(item.reason_code)}</>}
                  </li>;
                })}
              </ol>
            )}
          </>
        )}
      </details>
      {sessionId ? (
        // 결과는 그 터미널에 있다 — 규칙 카드의 대상 행처럼 이름을 눌러 바로 가게 한다.
        // 닫힌 터미널은 갈 곳이 없으니 눌리지 않는 글자로 남긴다.
        props.live ? (
          <button
            type="button"
            id={rowId + "-target"}
            className="automation-target-name"
            title={t("search.journal.goto")}
            onClick={() => revealSession(sessionId)}
          >
            {auditText(props.labelFor(sessionId))}
          </button>
        ) : (
          <span id={rowId + "-target"} className="automation-history-target">{auditText(props.labelFor(sessionId))} · {sessionId.slice(-8)}</span>
        )
      ) : null}
      {reason ? <span className="automation-history-reason">{reason}</span> : null}
      {entry.detail && !useDetail ? (
        <span className="automation-history-detail" title={entry.detail}>
          {entry.detail}
        </span>
      ) : null}
      <button type="button" className="automation-collapse-toggle" aria-expanded={open}
        tabIndex={skipCollapseFocus ? -1 : undefined}
        aria-label={`${t(open ? "automation.list.collapse" : "automation.list.expand")} · ${name} · ${time}`}
        onClick={() => setOpen(!open)}>
        {t(open ? "automation.list.collapse" : "automation.list.expand")}
      </button>
    </li>
  );
}, (prev, next) =>
  shallow(prev.entry, next.entry) && prev.timeFormat === next.timeFormat && prev.ruleName === next.ruleName && prev.live === next.live
  && prev.onEditRule === next.onEditRule && prev.onRetry === next.onRetry && prev.labelFor === next.labelFor
  && prev.client === next.client && prev.revision === next.revision
  && sameTimeline(prev.timeline, next.timeline));

/** 주소의 서버(scheme·host·port). 주소가 아니면 null. */
function urlOrigin(raw: string): string | null {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

/** 저장된 주소와 고친 주소의 서버(scheme·host·port)가 다른가 — 데몬은 그때 저장된 키를 지운다. */
function originChanged(saved: string, edited: string): boolean {
  const next = urlOrigin(edited);
  return next !== null && next !== urlOrigin(saved);
}
