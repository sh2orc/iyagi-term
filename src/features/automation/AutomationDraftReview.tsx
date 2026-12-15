import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { confirmationKeys } from "../../app/dialogFocus";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { normalizeHostId } from "../bridge/hostKeys";
import { sha256Hex } from "../daemon/sha256";
import { DraftRiskDialog, draftRisks, type DraftConfirmation } from "./DraftRiskDialog";
import { sessionOutputRevision } from "../terminal/activity";
import type { TerminalRegistry } from "../terminal/registry";
import { createVisibleTicker } from "../visibleTicker";
import type { AutomationPageClient } from "./AutomationPage";
import { auditText } from "./auditMask";
import { refreshReviewIfCurrent, useAutomationStore, type AutomationReviewDraft } from "./automationStore";
import { useDraftFocusRecovery } from "./draftReviewFocus";
import "./automationDraftReview.css";

const subscribeSecond = createVisibleTicker(1_000);

const maxDraftBytes = 4096;
const labels = {
  ko: {
    title: "초안 검토", line: "검토를 열 때 터미널에 보인 줄", empty: "빈 줄", unavailable: "이 창에서 터미널 줄을 읽을 수 없습니다.",
    original: "AI 원본", edit: "적용할 내용", changed: "원본에서 수정됨", restore: "원본으로 되돌리기",
    restoreEdits: "직전 수정본으로 돌아가기",
    help: "초안 검토 도움말",
    helpText: "Tab으로 버튼을 이동하고 ?로 도움말을 여닫습니다. 편집 칸에서는 ?가 그대로 입력됩니다. 수정 전후를 비교하고 필요하면 원본으로 되돌리세요. 적용해도 Enter는 보내지 않습니다. Esc는 도움말을 먼저 닫고, 다시 누르면 편집을 취소합니다.",
    hint: "현재 커서에 한 줄만 넣습니다. Enter는 보내지 않으며 자동 입력은 계속 꺼져 있습니다.",
    editChanged: "편집 내용이 바뀌어 적용하지 않았습니다. 변경된 내용을 다시 확인한 뒤 적용하세요.",
    blank: "공백 외에 적용할 내용을 입력하세요.",
    multiline: (position: number) => `${position}번째 문자가 줄바꿈입니다. 한 줄로 입력하세요.`,
    control: (position: number, code: string) => `${position}번째 문자는 제어 문자(${code})입니다. 이 문자를 제거하세요.`,
    tooLong: (excess: number) => `UTF-8 기준 최대 ${maxDraftBytes.toLocaleString("ko")}바이트입니다. ${excess.toLocaleString("ko")}바이트 이상 줄이세요.`,
    stale: "터미널이나 초안이 바뀌어 적용할 수 없습니다. 터미널을 확인하세요.",
    gone: "이 초안은 더 이상 이 규칙의 현재 초안이 아닙니다. 다른 창에서 적용·버렸거나 규칙이 바뀌었습니다. 이 창을 닫고 목록에서 최신 상태를 확인하세요.",
    renew: "새 초안 요청",
    renewHint: "같은 터미널의 현재 상태로 다시 작성합니다. 편집 내용은 이 창에만 남으며 자동 입력은 꺼져 있습니다.",
    renewing: "새 초안을 요청하는 중… 기존 내용을 계속 편집할 수 있습니다.",
    renewUnsent: "터미널에 보내지 않은 입력이 있어 새 초안을 요청하지 못했습니다. 창을 닫기 전에 필요한 편집 내용을 복사하세요. 터미널 입력 줄을 정리한 뒤 다시 요청하세요.",
    renewWriting: "다른 규칙이 이 터미널에 작성 중입니다. 편집 내용은 이 창에 남아 있습니다. 작성이 끝나면 ‘새 초안 요청’을 다시 누르세요.",
    selectEdits: "복사할 내용 전체 선택",
    refused: "새 초안을 요청할 수 없습니다. 편집 내용은 이 창에 남아 있습니다. 터미널 연결과 규칙 상태를 확인한 뒤 ‘새 초안 요청’을 다시 누르세요.",
    requested: "새 초안을 요청했습니다. 필요한 편집 내용은 창을 닫기 전에 복사하세요. 새 초안은 목록에서 다시 검토하세요. 자동 입력은 꺼져 있습니다.",
    renewUnknown: "새 초안 요청의 접수 여부를 확인하지 못했습니다. 필요한 편집 내용은 창을 닫기 전에 복사한 뒤 목록에서 확인하세요.",
    retry: "처리 결과를 확인하지 못했습니다. 터미널을 확인한 뒤 같은 내용으로 다시 시도할 수 있습니다.",
    retryApply: "같은 초안 적용 재시도",
    busyPending: "같은 초안을 다른 요청이 이미 적용하고 있었습니다. 이 요청은 터미널에 아무것도 입력하지 않았습니다. 잠시 뒤 결과를 다시 확인하세요.",
    busyUnqueued: "터미널이 입력을 받아들이지 않아 적용하지 않았습니다. 터미널에는 아무것도 입력되지 않았습니다. 잠시 뒤 같은 초안으로 다시 시도하세요.",
    uncertain: "처리 결과를 확인하지 못했습니다. 일부만 입력됐을 수 있어 재전송하지 않습니다. 원래 터미널을 확인하세요.",
    check: "적용 기록만 확인",
    checking: "적용 기록을 확인하는 중…",
    checkFailed: "적용 기록을 조회하지 못했습니다.",
    recorded: "원래 터미널에 적용한 기록이 있습니다. Enter를 보내지 않았습니다. 다시 입력하지 않았습니다.",
    discardUnknown: "초안을 버렸는지 확인하지 못했습니다. 필요한 편집 내용은 복사한 뒤 자동 입력 목록에서 초안이 남아 있는지 확인하세요.",
    unknown: "처리 결과를 확인하지 못했습니다. 다시 입력하기 전에 터미널을 확인하세요.",
    rejected: (detail: string) => `적용하지 않았습니다. 터미널에는 아무것도 입력되지 않았습니다. 같은 초안으로 다시 시도할 수 있습니다. (사유: ${detail})`,
    guardTail: "터미널에는 아무것도 입력되지 않았습니다. 같은 초안으로 다시 시도할 수 있습니다.",
    guard: {
      "approval-pending": "터미널에 승인·선택 메뉴가 떠 있어 적용하지 않았습니다. 먼저 그 메뉴에 답하세요.",
      "secret-prompt": "터미널이 비밀번호·암호 입력을 기다려 적용하지 않았습니다. 먼저 입력하세요.",
      "agent-waiting": "에이전트가 확인을 기다려 적용하지 않았습니다. 먼저 답하세요.",
      "unsent-input": "입력 줄에 아직 보내지 않은 글이 있어 적용하지 않았습니다. 그 줄을 보내거나 지운 뒤 다시 시도하세요.",
      "user-typing": "방금 입력한 키가 있어 적용하지 않았습니다. 잠시 뒤 다시 시도하세요.",
      "cooldown": "같은 터미널에 방금 보낸 것이 있어 적용하지 않았습니다. 잠시 뒤 다시 시도하세요.",
      "other-writer": "같은 터미널을 다른 규칙이 쓰는 중이라 적용하지 않았습니다. 잠시 뒤 다시 시도하세요.",
      "guard-suspended": "이 터미널은 자동 입력이 일시 정지되어 적용하지 않았습니다.",
      "initializing": "터미널 상태를 아직 읽지 못해 적용하지 않았습니다. 잠시 뒤 다시 시도하세요.",
      "session-gone": "터미널이 없어 적용하지 않았습니다.",
    } as Record<string, string>,
    apply: "입력줄에 적용", discard: "초안 버리기", close: "닫기", back: "편집 취소", busy: "처리 중…",
    applied: "입력줄에 적용했습니다. Enter를 보내지 않았습니다. 터미널에서 확인하세요.",
    discarded: "초안을 버렸습니다. 터미널에 입력하지 않았습니다.",
  },
  en: {
    title: "Review draft", line: "Terminal line when review opened", empty: "Empty line", unavailable: "Terminal line unavailable in this window.",
    original: "AI original", edit: "Text to insert", changed: "Edited", restore: "Restore original",
    restoreEdits: "Restore previous edits",
    help: "Draft review help",
    helpText: "Use Tab to move between controls and ? to toggle help. In the editor, ? types a question mark. Compare your edits and restore the original if needed. Inserting text does not send Enter. Press Esc to close help, then Esc again to cancel edits.",
    hint: "Insert one line at the cursor without sending Enter. Automatic input stays off.",
    editChanged: "The draft changed. Nothing was inserted. Review the new text before inserting it.",
    blank: "Enter some text other than whitespace.",
    multiline: (position: number) => `Character ${position} is a line break. Keep the draft on one line.`,
    control: (position: number, code: string) => `Remove the control character (${code}) at position ${position}.`,
    tooLong: (excess: number) => `UTF-8 length exceeds the ${maxDraftBytes.toLocaleString("en")}-byte limit by ${excess.toLocaleString("en")} ${excess === 1 ? "byte" : "bytes"}.`,
    stale: "The terminal or draft changed. Check the terminal before continuing.",
    gone: "This draft is no longer the current draft for this rule. Another window applied or discarded it, or the rule changed. Close this dialog and check the list.",
    renew: "Request new draft",
    renewHint: "Use the current state of this terminal. Your edits stay in this dialog. Automatic input stays off.",
    renewing: "Requesting a new draft… You can keep editing here.",
    renewUnsent: "Unsent terminal input blocked the new draft request. Copy any edits you need before closing. Resolve the pending input in the terminal, then request a new draft.",
    renewWriting: "Another rule is writing to this terminal. Your edits are still here. Select “Request new draft” again when it finishes.",
    selectEdits: "Select all text for copying",
    refused: "Could not request a new draft. Your edits remain in this dialog. Check the terminal connection and rule, then select “Request new draft” again.",
    requested: "New draft requested. Copy any edits you need before closing this dialog. Review the new draft from the list. Automatic input stays off.",
    renewUnknown: "Could not confirm the new draft request. Copy any edits you need before closing this dialog, then check the list.",
    retry: "Insert unconfirmed. Check the terminal before retrying the exact same draft.",
    retryApply: "Retry the same draft",
    busyPending: "Another request was already applying this draft. This request inserted nothing. Check the result again in a moment.",
    busyUnqueued: "Not inserted: the terminal is not accepting input right now. Nothing reached the terminal. Try the same draft again in a moment.",
    uncertain: "Insert unconfirmed. Some text may have reached the original terminal. Check it before typing. Resending is blocked.",
    check: "Check insert receipt only",
    checking: "Checking insert receipt…",
    checkFailed: "Could not check the insert receipt.",
    recorded: "Inserted into the original terminal without Enter. Nothing was sent again.",
    discardUnknown: "Could not confirm whether the draft was discarded. Copy any edits you need, then check the Auto input list for the draft.",
    unknown: "Result unconfirmed. Check the terminal before typing again.",
    rejected: (detail: string) => `Not inserted. Nothing reached the terminal. You can try the same draft again. (Reason: ${detail})`,
    guardTail: "Nothing reached the terminal. You can try the same draft again.",
    guard: {
      "approval-pending": "Not inserted: an approval or choice menu is open in the terminal. Answer it first.",
      "secret-prompt": "Not inserted: the terminal is waiting for a password or passphrase. Enter it first.",
      "agent-waiting": "Not inserted: the agent is waiting for your confirmation. Answer it first.",
      "unsent-input": "Not inserted: the input line still has unsent text. Send or clear that line, then try again.",
      "user-typing": "Not inserted: you just typed into this terminal. Try again in a moment.",
      "cooldown": "Not inserted: something was just sent to this terminal. Try again in a moment.",
      "other-writer": "Not inserted: another rule is writing to this terminal. Try again in a moment.",
      "guard-suspended": "Not inserted: automatic input is suspended for this terminal.",
      "initializing": "Not inserted: the terminal state has not been read yet. Try again in a moment.",
      "session-gone": "Not inserted: this terminal no longer exists.",
    } as Record<string, string>,
    apply: "Insert into input line", discard: "Discard draft", close: "Close", back: "Cancel edits", busy: "Working…",
    applied: "Inserted without sending Enter. Check the terminal.", discarded: "Draft discarded. Nothing was inserted.",
  },
};

/// 가드가 보낸 사유를 사람 문장으로 풀어 쓴 것(없는 사유면 `null` — 원문 코드를 그대로 보인다).
function guardReason(reason: string, copy: (typeof labels)[keyof typeof labels]) {
  return Object.prototype.hasOwnProperty.call(copy.guard, reason) ? copy.guard[reason] : null;
}

/**
 * `draft.rs`의 두 BUSY는 `details.reason_code`로 먼저 가린다. 코드가 있으면 코드만 믿고,
 * 코드가 아예 없는 구 데몬만 `message`로 내려간다. 알 수 없는 코드·문구는 `null` —
 * 지금의 보수적인 "확인하지 못했습니다" 문구로 떨어진다.
 */
function draftBusyKind(code: string | undefined, message: unknown, reason: string): "pending" | "unqueued" | null {
  if (code !== "BUSY") return null;
  if (reason) {
    if (reason === "automation_draft_pending") return "pending";
    if (reason === "automation_draft_not_queued") return "unqueued";
    return null;
  }
  if (typeof message !== "string") return null;
  if (message === "draft insert pending") return "pending";
  if (message === "draft insert not queued") return "unqueued";
  return null;
}

export function reviewedDraftStatus(code: string | null | undefined, language: keyof typeof labels) {
  const copy = labels[language];
  switch (code) {
    case "ai-draft-applying": return copy.busy;
    case "ai-draft-applied": return copy.applied;
    case "ai-draft-discarded": return copy.discarded;
    case "ai-draft-unknown": return copy.unknown;
    default: return null;
  }
}

// The recovery shortcut can also lead to an inline row. Only advertise a
// dialog for a reviewable draft, without reading the terminal during render.
export function draftReviewSource(rule: AutomationRuleSnapshot, target: AutomationRuleSnapshot["targets"][number]) {
  if (!rule.rule_revision || rule.status !== "paused" || target.reason_code !== "cli-draft"
    || !target.draft_id || !target.draft_preview || auditText(target.draft_preview) === "[redacted]") return null;
  return {
    rule_id: rule.rule_id, session_id: target.session_id, expected_rule_revision: rule.rule_revision,
    draft_id: target.draft_id, original: target.draft_preview,
  };
}

export function captureDraft(rule: AutomationRuleSnapshot | undefined, sessionId: string, registry?: TerminalRegistry): AutomationReviewDraft | null {
  const target = rule?.targets.find(t => t.session_id === sessionId);
  const source = rule && target && draftReviewSource(rule, target);
  if (!source) return null;
  // xterm exposes the rendered row, not the shell's private line editor. Never read another host.
  const pane = Object.values(useWorkbenchStore.getState().panes).find(p =>
    p.sessionId === sessionId && p.phase === "live" && normalizeHostId(p.hostId) === "local");
  const buffer = pane && registry?.get(pane.viewId)?.terminal.buffer?.active;
  const row = buffer?.getLine(buffer.baseY + buffer.cursorY) as { translateToString?(trim: boolean): string } | undefined;
  const line = row?.translateToString?.(true);
  return { ...source, line: line && auditText(line), output: sessionOutputRevision(sessionId) };
}

type Review = NonNullable<ReturnType<typeof captureDraft>>;

function draftLineError(text: string, copy: (typeof labels)[keyof typeof labels]) {
  if (!text.trim()) return copy.blank;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > maxDraftBytes) return copy.tooLong(bytes - maxDraftBytes);
  let position = 0;
  for (const c of text) {
    position++;
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") return copy.multiline(position);
    if (c < " " || (c >= "\x7f" && c <= "\x9f")
      || (c >= "\u202a" && c <= "\u202e") || (c >= "\u2066" && c <= "\u2069")) {
      return copy.control(position, "U+" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
    }
  }
  return null;
}

export function AutomationDraftReview({ draft, rules, client, label, onClose, onEdit }: {
  draft: Review;
  rules: readonly AutomationRuleSnapshot[];
  client: AutomationPageClient | null;
  label: string;
  onClose: () => void;
  /** 편집 내용이 바뀔 때마다 알린다 — 화면을 떠났다가 돌아와도 고친 내용을 그대로 다시 연다. */
  onEdit?: (text: string) => void;
}) {
  const { t, language } = useI18n();
  const copy = labels[language];
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const compositionKeys = useCompositionKeys();
  const status = useRef<HTMLParagraphElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const [helpOrigin, setHelpOrigin] = useState<HTMLElement | null>(null);
  const restoreAfterCancel = useRef(false);
  const locked = useRef(false);
  const pendingRenewal = useRef<{ client: AutomationPageClient } | null>(null);
  const checking = useRef(false);
  const [receiptCheckFailed, setReceiptCheckFailed] = useState(false);
  const title = useId();
  // 화면을 떠났다가 돌아온 경우 고쳐 둔 내용을 이어 받는다(없으면 원본).
  const [text, setText] = useState(draft.text ?? draft.original);
  const [previousEdit, setPreviousEdit] = useState<string | null>(null);
  const [editChanged, setEditChanged] = useState(false);
  function changeText(next: string, previous: string | null = null) {
    // 확인 거절은 적용을 요청한 문구에만 해당한다. 터미널 상태에 따른 거절 안내는 유지한다.
    if (next !== text && outcome === "rejected" && rejection === "draft_confirmation_required") {
      setResult(null);
    }
    setEditChanged(false);
    setPreviousEdit(previous);
    setText(next);
    onEdit?.(next);
  }
  const [confirmation, setConfirmation] = useState<DraftConfirmation | null>(null);
  const [outcome, setResult] = useState<"busy" | "checking" | "recorded" | "uncertain" | "retry" | "discardUnknown" | "applied" | "discarded" | "renewing" | "requested" | "renewUnknown" | "refused" | "rejected" | "stale" | null>(null);
  const [rejection, setRejection] = useState("");
  const [busyKind, setBusyKind] = useState<"pending" | "unqueued" | null>(null);
  const { rule_id, session_id, expected_rule_revision, draft_id } = draft;
  const rule = rules.find(r => r.rule_id === rule_id);
  const target = rule?.targets.find(t => t.session_id === session_id);
  const current = client && rule?.status === "paused" && rule.rule_revision === expected_rule_revision
    && target?.draft_id === draft_id && target.draft_preview === draft.original && target.reason_code === "cli-draft";
  const output = useSyncExternalStore(subscribeSecond, () => sessionOutputRevision(session_id));
  // Only a receipt for our exact edit can resolve a lost reply. Another tab
  // may have applied different text using the same one-shot draft ID.
  const editKey = () => sha256Hex(new TextEncoder().encode("apply_draft\0" + draft_id + "\0" + text));
  const recovered = outcome === "retry" && rule?.rule_revision === expected_rule_revision
    && target?.reason_code === "ai-draft-applied"
    && target.applied_draft_key === editKey();
  const [staleOnApply, setStaleOnApply] = useState(false);
  const stale = staleOnApply || !current || target?.draft_stale || output !== draft.output || outcome === "stale" || outcome === "refused";
  // 대기열 진입 전에 거절된 요청은 초안이 낡아도 부분 입력 가능성이 없다.
  const result = recovered ? "applied"
    : outcome === "retry" && stale ? (busyKind === "unqueued" ? "rejected" : "uncertain")
    : outcome;
  const sensitive = text === "[redacted]";
  const fieldError = sensitive ? t("automation.fields.sensitive") : draftLineError(text, copy);
  const valid = fieldError === null;
  const risks = useMemo(() => valid ? draftRisks(text) : [], [text, valid]);
  const popup = !stale && risks.length ? "dialog" : undefined;
  // 초안이 더 이상 데몬의 현재 초안이 아니면(다른 창의 적용·버리기, 규칙 변경) 새 초안 요청도 버리기도 할 수 없다.
  // "터미널을 확인하세요"만으로는 무엇을 해야 할지 알 수 없으므로 원인과 다음 행동을 따로 알린다.
  const guardNotice = result === "rejected" ? guardReason(rejection, copy) : null;
  const notice = result === "rejected" && current && rejection === "automation_restore_failed"
    ? t("automation.error.rejected.automation_restore_failed")
    : result === "rejected" && stale ? (current ? copy.stale : copy.gone)
    : result === "rejected" && fieldError ? null
    : result === "rejected" ? (guardNotice ? `${guardNotice} ${copy.guardTail}` : copy.rejected(rejection))
    : result === "refused" && !current ? copy.gone
    : result === "refused" && rejection === "automation_restore_failed" ? t("automation.error.rejected.automation_restore_failed")
    : result === "refused" && rejection === "unsent-input" ? copy.renewUnsent
    : result === "refused" && rejection === "other-writer" ? copy.renewWriting
    : result === "retry" && busyKind ? copy[busyKind === "pending" ? "busyPending" : "busyUnqueued"]
    : result ? copy[result] : !current ? copy.gone : stale ? copy.stale : editChanged ? copy.editChanged : valid ? copy.hint : null;
  const showDiff = valid && text !== draft.original;
  // 재생성은 편집값을 보내지 않는다. 요청 중과 접수 뒤에도 같은 편집 칸을 유지한다.
  const resolved = result === "recorded" || result === "applied" || result === "discarded";
  const renewalEnded = result === "requested" || result === "renewUnknown";
  const settled = resolved || renewalEnded;
  const editorBusy = result === "busy" || result === "checking";
  const busy = editorBusy || result === "renewing";
  const unconfirmed = result === "uncertain" || result === "checking" || result === "discardUnknown" || result === "retry";
  const canRetry = result === "retry" && !stale && valid;
  // 응답이 유실돼도 재전송 없이 기록을 조회할 수 있다. 대기열에 들어가지 않은 경우만 제외한다.
  const canCheckReceipt = result === "uncertain" || (canRetry && busyKind !== "unqueued");
  const reviewSyncRequired = useAutomationStore(s => s.reviewSyncRequired);
  const canRenew = stale && current && !busy && !settled && !unconfirmed && !reviewSyncRequired;
  // 작성 중에는 초안 ID가 잠시 사라진다. 다른 초안이나 규칙이 확인되면 이전 요청의 응답을 기다리지 않는다.
  const replaced = (target?.draft_id != null && target.draft_id !== draft_id)
    || (rule?.rule_revision != null && rule.rule_revision !== expected_rule_revision);
  useLayoutEffect(() => {
    if (!reviewSyncRequired || !pendingRenewal.current) return;
    pendingRenewal.current = null;
    setResult(current => current === "renewing" ? "renewUnknown" : current);
  }, [reviewSyncRequired]);
  useLayoutEffect(() => {
    if (!pendingRenewal.current || (pendingRenewal.current.client === client && !replaced)) return;
    pendingRenewal.current = null;
    locked.current = false;
    setResult(null);
  }, [client, replaced]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    editor.current?.focus();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected && !opener.matches(":disabled") &&
          !opener.closest('[hidden], [inert], [aria-hidden="true"]') &&
          (document.activeElement === document.body || element.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  useLayoutEffect(() => {
    // 새 초안 요청을 기다리는 동안 편집 칸이나 복원 버튼 등으로 옮긴 초점을 유지한다.
    const focused = document.activeElement;
    if ((renewalEnded || result === "refused") && focused !== dialog.current && dialog.current?.contains(focused)) return;
    if (result) status.current?.focus();
  }, [result, renewalEnded]);
  useLayoutEffect(() => {
    // WebKit에서 마우스로 연 확인창은 닫아도 호출 단추로 초점을 돌려주지 않을 수 있다.
    if (confirmation || !restoreAfterCancel.current) return;
    restoreAfterCancel.current = false;
    const button = applyButton.current;
    (button && !button.disabled ? button : status.current)?.focus();
  }, [confirmation]);
  useDraftFocusRecovery(dialog, !!stale && !busy && !settled, !!current);
  useLayoutEffect(() => {
    if (helpOrigin) helpButton.current?.focus();
  }, [helpOrigin]);

  function toggleHelp(from: HTMLElement) {
    if (!helpOrigin) {
      setHelpOrigin(from);
      return;
    }
    setHelpOrigin(null);
    (helpOrigin.isConnected && !helpOrigin.matches(":disabled") ? helpOrigin : editor.current)?.focus();
  }

  function close() {
    dialog.current?.close();
    onClose();
  }

  // A confirmation belongs only to the exact review that opened it.
  if (confirmation && (stale || confirmation.text !== text)) setConfirmation(null);

  // Status is read-only even if a restart replaced every live target.
  // Never send the edited line or an acknowledgement on this path.
  async function checkReceipt() {
    if (!client || checking.current || !canCheckReceipt || (canRetry && locked.current)) return;
    checking.current = true;
    locked.current = true;
    setReceiptCheckFailed(false);
    setResult("checking");
    let recorded = false;
    try {
      const key = editKey();
      const receipt = await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action: "draft_status", draft_apply_key: key,
      });
      recorded = receipt.rule_id === rule_id && receipt.applied_draft_key === key;
    } catch {
      // 조회 실패만으로는 기존 적용 요청의 결과를 판단할 수 없다.
      setReceiptCheckFailed(true);
    } finally {
      locked.current = recorded || !canRetry;
      setResult(recorded ? "recorded" : canRetry ? "retry" : "uncertain");
      checking.current = false;
    }
  }

  async function renew() {
    if (locked.current || !canRenew || !client) return;
    setHelpOrigin(null);
    locked.current = true;
    const request = { client };
    pendingRenewal.current = request;
    setResult("renewing");
    let response: "requested" | "refused" | "renewUnknown" = "requested";
    let reason = "";
    try {
      await client.automationUpdate({ rule_id, session_id, expected_rule_revision, draft_id, action: "regenerate" });
    } catch (error) {
      const failure = error as { code?: string; details?: { reason_code?: string } } | null;
      reason = failure?.details?.reason_code ?? "";
      // 저장소 조회 실패는 생성 전 거절이다. 같은 BUSY인 RPC 시간 초과는 접수 여부를 모른다.
      const restoreFailed = failure?.code === "BUSY" && reason === "automation_restore_failed";
      response = failure?.code === "REVISION_CONFLICT" || restoreFailed ? "refused" : "renewUnknown";
    }
    if (pendingRenewal.current !== request) return;
    pendingRenewal.current = null;
    locked.current = response !== "refused";
    setRejection(reason);
    setResult(response);
    void refreshReviewIfCurrent(client);
  }

  async function resolve(action: "apply_draft" | "discard_draft", confirmed?: string) {
    if (locked.current || !current || !client) return;
    setHelpOrigin(null);
    const apply = action === "apply_draft";
    if (apply && (stale || !valid || sessionOutputRevision(session_id) !== draft.output)) {
      // 출력 갱신 전에 재시도해도 이전 요청의 미확정 상태와 기록 조회를 유지한다.
      setStaleOnApply(true);
      return;
    }
    // setRangeText 등으로 input 이벤트 없이 표시값이 바뀌면 이전 검토·확인을 사용하지 않는다.
    if (apply && editor.current && editor.current.value !== text) {
      if (unconfirmed) {
        // 재시도는 최초 요청과 같은 내용만 허용한다.
        editor.current.value = text;
      } else {
        changeText(auditText(editor.current.value));
        setResult(null);
        setEditChanged(true);
      }
      editor.current.focus();
      return;
    }
    if (apply && confirmed !== text && risks.length) {
      setConfirmation({ text, risks });
      return;
    }
    locked.current = true;
    setReceiptCheckFailed(false);
    setResult("busy");
    try {
      await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action, ...(apply ? { draft_text: text } : {}),
        ...(apply && confirmed === text ? {
          draft_confirmation_sha256: sha256Hex(new TextEncoder().encode(draft_id + "\0" + text)),
        } : {}),
      });
      setResult(apply ? "applied" : "discarded");
    } catch (error) {
      const failure = error as { code?: string; message?: string; details?: { reason_code?: string } } | null;
      const code = failure?.code;
      const reason = failure?.details?.reason_code ?? "";
      // 규칙 조회는 적용·버리기 전에 끝난다. 재시도라면 이전 적용의 미확정 상태는 유지한다.
      if (!unconfirmed && code === "BUSY" && reason === "automation_restore_failed") {
        locked.current = false;
        setRejection(reason);
        setResult("rejected");
        return;
      }
      // BUSY는 `reason_code`로 먼저 가린다 — 아는 코드일 때만 정확한 안내로 바꾼다.
      const busyCase = draftBusyKind(code, failure?.message, reason);
      // A guard refusal is not a stale draft: nothing reached the terminal and the
      // person can resolve it, so name what to handle first instead of "stale".
      const guarded = apply && code === "REVISION_CONFLICT" && guardReason(reason, copy) !== null;
      const refused = code === "REVISION_CONFLICT" && !guarded;
      // Every coded reply except INPUT_OUTCOME_UNKNOWN is a refusal before the
      // PTY write (draft.rs; docs 10 §8), so nothing reached the terminal and
      // the same draft can be sent again. A missing RPC reply and transport
      // codes stay unconfirmed but idempotent on the server. A possibly
      // partial PTY write (INPUT_OUTCOME_UNKNOWN) must never be replayed.
      const uncertain = apply && code === "INPUT_OUTCOME_UNKNOWN";
      const retry = apply && !uncertain && (!code || code === "BUSY" || code === "DAEMON_UNAVAILABLE" || code === "TIMEOUT");
      const rejected = apply && !uncertain && !retry && !refused;
      locked.current = apply ? uncertain : !refused;
      setBusyKind(busyCase);
      if (retry) setResult("retry");
      else if (uncertain) setResult("uncertain");
      else if (rejected) {
        setRejection(reason || code || "");
        setResult("rejected");
      } else setResult(refused ? "stale" : "discardUnknown");
    } finally {
      void refreshReviewIfCurrent(client);
    }
  }

  const keys = confirmationKeys(() => {
    if (busy || confirmation) return;
    if (helpOrigin) toggleHelp(helpOrigin);
    else close();
  });
  return (<>
    <dialog {...compositionKeys} {...keys}
      onKeyDown={event => {
        // 편집이나 창 크기 변경으로 넘침이 달라지므로 Tab 순환 직전에 스크롤할 미리보기만 포함한다.
        if (event.key === "Tab" && !event.defaultPrevented) {
          for (const preview of event.currentTarget.querySelectorAll("pre")) {
            const overflows = preview.scrollHeight > preview.clientHeight || preview.scrollWidth > preview.clientWidth;
            if (overflows) preview.tabIndex = 0;
            else preview.removeAttribute("tabindex");
          }
        }
        keys.onKeyDown?.(event);
        if (event.key !== "?" || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || busy || settled || unconfirmed || confirmation ||
            event.target === editor.current) return;
        event.preventDefault();
        toggleHelp(event.target as HTMLElement);
      }}
      ref={dialog} className="automation-draft-review" aria-labelledby={title} aria-describedby={title + "-status"}>
      <h2 id={title}>{copy.title} · {label}</h2>
      {!resolved && <>
        <div id={title + "-line"}>{copy.line}</div>
        <pre role="group" aria-labelledby={title + "-line"}>{draft.line === undefined ? copy.unavailable : draft.line || copy.empty}</pre>
        <div id={title + "-original"}>{showDiff ? t("automation.fields.diff") : copy.original}</div>
        <pre id={title + "-comparison"} role="group" aria-labelledby={title + "-original"}>{showDiff ? <>
          {t("automation.fields.before")} <del>{draft.original}</del>{"\n"}
          <span id={title + "-after"}>{t("automation.fields.after")} <ins>{text}</ins></span>
        </> : draft.original}</pre>
        <label htmlFor={title + "-edit"}>{copy.edit}
          <textarea readOnly={unconfirmed} id={title + "-edit"} ref={editor} rows={3} value={sensitive ? "" : text} disabled={editorBusy}
            spellCheck={false} autoComplete="off" aria-invalid={!valid} aria-describedby={title + "-status"}
            aria-details={title + "-comparison"}
            aria-errormessage={fieldError ? title + "-error" : undefined}
            onKeyDown={event => {
              // WebKit에서는 End가 입력 커서 대신 문서를 움직일 수 있다.
              if (event.key !== "End" || event.defaultPrevented || event.shiftKey || event.ctrlKey ||
                  event.metaKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              const field = event.currentTarget;
              if (field.value.includes("\n")) return;
              event.preventDefault();
              field.setSelectionRange(field.value.length, field.value.length);
            }}
            onChange={e => changeText(auditText(e.target.value))} />
        </label>
        {!unconfirmed && text !== draft.original && <div>{copy.changed} <button type="button" disabled={editorBusy}
          aria-controls={title + "-edit"} aria-details={title + "-comparison"}
          onClick={() => {
            changeText(draft.original, sensitive ? null : text);
            editor.current?.focus();
          }}>{copy.restore}</button></div>}
        {!unconfirmed && previousEdit !== null && <div>
          <button type="button" disabled={editorBusy} aria-controls={title + "-edit"}
            onClick={() => {
              changeText(previousEdit);
              editor.current?.focus();
            }}>{copy.restoreEdits}</button>
        </div>}
      </>}
      <p ref={status} tabIndex={busy ? 0 : -1} id={title + "-status"} role="status" aria-live="polite" aria-atomic="true">
        {receiptCheckFailed && canCheckReceipt && <>{copy.checkFailed} </>}
        {notice}
        {!resolved && fieldError && <>{notice && " "}<span id={title + "-error"}>{fieldError}</span></>}
      </p>
      {canRenew && <p id={title + "-renew"}>{copy.renewHint}</p>}
      {canRenew && result === "refused" && rejection === "unsent-input" && text && !sensitive && (
        <button type="button" aria-controls={title + "-edit"} onClick={() => {
          editor.current?.focus();
          editor.current?.select();
        }}>{copy.selectEdits}</button>
      )}
      {helpOrigin && <p role="note" id={title + "-help"}>{copy.helpText}</p>}
      <footer>
        <button type="button" disabled={busy} aria-keyshortcuts={helpOrigin || busy ? undefined : "Escape"}
          onClick={close}>{settled || unconfirmed || !current ? copy.close : copy.back}</button>
        {canCheckReceipt && <button type="button" disabled={!client}
          aria-describedby={title + "-status"} onClick={() => void checkReceipt()}>{copy.check}</button>}
        {canRetry && <button ref={applyButton} type="button" aria-haspopup={popup} aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
          onClick={() => void resolve("apply_draft")}>{copy.retryApply}</button>}
        {!settled && !unconfirmed && <>
          <button type="button" ref={helpButton} disabled={busy} aria-label={copy.help} title={copy.help}
            aria-keyshortcuts={helpOrigin ? "? Escape" : "?"} aria-expanded={!!helpOrigin}
            aria-controls={helpOrigin ? title + "-help" : undefined} aria-describedby={helpOrigin ? title + "-help" : undefined}
            onClick={event => toggleHelp(event.currentTarget)}>?</button>
          {canRenew && <button type="button" aria-describedby={result === "refused" ? `${title}-status ${title}-renew` : title + "-renew"}
            onClick={() => void renew()}>{copy.renew}</button>}
          <button type="button" disabled={!current || busy} onClick={() => void resolve("discard_draft")}>{copy.discard}</button>
          <button ref={applyButton} type="button" className="primary" aria-haspopup={popup} aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
            disabled={stale || !valid || busy} onClick={() => void resolve("apply_draft")}>{copy.apply}</button>
        </>}
      </footer>
    </dialog>
    {confirmation && <DraftRiskDialog label={label} confirmation={confirmation}
      onCancel={() => {
        restoreAfterCancel.current = true;
        setConfirmation(null);
      }}
      onConfirm={() => {
        setConfirmation(null);
        void resolve("apply_draft", confirmation.text);
      }} />}
  </>);
}
