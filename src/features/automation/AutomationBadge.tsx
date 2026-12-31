import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import { ControllerContext } from "../../app/controllerContext";
import { cyclePanelTab } from "../../app/dialogFocus";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import type { AutomationFieldChoice } from "../../generated/AutomationFieldChoice";
import type { AutomationFieldReport } from "../../generated/AutomationFieldReport";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18n } from "../../i18n";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import type { DaemonClient } from "../daemon/client";
import { terminalNames } from "../notifications/terminalNames";
import { auditText } from "./auditMask";
import { reportError } from "./fieldReport";
import { automationFailureText } from "./automationLoopStatus";
import {
  automationDraftNeedsReview, automationReasonText, contextFailureText, paneAutomationSummary, paneReviewTarget,
  specFullAccess, textPreview,
} from "./automationSpec";
import {
  automationConnectionGuard, beginFieldMutation, fieldMutationFor, refreshIfCurrent, refreshReviewIfCurrent, reviewRequestFor, submitReview,
  useAutomationStore,
} from "./automationStore";
import { watchFireReceipts } from "./fireRecovery";
import "./automationBadge.css";

const labels = {
  ko: {
    writing: "AI 작성 중", draft: "초안 작성 중", ready: "초안 준비됨", review: "초안만 받기",
    cancelling: "취소 중", cancelled: "취소됨",
    pending: "전환 중", check: "초안 전환을 확인하지 못했습니다. 자동 입력 규칙과 터미널 입력줄을 확인하세요.",
    awaiting: "검토 대기", partial: "일부만 입력됨", failed: "자동 입력 오류", retrying: "재시도 대기",
    // "초안만 받기" 요청이 거절된 것인지, 결과를 확인하지 못한 것인지 나눈다.
    switchRuleChanged: "규칙이 그 사이 바뀌어 초안 전환 요청이 거절됐습니다. 자동 입력 화면에서 규칙을 확인한 뒤 다시 시도하세요.",
    switchBusy: "다른 요청이 처리 중이라 초안 전환 요청이 거절됐습니다. 잠시 뒤 다시 시도하세요.",
    switchRefused: (why: string) => `초안 전환 요청이 거절됐습니다. 규칙과 터미널 입력줄을 확인하세요. (사유: ${why})`,
    switchUnreachable: "초안 전환 요청이 실행 관리자에 닿았는지 확인하지 못했습니다. 규칙 상태와 터미널 입력줄을 확인하세요.",
    // pane 검토 창
    open: "검토", dialog: "AI 입력 검토", original: "AI 원문", line: (n: number) => `${n}번째 줄`,
    close: "닫기", preview: "검증", apply: "수정 적용", undo: "수정 적용 되돌리기", approve: "승인", insert: "승인(입력만)", reject: "거절",
    hint: (enter: boolean) => enter ? "승인하면 입력하고 Enter까지 보냅니다." : "승인하면 입력만 하고 Enter는 보내지 않습니다.",
    dirty: "수정 내용이 아직 적용되지 않았습니다. 검증한 뒤 적용하세요.",
    replacement: "새 AI 제안이 도착했습니다. 적용하면 편집 중인 내용이 새 원문으로 바뀝니다. 취소하면 작성한 내용을 유지합니다.",
    useProposal: "새 제안 적용", cancel: "취소", compare: "새 제안 다시 보기",
    differentLines: "새 원문의 줄 수가 달라 기존 내용을 검증할 수 없습니다. 필요한 내용을 복사한 뒤 새 제안을 다시 확인하세요.",
    applied: "수정이 적용된 원문입니다. 승인하면 이 내용으로 전송합니다. 다시 고치려면 적용을 되돌리세요.",
    // 길이 상한은 데몬이 두지 않는다 — 바이트 수만 알린다(상한 없음을 큰 숫자로 보여 주지 않는다).
    validated: (bytes: number) => `검증을 통과했습니다 (${bytes}바이트). 적용할 수 있습니다.`,
    confirmRisk: "위험한 명령일 수 있음을 확인했습니다",
    confirmHint: "위험 확인 칸을 체크해야 승인할 수 있습니다.",
    inactive: "규칙이 멈춰 있어 결정할 수 없습니다. 자동 입력 화면에서 재개하세요.",
    previewOnly: "이 제안은 미리보기만 허용됩니다. 승인할 수 없습니다.",
    tooManyLines: "줄이 너무 많아 이 창에서는 고칠 수 없습니다. 자동 입력 화면에서 줄별로 검토하세요.",
    noFields: "이 실행 관리자는 줄별 수정을 지원하지 않습니다. 원문 확인과 승인·거절만 할 수 있습니다.",
    validating: "수정 내용을 검증하는 중입니다.",
    applying: "수정 적용 결과를 확인하는 중입니다.", undoing: "수정 적용을 되돌리는 중입니다.",
    approving: "승인 요청을 처리하는 중입니다.", rejecting: "거절 요청을 처리하는 중입니다.",
    stale: "검토본이 바뀌었거나 이미 처리 중입니다. 목록을 다시 확인하세요.",
    mismatch: "응답을 이해하지 못해 적용하지 않았습니다. 목록을 다시 확인하세요.",
    changed: "검토본이 바뀌었거나 규칙이 멈춰 있어 처리하지 않았습니다. 목록을 다시 확인하세요.",
    conflict: "실행 충돌로 처리하지 않았습니다. 자동 입력 화면에서 다시 확인하세요.",
    retry: "필드 적용이 끝난 뒤 다시 시도하세요. 이번 요청은 접수되지 않았습니다.",
    unconfirmed: "처리 결과를 확인하지 못했습니다. 터미널을 확인한 뒤 다시 시도하세요.",
    requestBusy: "같은 검토본을 이미 처리하고 있습니다.",
    ruleChanged: "규칙이 그 사이 바뀌어 처리하지 않았습니다. 목록을 다시 확인하세요.",
    refused: (why: string) => `요청이 거절됐습니다. 목록을 다시 확인하세요. (사유: ${why})`,
    approved: "AI 입력을 승인했습니다.", rejected: "AI 입력을 거절했습니다.",
  },
  en: {
    writing: "AI writing", draft: "Drafting", ready: "Draft ready", review: "Draft only",
    cancelling: "Cancelling", cancelled: "Cancelled",
    pending: "Switching", check: "Could not confirm the switch to draft only. Check the rule and terminal input.",
    awaiting: "Review waiting", partial: "Partly typed", failed: "Auto input error", retrying: "Waiting to retry",
    switchRuleChanged: "The rule changed, so the switch to draft only was refused. Check the rule in the auto input screen and try again.",
    switchBusy: "Another request is in progress, so the switch to draft only was refused. Try again in a moment.",
    switchRefused: (why: string) => `The switch to draft only was refused. Check the rule and the terminal input line. (Reason: ${why})`,
    switchUnreachable: "Could not tell whether the switch to draft only reached the daemon. Check the rule state and the terminal input line.",
    open: "Review", dialog: "AI input review", original: "AI original", line: (n: number) => `Line ${n}`,
    close: "Close", preview: "Validate", apply: "Apply edits", undo: "Undo applied edits", approve: "Approve", insert: "Approve (type only)", reject: "Reject",
    hint: (enter: boolean) => enter ? "Approving types the input and sends Enter." : "Approving types the input without sending Enter.",
    dirty: "Your edits are not applied yet. Validate, then apply.",
    replacement: "A new AI proposal is available. Apply it to replace your edits or cancel to keep them.",
    useProposal: "Apply new proposal", cancel: "Cancel", compare: "Review new proposal again",
    differentLines: "The new proposal has a different number of lines. Copy any edits you need before reviewing it again.",
    applied: "This is the edited text. Approving sends exactly this. Undo the applied edits before editing again.",
    validated: (bytes: number) => `Validation passed (${bytes} bytes). You can apply the edits.`,
    confirmRisk: "I understand this may be a destructive command",
    confirmHint: "Tick the risk confirmation to approve.",
    inactive: "The rule is paused, so no decision can be made here. Resume it in the auto input screen.",
    previewOnly: "This proposal only allows a preview. It cannot be approved.",
    tooManyLines: "Too many lines to edit here. Review line by line in the auto input screen.",
    noFields: "This daemon does not support line edits. You can only read the original and approve or reject.",
    validating: "Validating the edits.",
    applying: "Checking the result of the applied edits.", undoing: "Undoing applied edits.",
    approving: "Approving the request.", rejecting: "Rejecting the request.",
    stale: "The review changed or is already being processed. Check the list again.",
    mismatch: "The reply could not be understood, so nothing was applied. Check the list again.",
    changed: "The review changed or the rule is paused, so nothing was done. Check the list again.",
    conflict: "An execution conflict stopped this. Check again in the auto input screen.",
    retry: "Nothing was accepted. Try again once the field update finishes.",
    unconfirmed: "The result could not be confirmed. Check the terminal before trying again.",
    requestBusy: "This review is already being processed.",
    ruleChanged: "The rule changed, so nothing was done. Check the list again.",
    refused: (why: string) => `The request was refused. Check the list again. (Reason: ${why})`,
    approved: "AI input approved.", rejected: "AI input rejected.",
  },
};

type Copy = (typeof labels)[keyof typeof labels];

/**
 * 요청 실패를 나눈다: 데몬이 코드로 거절한 것(규칙 변경·처리 중·그 밖), 그리고 답을 받지 못해
 * 결과를 확인하지 못한 것. 답을 받지 못한 것은 적용됐을 수도 있어 "거절"로 말하면 거짓말이 된다.
 */
function failureKind(error: unknown): { kind: "unconfirmed" | "ruleChanged" | "busy" | "refused"; why: string } {
  const failure = error as { code?: string; message?: string; details?: { reason_code?: string } } | null;
  const code = failure?.code;
  const reason = failure?.details?.reason_code;
  const why = reason ?? code ?? "";
  const deadline = code === "BUSY" && (reason === "rpc_deadline" || (reason === undefined && failure?.message === "rpc timed out"));
  if (!code || deadline || ["DAEMON_UNAVAILABLE", "TIMEOUT", "PROTOCOL_MISMATCH", "OUTCOME_UNKNOWN", "INPUT_OUTCOME_UNKNOWN"].includes(code)) {
    return { kind: "unconfirmed", why };
  }
  if (code === "REVISION_CONFLICT" || why === "automation_rule_changed") return { kind: "ruleChanged", why };
  if (code === "BUSY") return { kind: "busy", why };
  return { kind: "refused", why };
}

/**
 * 데몬이 `reason_code`로 알린 거절 중 이미 문구가 있는 것 — 자동 입력 화면(ruleRequestErrorText)처럼
 * 기계 코드 대신 풀어 쓴다. 모르는 코드는 원문 그대로(데몬이 새 코드를 보내도 거짓말하지 않는다).
 */
const KNOWN_REJECTIONS = new Set([
  "automation_paused", "automation_rule_missing", "automation_rule_not_running", "automation_target_missing",
  "automation_review_missing", "automation_review_not_pending", "automation_review_changed",
  "automation_review_stale", "automation_preview_only", "version_risk",
]);

function rejectionText(why: string, t: ReturnType<typeof useI18n>["t"]): string | null {
  return KNOWN_REJECTIONS.has(why) ? t(`automation.error.rejected.${why}`) : null;
}

/** 검토 창의 요청 실패 문구. */
function requestProblem(error: unknown, copy: Copy, t: ReturnType<typeof useI18n>["t"]): string {
  const { kind, why } = failureKind(error);
  return kind === "unconfirmed" ? copy.unconfirmed
    : kind === "ruleChanged" ? copy.ruleChanged
    : kind === "busy" ? copy.requestBusy
    : rejectionText(why, t) ?? copy.refused(why);
}

const failureReasons = new Set([
  "ai-empty-reply", "ai-error", "ai-rate-limited", "ai-not-configured", "write-failed", "input-blocked", "cli-not-reading",
]);

function paneWriter(rules: readonly AutomationRuleSnapshot[], sessionId: string) {
  let draft;
  let outcome;
  for (const rule of rules) {
    const { spec } = rule;
    if (!spec.writer || rule.status === "ended") continue;
    const target = rule.targets.find(item => item.session_id === sessionId);
    if (!target || target.phase === "done") continue;
    const name = spec.name;
    if (target.in_flight && target.reason_code === "ai-writing" && rule.status === "active") {
      const fullAccess = specFullAccess(spec);
      const protectedDraft = !fullAccess && "protected" in spec && spec.protected === true
        && !("policy" in spec.writer && spec.writer.policy != null);
      // pause_for_review pauses the entire rule. Never change other panes from this shortcut.
      const single = spec.target.kind === "sessions" && spec.target.session_ids.length === 1
        && spec.target.session_ids[0] === sessionId;
      return { name, phase: protectedDraft ? "draft" : "writing", enter: fullAccess || (!protectedDraft && spec.submit),
        id: rule.rule_id, revision: single && !protectedDraft && !fullAccess ? rule.rule_revision : undefined } as const;
    }
    if (target.in_flight && target.reason_code === "ai-review-writing") {
      draft = { name, phase: "draft" } as const;
    } else if (target.in_flight && target.reason_code === "ai-writing" && rule.status === "paused") {
      // 중단 요청만으로 미전송이 확정되지는 않는다.
      draft ??= { name, phase: "cancelling", message: "automation.target.cancelling" } as const;
    } else if (!draft && target.phase === "paused" && target.reason_code === "cli-draft" && rule.status === "paused") {
      draft = { name, phase: "ready" } as const;
    } else if (!target.in_flight) {
      // 데몬이 상세 설명 없이 사유 코드만 보내는 실패·취소도 배지에서 알린다.
      const reason = target.reason_code;
      if (reason === "ai-cancelled" && rule.status === "paused") {
        outcome ??= { name, phase: "cancelled", message: "automation.target.cancelled" } as const;
      // 작성이 취소된 채 멈춘 터미널은 사람이 재개·취소할 때까지 그대로다 — 평소 배지로 두면 돌고 있는 것처럼 보인다.
      } else if (target.phase === "paused"
        && (reason === "ai-input-cancelled" || reason === "ai-turn-cancelled" || reason === "ai-focus-changed"
          || reason === "ai-input-changed" || reason === "ai-owner-changed" || reason === "ai-shell-changed")) {
        outcome ??= { name, phase: "cancelled", message: `automation.reason.${reason}` } as const;
      } else if (rule.status === "active" && target.phase === "held" && reason === "ai-rate-limited") {
        outcome ??= { name, phase: "retrying", message: "automation.reason.ai-rate-limited" } as const;
      } else if (rule.status === "active" && reason && failureReasons.has(reason)) {
        outcome = { name, phase: "failed", reason, manual: spec.trigger.kind === "manual_context" } as const;
      }
    }
  }
  return draft ?? outcome;
}

/**
 * pane에서 여는 검토 창 — 대기 원문을 보고, 줄을 고쳐 적용하고, 승인·거절한다.
 * 같은 규칙과 터미널에서 새 제안이 와도 직접 고친 줄은 유지한다. 검토 대상이 사라지면 닫힌다.
 */
function PaneReviewDialog({ sessionId, client, opener, fallback, onClose, announce, isCurrent, savedDraft }: {
  savedDraft: DraftSlot;
  sessionId: string;
  client: DaemonClient;
  opener: RefObject<HTMLButtonElement | null>;
  fallback: RefObject<HTMLButtonElement | null>;
  onClose: (reason?: "empty") => void;
  announce: (kind: "approved" | "rejected", text: string) => void;
  isCurrent: () => boolean;
}) {
  const review = useAutomationStore(s => paneReviewTarget(s.rules, sessionId));
  const pending = review !== null;
  useEffect(() => { if (!pending) onClose("empty"); }, [pending, onClose]);
  // 결정하면 같은 터미널에서 기다리던 다른 규칙의 제안이 같은 자리에 바로 들어온다 — 그 시각을 적어 둔다.
  const shown = useRef<{ ruleId: string; replacedAt: number } | null>(null);
  if (!review) return null;
  const { rule, target } = review;
  if (shown.current?.ruleId !== rule.rule_id) {
    shown.current = { ruleId: rule.rule_id, replacedAt: shown.current ? performance.now() : -Infinity };
  }
  const identity = JSON.stringify([rule.rule_id, target.session_id, !!target.fields_applied]);
  return <PaneReviewEditor key={identity} rule={rule} target={target} client={client} savedDraft={savedDraft}
    replacedAt={shown.current.replacedAt}
    opener={opener} fallback={fallback} onClose={onClose} announce={announce} isCurrent={isCurrent} />;
}

type PaneReviewProps = {
  savedDraft: DraftSlot;
  rule: AutomationRuleSnapshot;
  target: AutomationTargetState;
  client: DaemonClient;
  opener: RefObject<HTMLButtonElement | null>;
  fallback: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  announce: (kind: "approved" | "rejected", text: string) => void;
  isCurrent: () => boolean;
  /** 열려 있던 창에 다른 규칙의 제안이 바뀌어 들어온 시각(`performance.now`). 처음 연 제안은 -Infinity. */
  replacedAt: number;
};

type PaneDraft = { original: string | null; lines: string[]; fillable: boolean[]; keptEdits?: boolean };
type DraftSlot = { current: { key: string; draft: PaneDraft; currentConnection: () => boolean } | null };
function draftKey(ruleId: string, target: AutomationTargetState) {
  return JSON.stringify([ruleId, target.session_id, target.review_id, target.pending_text, target.pending_submit, !!target.fields_applied]);
}
type PaneEditorProps = PaneReviewProps & {
  draft?: PaneDraft;
  setDraft: (draft?: PaneDraft) => void;
};

function PaneReviewEditor(props: PaneReviewProps) {
  // 검토 ID가 바뀌어도 편집한 줄만 남긴다. 검증·위험 확인·요청 결과는 이전 검토본에 속한다.
  const [draft, setDraft] = useState<PaneDraft | undefined>(() => {
    const saved = props.savedDraft.current;
    return saved?.currentConnection() && saved.key === draftKey(props.rule.rule_id, props.target) ? saved.draft : undefined;
  });
  useLayoutEffect(() => { props.savedDraft.current = null; }, [props.savedDraft]);
  const { pending_text: text, review_id } = props.target;
  // 줄 수가 같을 때만 손대지 않은 빈칸을 채운다. 다음 제안이 와도 이미 채운 값은 유지한다.
  if (draft && text && text !== draft.original && review_id != null && props.client.automationFields) {
    const parts = text.split("\n");
    if (parts.length <= 32 && parts.length === draft.lines.length) {
      const lines = draft.lines.map((line, i) =>
        draft.fillable[i] && !line && /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(parts[i]) ? parts[i] : line);
      if (lines.some((line, i) => line !== draft.lines[i])) setDraft({ ...draft, lines });
    }
  }
  return <PaneReviewState key={props.target.review_id} {...props} draft={draft} setDraft={setDraft} />;
}

function PaneReviewState(props: PaneEditorProps) {
  const { rule, target } = props;
  // 같은 검토본의 폼이 교체되어도 진행 중인 요청의 결과를 새 폼에서 알린다.
  const [problem, setProblem] = useState("");
  const [outcome, setOutcome] = useState<"" | "refused" | "unconfirmed">("");
  const key = JSON.stringify([rule.rule_id, target.review_id, target.pending_text, target.pending_submit,
    !!target.fields_applied, !!target.draft_stale, target.config_version, !!target.risk_confirmation_required, target.safety]);
  return <PaneReviewForm key={key} {...props}
    problem={problem} setProblem={setProblem} outcome={outcome} setOutcome={setOutcome} />;
}

function PaneReviewForm({ rule, target, client, opener, fallback, onClose, announce, isCurrent, replacedAt,
  draft, setDraft, savedDraft, problem, setProblem, outcome, setOutcome }: PaneEditorProps & {
  problem: string;
  setProblem: (value: string) => void;
  outcome: "" | "refused" | "unconfirmed";
  setOutcome: (value: "" | "refused" | "unconfirmed") => void;
}) {
  const { language, t } = useI18n();
  const copy = labels[language];
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const compositionKeys = useCompositionKeys();
  // 창은 화면 가운데에 떠서 어느 터미널의 제안인지 보이지 않는다 — 자동 입력 화면·알림과 같은 이름으로 밝힌다.
  const terminal = useWorkbenchStore(s => terminalNames(s.tabs, s.panes).get(scopedSessionKey(undefined, target.session_id)));
  // 처리 중 재진입은 렌더 상태만으로 막지 않는다 — 같은 틱에 들어온 두 번째 호출이 finally에서 상태를 되돌릴 수 있다.
  const deciding = useRef(false);
  const rejectOrigin = useRef<HTMLButtonElement | null>(null);
  const reviewId = target.review_id;
  const original = target.pending_text ?? "";
  const parts = original.split("\n");
  // 데몬은 줄마다 한 행으로 본다(32줄을 넘으면 원문 전체가 한 행). 그 모델 그대로 요청한다.
  const originalLines = parts.length > 32 ? [original] : parts;
  // 승인 안내는 자동 입력 화면과 같이 규칙 설정을 참고하되, 수정 요청에는 명시된 Enter만 허용한다.
  const approvalSubmits = target.pending_submit ?? (rule.spec.submit || specFullAccess(rule.spec));
  const submit = target.pending_submit === true;
  const editable = parts.length <= 32 && reviewId != null && !!client.automationFields;
  const lines = draft?.lines ?? originalLines;
  const comparing = !!draft && draft.original !== original;
  // 검증 요청에는 새 원문의 줄마다 정확히 한 선택이 필요하다. 줄을 임의로 합치거나 버리지 않는다.
  const differentLines = !!draft && parts.length !== lines.length;
  const editingBlocked = comparing || differentLines;
  const [report, setReport] = useState<AutomationFieldReport>();
  const [phase, setPhase] = useState<"idle" | "preview" | "apply" | "undo" | "approve" | "reject">("idle");
  const [confirmed, setConfirmed] = useState(false);
  const mutation = useAutomationStore(s => reviewId != null ? fieldMutationFor(s, rule.rule_id, target.session_id, reviewId) : undefined);
  // 처리 중 여부는 폼이 아니라 스토어에서 읽는다 — 요청이 끝나기 전에 검토본이 바뀌어 폼이 교체되면 새 폼은 그 요청을 모른다.
  // 모른 채로 두면 "처리 중"인데도 다시 보낼 수 있고, 보낸 요청은 "이미 처리 중"을 거절로 잘못 알린다.
  const request = useAutomationStore(s => reviewId != null ? reviewRequestFor(s, rule.rule_id, target.session_id, reviewId) : undefined);
  const decidingNow = request?.phase === "pending";
  const busy = phase !== "idle" || mutation !== undefined || decidingNow;
  // 요청이 끝나기 전에는 닫지 않는다 — 교체된 폼에서도 같은 기준으로 막는다.
  const closable = phase === "idle" && !decidingNow && (!mutation || mutation.committed);
  const dirty = differentLines || lines.some((line, i) => line !== originalLines[i]);
  const masked = lines.some(line => line === "[redacted]") || originalLines.some(line => line === "[redacted]");
  const choices: AutomationFieldChoice[] = lines.map((line, i) => line === originalLines[i] ? { kind: "accept" } : { kind: "edit", text: line });
  const stale = target.draft_stale === true;
  const previewOnly = target.safety?.action === "preview";
  const inactive = rule.status !== "active";
  const needsConfirm = target.risk_confirmation_required === true || automationDraftNeedsReview(original);
  // 적용하지 않은 수정이 있는 동안에는 승인할 수 없다 — 화면에 없는 원문이 전송되면 안 된다.
  const canDecide = !busy && !inactive && !stale && !previewOnly && !comparing && !dirty && (!needsConfirm || confirmed);
  // 처리 중 안내가 가장 먼저다 — 다른 화면이 보낸 요청이 끝나기 전에는 지난 오류 문구가 그 상태를 가리지 않는다.
  const message = decidingNow
    ? (request?.action === "approve" ? copy.approving : request?.action === "reject" ? copy.rejecting : copy.requestBusy)
    : problem !== "" ? (comparing ? `${copy.replacement} ${problem}` : problem)
    : phase === "preview" ? copy.validating
    : phase === "undo" ? copy.undoing
    : mutation?.committed ? copy.unconfirmed
    : mutation ? copy.applying
    : phase === "approve" ? copy.approving
    : phase === "reject" ? copy.rejecting
    : comparing ? copy.replacement
    : differentLines ? copy.differentLines
    : reviewId == null ? t("automation.review.unavailable")
    : stale ? t("automation.review.stale")
    : previewOnly ? copy.previewOnly
    : inactive ? copy.inactive
    : !editable ? (client.automationFields ? copy.tooManyLines : copy.noFields)
    : masked ? t("automation.fields.sensitive")
    : report ? (report.issue ? t(`automation.fields.${report.issue}`) : copy.validated(report.bytes))
    : dirty ? copy.dirty
    : target.fields_applied ? copy.applied
    : needsConfirm && !confirmed ? copy.confirmHint
    : copy.hint(approvalSubmits);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    // 진입 포커스는 창 자신에 둔다 — showModal 기본값은 첫 편집칸에 커서를 두어, 첫 Enter가 줄바꿈이 되고 첫 키가 초안을 고친다.
    element.focus({ preventScroll: true });
    return () => {
      // 사용자가 이미 다른 곳으로 이동했다면 늦은 상태 변경으로 초점을 빼앗지 않는다.
      const active = document.activeElement;
      const shouldRestore = active === document.body || element.contains(active);
      element.close();
      if (shouldRestore) {
        const button = [opener.current, fallback.current].find(item => item?.isConnected &&
          !item.matches(":disabled") && !item.closest('[hidden], [inert], [aria-hidden="true"]'));
        button?.focus({ preventScroll: true });
      } else if (active instanceof HTMLElement && active.isConnected && document.activeElement !== active) {
        // 브라우저가 dialog.close()에서 호출 위치를 복원했더라도 이미 옮긴 초점은 유지한다.
        active.focus({ preventScroll: true });
      }
    };
  }, [opener, fallback]);

  useLayoutEffect(() => {
    const active = document.activeElement;
    if (busy && (active === document.body || (dialog.current?.contains(active) && active?.matches(":disabled")))) {
      dialog.current?.focus({ preventScroll: true });
    }
    // 창 자체의 Enter는 승인이다. 거절 실패 뒤 Enter가 같은 버튼에서 재시도되도록 한다.
    if (!busy && rejectOrigin.current) {
      if (active === dialog.current) rejectOrigin.current.focus();
      rejectOrigin.current = null;
    }
  }, [busy]);

  /** 요청 실패를 문구와 종류로 함께 남긴다 — 종류는 낭독 영역(data-outcome)에 그대로 노출된다. */
  function reportFailure(error: unknown) {
    setOutcome(failureKind(error).kind === "unconfirmed" ? "unconfirmed" : "refused");
    setProblem(requestProblem(error, copy, t));
  }

  function edit(next: string[]) {
    const fillable = next.map((line, i) => line === "" && lines[i] === "" && (draft?.fillable[i] ?? true));
    setDraft(next.some((line, i) => line !== originalLines[i]) ? { ...draft, original, lines: next, fillable } : undefined);
    setReport(undefined);
    setProblem("");
    setOutcome("");
  }

  // setRangeText는 input 이벤트 없이 표시값을 바꿀 수 있다. 이전 검증으로 보내지 않는다.
  function syncEditorChanges() {
    if (!editable || !dialog.current) return false;
    const fields = dialog.current.querySelectorAll("textarea");
    if (lines.every((line, i) => fields[i]?.value === line)) return false;
    if (target.fields_applied) {
      fields.forEach((field, i) => { field.value = lines[i]; });
    } else {
      edit(Array.from(fields, field => auditText(field.value)));
    }
    setConfirmed(false);
    return true;
  }

  // 새 제안이 편집기를 교체하기 전에 input 없이 바뀐 표시값도 기존 초안에 반영한다.
  useLayoutEffect(() => {
    if (!editable || editingBlocked || target.fields_applied || busy) return;
    return useAutomationStore.subscribe((next, previous) => {
      if (next.rules !== previous.rules) syncEditorChanges();
    });
  });

  function dismiss() {
    if (!closable) return;
    // 같은 제안을 다시 열 때만 수정값을 복구한다. 검증 결과와 위험 확인은 창과 함께 폐기한다.
    if (draft && editable && !target.fields_applied && !masked && report?.issue !== "sensitive" &&
        auditText(lines.join("\n")) !== "[redacted]") {
      savedDraft.current = { key: draftKey(rule.rule_id, target), draft, currentConnection: automationConnectionGuard(client) };
    }
    onClose();
  }

  function resolveProposal(apply: boolean) {
    setDraft(apply || !dirty || !draft ? undefined : { ...draft, original, lines, keptEdits: true });
    if (apply) {
      setReport(undefined);
      setProblem("");
      setOutcome("");
    }
    dialog.current?.querySelector<HTMLElement>(editable ? "textarea" : "footer button")?.focus();
  }

  async function preview() {
    if (!client.automationFields || reviewId == null || busy || editingBlocked || target.fields_applied) return;
    if (syncEditorChanges()) return;
    setPhase("preview");
    setProblem("");
    setOutcome("");
    try {
      const result = await client.automationFields({
        rule_id: rule.rule_id, session_id: target.session_id, review_id: reviewId, action: "preview", choices, submit,
      });
      if (reportError(result, { lines: originalLines, choices, submit })) {
        setReport(undefined);
        setProblem(copy.mismatch);
      } else if (result.issue === "sensitive" || (result.text !== null && auditText(result.text) === "[redacted]")) {
        setReport({ ...result, text: null, issue: "sensitive" });
      } else {
        setReport(result);
      }
    } catch (error) {
      setReport(undefined);
      reportFailure(error);
    } finally {
      setPhase("idle");
    }
  }

  async function mutate(action: "apply" | "undo") {
    if (!client.automationFields || reviewId == null || busy || inactive || editingBlocked) return;
    if (action === "apply" && syncEditorChanges()) return;
    if (action === "undo" ? !target.fields_applied
      : target.fields_applied || !report || report.issue !== null || report.text === null) return;
    const finish = beginFieldMutation(client, rule.rule_id, target.session_id, reviewId);
    if (!finish) {
      setProblem(copy.stale);
      return;
    }
    setPhase(action);
    setProblem("");
    setOutcome("");
    let committed = false;
    try {
      const result = await client.automationFields({
        rule_id: rule.rule_id, session_id: target.session_id, review_id: reviewId, action,
        choices: action === "undo" ? [] : choices, submit: action === "undo" ? false : submit,
      });
      // 성공으로 응답한 요청은 본문이 달라도 같은 검토본에 다시 보내지 않는다.
      committed = result?.issue === null;
      if (reportError(result, action === "apply" ? { lines: originalLines, choices, submit } : undefined)) {
        setReport(undefined);
        setOutcome("unconfirmed");
        setProblem(copy.unconfirmed);
      } else if (result.issue !== null) {
        setReport(undefined);
        setProblem(t(`automation.fields.${result.issue}`));
      }
    } catch (error) {
      setReport(undefined);
      reportFailure(error);
    } finally {
      // 응답이 유실돼도 데몬은 반영했을 수 있다. 다시 보내지 않고 목록으로 맞춘다.
      await refreshReviewIfCurrent(client).catch(() => { setOutcome("unconfirmed"); setProblem(copy.unconfirmed); });
      finish(committed);
      setPhase("idle");
    }
  }

  async function decide(action: "approve" | "reject") {
    if (reviewId == null || busy || deciding.current) return;
    // 앞 제안에 누른 승인·거절의 나머지(더블클릭·연타)다 — 방금 바뀌어 들어온 제안은 아직 읽지 않았다.
    if (performance.now() - replacedAt < 500) return;
    if (action === "approve" && syncEditorChanges()) return;
    deciding.current = true;
    setPhase(action);
    setProblem("");
    setOutcome("");
    try {
      const result = await submitReview(client, {
        rule_id: rule.rule_id, action, session_id: target.session_id, review_id: reviewId,
        ...(action === "approve" && target.risk_confirmation_required === true && confirmed ? { risk_confirmed: true } : {}),
      }, rule);
      if (result === "confirmed") {
        if (!isCurrent()) return;
        // 후속 조회를 기다리는 동안 같은 창에서 다음 제안을 편집하고 있을 수 있다.
        const current = paneReviewTarget(useAutomationStore.getState().rules, target.session_id);
        if (current && (current.rule.rule_id !== rule.rule_id || current.target.review_id !== reviewId)) return;
        flashToast(action === "approve" ? copy.approved : copy.rejected);
        // 창이 닫히면 안쪽 낭독 영역도 사라진다 — 결과는 pane 낭독 영역에 남긴다.
        announce(action === "approve" ? "approved" : "rejected", action === "approve" ? copy.approved : copy.rejected);
        onClose();
        return;
      }
      if (result === "changed") { setOutcome("refused"); setProblem(copy.changed); }
      else if (result === "conflict") { setOutcome("refused"); setProblem(copy.conflict); }
      else if (result === "retry") { setOutcome("refused"); setProblem(copy.retry); }
      else if (result === "unconfirmed") { setOutcome("unconfirmed"); setProblem(copy.unconfirmed); }
      // busy: 같은 검토본의 요청이 이미 처리 중이다 — 거절이 아니라 스토어에서 읽은 처리 중 문구가 그대로 맡는다.
      // superseded: 검토본이 교체됐다 — 화면이 새 상태를 보여 준다.
    } catch (error) {
      reportFailure(error);
    } finally {
      deciding.current = false;
      setPhase("idle");
    }
  }

  return (
    <dialog ref={dialog} className="pane-review-dialog" tabIndex={-1} aria-modal="true"
      aria-labelledby={id + "-title"} aria-describedby={id + "-status"}
      {...compositionKeys}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Tab") {
          if (!event.ctrlKey && !event.metaKey && !event.altKey) cyclePanelTab(event);
          return;
        }
        // Esc는 편집칸·버튼 안에서도 닫기 요청이다. 요청을 처리하는 동안에는 닫지 않는다.
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) dismiss();
          return;
        }
        if (event.key !== "Enter" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        // 편집칸의 줄바꿈과 버튼 실행은 그대로 둔다 — 승인은 그 밖에서 누른 Enter만 받는다.
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("textarea, input, select, button, a[href], [contenteditable]")) return;
        event.preventDefault();
        // 검토 버튼에서 누른 Enter가 창으로 포커스가 옮겨진 뒤 반복될 수 있다.
        if (!event.repeat && canDecide) void decide("approve");
      }}>
      <h2 id={id + "-title"}>{copy.dialog} · {rule.spec.name.trim() || rule.rule_id}{terminal ? ` · ${terminal}` : ""}</h2>
      <div id={id + "-original"}>{copy.original}</div>
      <pre id={id + "-original-text"} aria-labelledby={id + "-original"}>{original}</pre>
      {(editable || draft) && lines.map((line, i) => (
        <label key={i} htmlFor={`${id}-line-${i + 1}`}>
          {copy.line(i + 1)}
          <textarea id={`${id}-line-${i + 1}`} value={line} rows={2} spellCheck={false} autoComplete="off"
            disabled={busy} readOnly={!!target.fields_applied || editingBlocked || !editable}
            aria-describedby={id + "-status"} onChange={event =>
              edit(lines.map((value, index) => index === i ? auditText(event.target.value) : value))} />
        </label>
      ))}
      {needsConfirm && (
        <label className="pane-review-risk" htmlFor={id + "-risk"}>
          <input id={id + "-risk"} type="checkbox" checked={confirmed} disabled={busy || editingBlocked}
            onChange={event => setConfirmed(event.target.checked)} />
          {copy.confirmRisk}
        </label>
      )}
      <p id={id + "-status"} role="status" aria-live="polite" aria-atomic="true" data-outcome={decidingNow ? "" : outcome}>{message}</p>
      <footer role="group" aria-labelledby={id + "-title"} aria-busy={!closable}>
        <button type="button" aria-keyshortcuts={closable ? "Escape" : undefined} onClick={dismiss} disabled={!closable}>{copy.close}</button>
        {comparing && <>
          <button type="button" disabled={busy} onClick={() => resolveProposal(true)}>{copy.useProposal}</button>
          <button type="button" disabled={busy} onClick={() => resolveProposal(false)}>{copy.cancel}</button>
        </>}
        {!comparing && draft?.keptEdits && <button type="button" disabled={busy} onClick={() => {
          setDraft({ ...draft, original: null, lines });
          dialog.current?.focus();
        }}>{copy.compare}</button>}
        {/* 검증 중에는 preview의 busy 검사로 재실행을 막는다. 창으로 초점이 이동하면 다음 Enter가 승인이 된다. */}
        {editable && !target.fields_applied && <button type="button" onClick={() => void preview()}
          aria-disabled={phase === "preview" || undefined}
          disabled={(busy && phase !== "preview") || masked || editingBlocked}>{copy.preview}</button>}
        {editable && !target.fields_applied && <button type="button" onClick={() => void mutate("apply")}
          disabled={busy || editingBlocked || masked || !report || report.issue !== null || report.text === null}>{copy.apply}</button>}
        {target.fields_applied && client.automationFields && reviewId != null &&
          <button type="button" onClick={() => void mutate("undo")} disabled={busy || inactive}>{copy.undo}</button>}
        <button type="button" className="danger" onClick={event => {
          if (document.activeElement === event.currentTarget) rejectOrigin.current = event.currentTarget;
          void decide("reject");
        }}
          disabled={busy || comparing || inactive || reviewId == null}>{copy.reject}</button>
        <button type="button" className="primary" onClick={() => void decide("approve")}
          disabled={!canDecide}>{approvalSubmits ? copy.approve : copy.insert}</button>
      </footer>
    </dialog>
  );
}

export function AutomationBadge({ leafId, sessionId }: { leafId: string; sessionId: string }): JSX.Element | null {
  const { language, t } = useI18n();
  const copy = labels[language];
  const client = useContext(ControllerContext)?.hostManager?.local;
  const hostId = useWorkbenchStore((s) => s.panes[leafId]?.hostId);
  const local = normalizeHostId(hostId) === "local";
  const {
    count, heldReason, connectionReason,
    reviewText, reviewStale, reviewPartial, reviewRule, failureReason, failureDetail,
  } = useAutomationStore(
    useShallow(s => paneAutomationSummary(s.rules, local ? sessionId : null)),
  );
  const current = useAutomationStore(useShallow(s => local && !s.error ? paneWriter(s.rules, sessionId) : undefined));
  // 같은 터미널의 다른 규칙에 검토할 입력이나 오류가 있으면 지난 결과로 가리지 않는다.
  const writer = (current?.phase === "failed" || current?.phase === "cancelled" || current?.phase === "retrying")
    && (reviewText !== null || connectionReason || failureDetail !== null)
    ? undefined : current;
  // 전체 목록 조회는 분할 pane 수와 무관하게 한 창에 한 번만 한다.
  const focused = useWorkbenchStore(s => s.focusedLeafId === leafId);
  useEffect(() => {
    if (!focused || !client) return;
    let timer: number | undefined;
    const stop = watchFireReceipts(id => {
      if (!useAutomationStore.getState().rules.some(rule => rule.rule_id === id && rule.spec.writer)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { void refreshIfCurrent(client); }, 600);
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, [client, focused]);

  const manage = useRef<HTMLButtonElement>(null);
  const shortcut = useRef<HTMLButtonElement | null>(null);
  const bindShortcut = useCallback((button: HTMLButtonElement | null) => {
    if (!button && shortcut.current === document.activeElement) manage.current?.focus({ preventScroll: true });
    shortcut.current = button;
  }, []);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const savedDraft = useRef<DraftSlot["current"]>(null);
  useLayoutEffect(() => { savedDraft.current = null; }, [sessionId, client, reviewText]);
  const request = useRef(false);
  const [pending, setPending] = useState(false);
  const activeWindow = useRef<{ sessionId: string; client: DaemonClient } | null>(null);
  const currentConnection = useRef({ sessionId, client });
  currentConnection.current = { sessionId, client };
  const [reviewWindow, setReviewWindow] = useState<{ sessionId: string; client: DaemonClient } | null>(null);
  const closeReview = useCallback((reason?: "empty") => {
    // 승인·거절이 먼저 반영돼 검토본이 사라져도 후속 조회가 끝나면 결과를 알린다.
    if (reason !== "empty") activeWindow.current = null;
    setReviewWindow(null);
  }, []);
  const reviewOpen = reviewWindow !== null && reviewWindow.sessionId === sessionId && reviewWindow.client === client;
  useLayoutEffect(() => {
    const active = activeWindow.current;
    if (active && (active.sessionId !== sessionId || active.client !== client)) closeReview();
  }, [sessionId, client, closeReview]);
  useLayoutEffect(() => () => { activeWindow.current = null; }, []);
  // 검토 창이 닫힌 뒤에도 pane에 남기는 결과 안내(승인·거절) — 창 안쪽 낭독 영역과 중복하지 않는다.
  const [decision, setDecision] = useState<{ kind: "approved" | "rejected"; text: string } | null>(null);
  const announce = useCallback((kind: "approved" | "rejected", text: string) => setDecision({ kind, text }), []);
  // 실행 전에 사람이 봐야 할 것은 규칙이 멈춰 있어도 사라지지 않는다 — 화면을 열지 않고 여기서 먼저 본다.
  if (!writer && count === 0 && reviewText === null && failureDetail === null) return null;

  const reviewPreview = reviewText === null ? null : textPreview(reviewText, t);
  const reviewReason = reviewPartial ? "left-unsent" : "ai-approval";
  const label = writer ? copy[writer.phase]
    : reviewPreview !== null ? (reviewPartial ? copy.partial : copy.awaiting)
    : connectionReason ? t("automation.badge.aiConnection")
    : failureDetail !== null ? copy.failed
    : t("automation.badge");
  // 무엇이 실행을 기다리는지(첫 줄)와 데몬이 남긴 실패 설명을 함께 보여 준다. 전문·줄별 편집은 검토 창에 있다.
  const reviewHint = reviewPreview === null ? ""
    : [reviewRule, t("automation.badge.held", { reason: automationReasonText(reviewReason, t) ?? reviewReason }),
      reviewPreview, reviewStale ? t("automation.review.stale") : ""].filter(Boolean).join(" · ");
  // 아는 원인은 우리말 문구로, 모르는 문구는 데몬의 원문 그대로.
  const failureHint = failureDetail === null ? ""
    : [connectionReason ? t(`automation.reason.${connectionReason}`) : automationReasonText(failureReason, t) ?? failureReason,
      automationFailureText(failureDetail, language) ?? failureDetail].filter(Boolean).join(" · ");
  const hint = [reviewHint, failureHint].filter(Boolean).join(" · ")
    || (connectionReason ? t(`automation.reason.${connectionReason}`)
      : heldReason ? t("automation.badge.held", { reason: automationReasonText(heldReason, t) ?? heldReason })
      : !writer ? t("automation.badge.title", { n: count }) : "");
  const explanation = writer?.phase === "failed"
    ? (writer.manual ? contextFailureText(writer.reason, t) : null) ?? automationReasonText(writer.reason, t)
    : writer?.phase === "cancelling" || writer?.phase === "cancelled" || writer?.phase === "retrying"
      ? t(writer.message) : null;
  const status = writer ? [writer.name, explanation?.includes(label) ? null : label, explanation,
      writer.phase === "writing" && writer.enter ? t("automation.form.submit") : ""]
      .filter(Boolean).join(" · ")
    : reviewPreview !== null || failureDetail !== null ? label : "";
  const title = [status, hint].filter(Boolean).join(" · ");
  const action = writer?.phase === "writing" && writer.revision ? writer : null;
  const awaiting = reviewText !== null && !reviewPartial;

  async function review() {
    if (!client || !action || request.current) return;
    request.current = true;
    setPending(true);
    try {
      const updated = await client.automationUpdate({
        rule_id: action.id, action: "pause_for_review", expected_rule_revision: action.revision,
      });
      // 응답 직전에 이미 입력됐을 수 있다. 단순히 규칙이 멈춘 것만으로 전환을 확정하지 않는다.
      if (!updated.targets.some(target => target.session_id === sessionId
        && (target.reason_code === "ai-review-writing" || target.reason_code === "cli-draft"))) {
        flashToast(copy.check);
      }
    } catch (error) {
      // 데몬이 거절한 것과(코드 있음) 답을 받지 못해 전환을 확인하지 못한 것을 나눠 알린다.
      const { kind, why } = failureKind(error);
      flashToast(kind === "unconfirmed" ? copy.switchUnreachable
        : kind === "ruleChanged" ? copy.switchRuleChanged
        : kind === "busy" ? copy.switchBusy
        : rejectionText(why, t) ?? copy.switchRefused(why));
    } finally {
      if (manage.current) await refreshIfCurrent(client);
      request.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <span className="pane-detached-announcement" role="status" aria-live="polite" aria-atomic="true">
        {action && pending ? `${status} · ${copy.review} · ${copy.pending}` : status}
      </span>
      <span className="pane-detached-announcement pane-review-outcome" role="status" aria-live="polite" aria-atomic="true"
        data-outcome={decision?.kind ?? ""}>{decision?.text ?? ""}</span>
      <button
        ref={manage}
        type="button"
        className={`pane-automation${heldReason || connectionReason || writer?.phase === "ready" || writer?.phase === "failed"
          || reviewPreview !== null || failureDetail !== null ? " held" : ""}`}
        title={title}
        aria-label={writer ? title : `${label} · ${hint}`}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.stopPropagation();
          useWorkbenchStore.getState().openAutomation(leafId);
        }}
      >
        <span aria-hidden="true">⟳</span> {label}{writer?.phase === "writing" && writer.enter ? " ↵" : ""}
      </button>
      {client && awaiting && (
        <button
          ref={reviewButton}
          type="button"
          className="pane-review-open"
          aria-haspopup="dialog"
          aria-expanded={reviewOpen}
          aria-label={[copy.open, reviewRule, reviewPreview].filter(Boolean).join(" · ")}
          onMouseDown={event => event.preventDefault()}
          onClick={event => {
            event.stopPropagation();
            // 지난 결과 안내는 새 검토를 열 때 지운다 — 낭독 영역에 낡은 말이 남지 않게.
            setDecision(null);
            const next = { sessionId, client };
            activeWindow.current = next;
            setReviewWindow(next);
          }}
        >
          {copy.open}
        </button>
      )}
      {client && action && (
        <button
          ref={bindShortcut}
          type="button"
          className="pane-review-only"
          title={t("automation.list.pauseForReview")}
          aria-label={[copy.review, action.name, pending ? copy.pending : t("automation.list.pauseForReview")].filter(Boolean).join(" · ")}
          disabled={pending}
          onMouseDown={event => event.preventDefault()}
          onClick={event => {
            event.stopPropagation();
            if (event.currentTarget === document.activeElement) manage.current?.focus({ preventScroll: true });
            void review();
          }}
        >
          {pending ? copy.pending : copy.review}
        </button>
      )}
      {reviewOpen && reviewWindow && client && (
        <PaneReviewDialog sessionId={sessionId} client={client} opener={reviewButton} fallback={manage} savedDraft={savedDraft}
          onClose={closeReview} announce={announce} isCurrent={() => activeWindow.current === reviewWindow &&
            currentConnection.current.sessionId === reviewWindow.sessionId && currentConnection.current.client === reviewWindow.client} />
      )}
    </>
  );
}
