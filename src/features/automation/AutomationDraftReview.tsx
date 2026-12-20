import { useContext, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { IBuffer } from "@xterm/xterm";
import { ControllerContext } from "../../app/controllerContext";
import { confirmationKeys, showConfirmation } from "../../app/dialogFocus";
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
import { draftComparison } from "./draftComparison";
import { handleReviewTextKey } from "./reviewTextKeys";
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
    blank: "공백 외에 눈에 보이는 내용을 입력하세요.",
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
    selectInvalid: "문제 문자 선택",
    renewOffline: "연결이 끊겨 새 초안 요청을 중지했습니다. 편집 내용은 이 창에 남아 있습니다. 재연결 후 다시 시도하세요.",
    syncPending: "재연결 후 최신 초안을 확인할 때까지 적용과 버리기를 중지합니다. 편집 내용은 유지됩니다.",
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
    discardTitle: "수정한 초안을 버릴까요?",
    discardWarning: "직접 수정한 내용도 삭제되며 되돌릴 수 없습니다. 터미널에는 아무것도 입력되지 않습니다.",
    discardKeep: "검토로 돌아가기", discardConfirm: "수정한 초안 버리기",
    applied: "입력줄에 적용했습니다. Enter를 보내지 않았습니다. 터미널에서 확인하세요.",
    undo: "초안 적용 되돌리기", undoing: "초안 적용을 되돌리는 중…",
    undoOffline: "연결이 끊겼습니다. 재연결 후 되돌리기를 시도하세요.",
    undoSent: "초안 길이만큼 Backspace를 보냈습니다. 터미널에서 입력줄을 확인하세요.",
    undoUnknown: "되돌리기를 확인할 수 없습니다. 터미널에서 입력줄을 확인하세요.",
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
    blank: "Enter at least one visible character.",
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
    selectInvalid: "Select invalid character",
    renewOffline: "New draft requests are paused. Your edits remain in this dialog. Try again after reconnecting.",
    syncPending: "Insert and discard are paused until the draft is checked after reconnecting. Your edits are preserved.",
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
    discardTitle: "Discard your edited draft?",
    discardWarning: "Your edits will be deleted and cannot be recovered. Nothing will be inserted into the terminal.",
    discardKeep: "Return to review", discardConfirm: "Discard edited draft",
    applied: "Inserted without sending Enter. Check the terminal.", discarded: "Draft discarded. Nothing was inserted.",
    undo: "Undo draft insertion", undoing: "Undoing draft insertion…",
    undoOffline: "Disconnected. Reconnect to try undoing the insertion.",
    undoSent: "Sent Backspace for the inserted draft. Check the terminal input line.",
    undoUnknown: "Could not confirm undo. Check the terminal input line.",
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
    case "ai-draft-undo-sent": return copy.undoSent;
    case "ai-draft-discarded": return copy.discarded;
    case "ai-draft-unknown": return copy.unknown;
    default: return null;
  }
}

export function validDraftId(value: unknown): value is string {
  return typeof value === "string" && /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(value);
}

// The recovery shortcut can also lead to an inline row. Only advertise a
// dialog for a reviewable draft, without reading the terminal during render.
export function draftReviewSource(rule: AutomationRuleSnapshot, target: AutomationRuleSnapshot["targets"][number]) {
  if (!rule.rule_revision || rule.status !== "paused" || target.reason_code !== "cli-draft"
    || !validDraftId(target.draft_id) || !target.draft_preview || auditText(target.draft_preview) === "[redacted]") return null;
  return {
    rule_id: rule.rule_id, session_id: target.session_id, expected_rule_revision: rule.rule_revision,
    draft_id: target.draft_id, original: target.draft_preview,
  };
}

// 자동 줄바꿈만 이어 붙인다. 시작이 잘렸거나 너무 긴 줄은 민감한 일부가 노출되지 않도록 생략한다.
function reviewLine(buffer: {
  baseY: number;
  cursorY: number;
  getLine(index: number): { isWrapped: boolean; translateToString?(trim: boolean): string } | undefined;
}): string | undefined {
  const maxRows = 64;
  const cursor = buffer.baseY + buffer.cursorY;
  let first = cursor;
  while (buffer.getLine(first)?.isWrapped) {
    if (first === 0 || cursor - first + 1 >= maxRows) return undefined;
    first--;
  }
  let line = "";
  for (let i = first; ; i++) {
    const row = buffer.getLine(i);
    if (i > cursor && !row?.isWrapped) return line;
    if (i - first >= maxRows || !row?.translateToString) return undefined;
    line += row.translateToString(true);
  }
}

function localPane(sessionId: string) {
  return Object.values(useWorkbenchStore.getState().panes).find(p =>
    p.sessionId === sessionId && p.phase === "live" && normalizeHostId(p.hostId) === "local");
}

export function captureDraft(rule: AutomationRuleSnapshot | undefined, sessionId: string, registry?: TerminalRegistry): AutomationReviewDraft | null {
  const target = rule?.targets.find(t => t.session_id === sessionId);
  const source = rule && target && draftReviewSource(rule, target);
  if (!source) return null;
  // xterm exposes the rendered row, not the shell's private line editor. Never read another host.
  const pane = localPane(sessionId);
  const buffer = pane && registry?.get(pane.viewId)?.terminal.buffer?.active;
  const line = buffer && reviewLine(buffer);
  return { ...source, line: line && auditText(line), output: sessionOutputRevision(sessionId) };
}

type Review = NonNullable<ReturnType<typeof captureDraft>>;

// Compare both sides of the cursor. A prompt or prior input must never be erased with Ctrl-U.
function inputLine(controller: React.ContextType<typeof ControllerContext>, session: string) {
  const pane = localPane(session);
  if (!pane || !controller?.draftOutputSeq) return null;
  const seq = controller.draftOutputSeq(pane.viewId);
  const buffer = controller.registry.get(pane.viewId)?.terminal.buffer?.active as IBuffer | undefined;
  if (seq == null || !buffer || buffer.type !== "normal") return null;
  const index = buffer.baseY + buffer.cursorY;
  const row = buffer.getLine(index);
  if (!row || row.isWrapped || buffer.getLine(index + 1)?.isWrapped) return null;
  return { view: pane.viewId, index, seq: String(seq), left: row.translateToString(false, 0, buffer.cursorX),
    right: row.translateToString(true, buffer.cursorX) };
}
type Renewal = NonNullable<Review["renewal"]>;

// 요청 중 편집한 본문은 유지하고, 다른 검토창에 이전 요청의 결과를 쓰지 않는다.
function updateRenewal(expected: Review | Renewal, renewal?: Renewal, editedText?: string) {
  useAutomationStore.setState(state => {
    const draft = state.openDraft;
    if (!draft || (draft !== expected && draft.renewal !== expected)) return state;
    return { openDraft: { ...draft, renewal, text: editedText ?? draft.text } };
  });
}
type ReviewConfirmation =
  | ({ action: "apply_draft" } & DraftConfirmation)
  | { action: "discard_draft"; text: string; draftId: string };

function DiscardEditedDraft({ label, onCancel, onConfirm }: {
  label: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const copy = labels[useI18n().language];
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    showConfirmation(dialog);
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} role="alertdialog" className="automation-draft-review"
    aria-labelledby={id} aria-describedby={id + "-loss"} {...confirmationKeys(onCancel)}
    onKeyDownCapture={event => {
      // 확인창을 연 Enter가 새로 초점을 받은 취소 버튼까지 누르지 않게 한다.
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    }}>
    <h2 id={id}>{copy.discardTitle} · {label}</h2>
    <p id={id + "-loss"}>{copy.discardWarning}</p>
    <footer>
      <button type="button" aria-keyshortcuts="Escape" onClick={onCancel}>{copy.discardKeep}</button>
      <button type="button" className="danger" aria-describedby={id + "-loss"} onClick={onConfirm}>{copy.discardConfirm}</button>
    </footer>
  </dialog>;
}

function draftLineError(text: string, copy: (typeof labels)[keyof typeof labels]): { message: string; offset?: number } | null {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > maxDraftBytes) return { message: copy.tooLong(bytes - maxDraftBytes) };
  // 안내는 코드 포인트로 세지만 textarea의 선택 위치는 UTF-16 단위다.
  let offset = 0;
  let position = 0;
  for (const c of text) {
    position++;
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") return { message: copy.multiline(position), offset };
    if (c < " " || (c >= "\x7f" && c <= "\x9f")
      || (c >= "\u202a" && c <= "\u202e") || (c >= "\u2066" && c <= "\u2069")) {
      return { message: copy.control(position, "U+" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")), offset };
    }
    offset += c.length;
  }
  // 탭·줄바꿈·방향 제어 문자만 남아도 위에서 위치를 알려 선택할 수 있게 한다.
  if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text)) return { message: copy.blank };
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
  const controller = useContext(ControllerContext);
  const beforeInsert = useRef<ReturnType<typeof inputLine>>(null);
  const undoStarted = useRef(false);
  const [undo, setUndo] = useState<"undoing" | "undoSent" | "undoUnknown" | "restoreFailed" | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const compositionKeys = useCompositionKeys();
  const status = useRef<HTMLParagraphElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const [helpOrigin, setHelpOrigin] = useState<HTMLElement | null>(null);
  const restoreAfterConfirmation = useRef<HTMLButtonElement | HTMLTextAreaElement | null>(null);
  const locked = useRef(false);
  const pendingRenewal = useRef<Renewal | null>(null);
  const checking = useRef(false);
  const [receiptCheckFailed, setReceiptCheckFailed] = useState(false);
  const title = useId();
  // 화면을 떠났다가 돌아온 경우 고쳐 둔 내용을 이어 받는다(없으면 원본).
  const [text, setText] = useState(draft.text ?? draft.original);
  type EditSelection = Parameters<HTMLTextAreaElement["setSelectionRange"]>;
  const [previousEdit, setPreviousEdit] = useState<{ text: string; selection: EditSelection } | null>(null);
  const pendingSelection = useRef<EditSelection | null>(null);
  useLayoutEffect(() => {
    // React가 수정본을 textarea에 반영한 뒤에만 선택 범위를 복원한다.
    if (pendingSelection.current) {
      editor.current?.setSelectionRange(...pendingSelection.current);
      pendingSelection.current = null;
    }
  }, [text]);
  const [editChanged, setEditChanged] = useState(false);
  function changeText(next: string, previous: typeof previousEdit = null) {
    // 확인 거절은 적용을 요청한 문구에만 해당한다. 터미널 상태에 따른 거절 안내는 유지한다.
    if (next !== text && outcome === "rejected" && rejection === "draft_confirmation_required") {
      setResult(null);
    }
    setEditChanged(false);
    setPreviousEdit(previous);
    setText(next);
    onEdit?.(next);
  }
  const [confirmation, setConfirmation] = useState<ReviewConfirmation | null>(null);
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
  const recovered = (outcome === "retry" || outcome === "uncertain" || outcome === "checking") && rule?.rule_revision === expected_rule_revision
    && target?.reason_code === "ai-draft-applied"
    && target.applied_draft_key === editKey();
  // 다음 목록에서 적용 기록이 사라져도 이 편집본의 확인된 성공은 유지한다.
  if (recovered) setResult("applied");
  const [staleOnApply, setStaleOnApply] = useState(false);
  const stale = staleOnApply || !current || target?.draft_stale || output !== draft.output || outcome === "stale" || outcome === "refused";
  // 대기열 진입 전에 거절된 요청은 초안이 낡아도 부분 입력 가능성이 없다.
  const result = outcome === "retry" && stale ? (busyKind === "unqueued" ? "rejected" : "uncertain")
    : outcome;
  const sensitive = text === "[redacted]";
  const lineError = sensitive ? null : draftLineError(text, copy);
  const fieldError = sensitive ? t("automation.fields.sensitive") : lineError?.message ?? null;
  const invalidOffset = lineError?.offset;
  const valid = fieldError === null;
  const risks = useMemo(() => valid ? draftRisks(text) : [], [text, valid]);
  const popup = !stale && risks.length ? "dialog" : undefined;
  // 초안이 더 이상 데몬의 현재 초안이 아니면(다른 창의 적용·버리기, 규칙 변경) 새 초안 요청도 버리기도 할 수 없다.
  // "터미널을 확인하세요"만으로는 무엇을 해야 할지 알 수 없으므로 원인과 다음 행동을 따로 알린다.
  const guardNotice = result === "rejected" ? guardReason(rejection, copy) : null;
  const reviewSyncRequired = useAutomationStore(s => s.reviewSyncRequired);
  const notice = result === "refused" && current && reviewSyncRequired ? copy.renewOffline
    : result === "rejected" && stale ? (current ? copy.stale : copy.gone)
    : result === "rejected" && rejection === "automation_restore_failed"
    ? t("automation.error.rejected.automation_restore_failed")
    : result === "rejected" && fieldError ? null
    : result === "rejected" ? (guardNotice ? `${guardNotice} ${copy.guardTail}` : copy.rejected(rejection))
    : (result === "refused" || result === "stale") && !current ? copy.gone
    : result === "refused" && rejection === "automation_restore_failed" ? t("automation.error.rejected.automation_restore_failed")
    : result === "refused" && rejection === "unsent-input" ? copy.renewUnsent
    : result === "refused" && rejection === "other-writer" ? copy.renewWriting
    : result === "retry" && busyKind ? copy[busyKind === "pending" ? "busyPending" : "busyUnqueued"]
    : result ? copy[result] : !current ? copy.gone : stale ? copy.stale : editChanged ? copy.editChanged : valid ? copy.hint : null;
  const comparison = useMemo(() => valid && text !== draft.original
    ? draftComparison(draft.original, text) : null, [valid, draft.original, text]);
  const showDiff = comparison !== null;
  const showUndo = result === "applied" && beforeInsert.current && !undoStarted.current;
  // 재생성은 편집값을 보내지 않는다. 요청 중과 접수 뒤에도 같은 편집 칸을 유지한다.
  const resolved = result === "recorded" || result === "applied" || result === "discarded";
  const renewalEnded = result === "requested" || result === "renewUnknown";
  const settled = resolved || renewalEnded;
  const editorBusy = result === "busy" || result === "checking";
  const busy = editorBusy || result === "renewing" || undo === "undoing";
  const unconfirmed = result === "uncertain" || result === "checking" || result === "discardUnknown" || result === "retry";
  const syncPendingEdit = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const field = editor.current;
    if (!field || unconfirmed || editorBusy) return;
    // setRangeText는 input 없이 네이티브 select만 보낼 수 있다. 단순 커서 이동은 무시한다.
    const syncSelection = () => {
      if (document.activeElement === field && field.value !== (sensitive ? "" : text)) {
        changeText(auditText(field.value));
      }
    };
    syncPendingEdit.current = syncSelection;
    field.addEventListener("select", syncSelection);
    // 새 초안 목록이 select보다 먼저 도착하면 React가 이전 값으로 다시 그리기 전에 편집을 읽는다.
    const unsubscribe = useAutomationStore.subscribe((next, prev) => {
      if (next.rules !== prev.rules && next.openDraft === draft) syncSelection();
    });
    return () => {
      unsubscribe();
      syncPendingEdit.current = null;
      field.removeEventListener("select", syncSelection);
    };
  });
  const canRetry = result === "retry" && !stale && valid;
  // 응답이 유실돼도 재전송 없이 기록을 조회할 수 있다. 대기열에 들어가지 않은 경우만 제외한다.
  const canCheckReceipt = result === "uncertain" || (canRetry && busyKind !== "unqueued");
  const canRenew = stale && current && !busy && !settled && !unconfirmed && !reviewSyncRequired;
  const showSelectEdits = renewalEnded || result === "discardUnknown"
    || (canRenew && result === "refused" && rejection === "unsent-input");
  // 작성 중에는 초안 ID가 잠시 사라진다. 다른 초안이나 규칙이 확인되면 이전 요청의 응답을 기다리지 않는다.
  const replaced = (target?.draft_id != null && target.draft_id !== draft_id)
    || (rule?.rule_revision != null && rule.rule_revision !== expected_rule_revision);
  useLayoutEffect(() => {
    const renewal = draft.renewal;
    if (!renewal || renewal.client !== client || replaced) return;
    pendingRenewal.current = renewal.phase === "renewing" ? renewal : null;
    locked.current = renewal.phase !== "refused";
    setRejection(renewal.reason ?? "");
    setResult(renewal.phase);
  }, [draft.renewal, client, replaced]);
  useLayoutEffect(() => {
    if (!reviewSyncRequired || !pendingRenewal.current) return;
    updateRenewal(pendingRenewal.current, { ...pendingRenewal.current, phase: "renewUnknown" });
    pendingRenewal.current = null;
    setResult(current => current === "renewing" ? "renewUnknown" : current);
  }, [reviewSyncRequired]);
  useLayoutEffect(() => {
    if (!pendingRenewal.current || (pendingRenewal.current.client === client && !replaced)) return;
    updateRenewal(pendingRenewal.current);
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
  }, [result, renewalEnded, undo]);
  useLayoutEffect(() => {
    // WebKit에서 마우스로 연 확인창은 닫아도 호출 단추로 초점을 돌려주지 않을 수 있다.
    if (confirmation || !restoreAfterConfirmation.current) return;
    const target = restoreAfterConfirmation.current;
    restoreAfterConfirmation.current = null;
    (target.isConnected && !target.disabled ? target : status.current)?.focus();
  }, [confirmation]);
  useDraftFocusRecovery(dialog, (!!stale || reviewSyncRequired) && !busy && !settled, !!current && !reviewSyncRequired, !!canRenew);
  useLayoutEffect(() => {
    if (!helpOrigin) return;
    helpButton.current?.focus();
    // 이미 초점이 있는 버튼은 도움말에 밀려도 focus()만으로 스크롤되지 않는다.
    const panel = dialog.current;
    if (panel) panel.scrollTop = panel.scrollHeight;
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
  const needsDiscardConfirmation = text !== draft.original || previousEdit !== null;
  if (confirmation && (reviewSyncRequired || confirmation.text !== text || (confirmation.action === "apply_draft"
    ? stale : !current || confirmation.draftId !== draft_id))) setConfirmation(null);

  // Status is read-only even if a restart replaced every live target.
  // Never send the edited line or an acknowledgement on this path.
  async function checkReceipt() {
    if (!client || checking.current || !canCheckReceipt || (canRetry && locked.current)) return;
    checking.current = true;
    locked.current = true;
    setReceiptCheckFailed(false);
    setResult("checking");
    let next: "recorded" | "retry" | "uncertain" = canRetry ? "retry" : "uncertain";
    try {
      const key = editKey();
      const receipt = await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action: "draft_status", draft_apply_key: key,
      });
      if (receipt.rule_id === rule_id && receipt.applied_draft_key === key) next = "recorded";
      else setReceiptCheckFailed(true);
    } catch (error) {
      // 입력 결과 불명은 적용 응답과 마찬가지로 재전송을 막고, 조회 자체의 실패는 기존 상태를 유지한다.
      if ((error as { code?: string } | null)?.code === "INPUT_OUTCOME_UNKNOWN") next = "uncertain";
      else setReceiptCheckFailed(true);
    } finally {
      locked.current = next !== "retry";
      // 조회 중 목록에서 같은 편집본의 적용이 확인됐으면 그 결과를 유지한다.
      setResult(current => current === "checking" ? next : current);
      checking.current = false;
    }
  }

  async function renew() {
    if (locked.current || !canRenew || !client) return;
    setHelpOrigin(null);
    locked.current = true;
    const request: Renewal = { client, phase: "renewing" };
    pendingRenewal.current = request;
    // select보다 먼저 재생성을 누르면 화면의 최신 값과 요청 상태를 함께 보존한다.
    const edited = editor.current && editor.current.value !== (sensitive ? "" : text)
      ? auditText(editor.current.value) : undefined;
    if (edited !== undefined) {
      setText(edited);
      setPreviousEdit(null);
      setEditChanged(false);
    }
    updateRenewal(draft, request, edited);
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
    // 응답이 select 이벤트보다 먼저 도착해도 최신 범위 편집을 보존한다.
    syncPendingEdit.current?.();
    updateRenewal(request, { client, phase: response, reason });
    locked.current = response !== "refused";
    setRejection(reason);
    setResult(response);
    void refreshReviewIfCurrent(client);
  }

  async function undoInsert() {
    if (undoStarted.current || !client || result !== "applied") return;
    const before = beforeInsert.current;
    const after = inputLine(controller, session_id);
    if (!before || !after || before.view !== after.view || before.index !== after.index ||
        after.left !== before.left + text ||
        after.right !== before.right || before.seq === after.seq ||
        typeof Intl.Segmenter !== "function" ||
        new Intl.Segmenter().segment(after.left).containing(before.left.length)?.index !== before.left.length) {
      setUndo("undoUnknown");
      return;
    }
    undoStarted.current = true;
    setUndo("undoing");
    try {
      const response = await client.automationUpdate({
        action: "undo", rule_id, session_id, expected_rule_revision, draft_id,
        draft_apply_key: editKey(), draft_output_seq: after.seq,
      });
      setUndo(response.rule_id === rule_id && response.targets.some(target =>
        target.session_id === session_id && target.reason_code === "ai-draft-undo-sent") ? "undoSent" : "undoUnknown");
    } catch (error) {
      const failure = error as { code?: string; details?: { reason_code?: string } } | null;
      // 규칙 로딩 실패는 되돌리기 실행 전 거절이다. 전달 여부가 불명확하면 재전송하지 않는다.
      if (failure?.code === "BUSY" && failure.details?.reason_code === "automation_restore_failed") {
        undoStarted.current = false;
        setUndo("restoreFailed");
      } else {
        setUndo("undoUnknown");
      }
    } finally {
      void refreshReviewIfCurrent(client);
    }
  }

  async function resolve(action: "apply_draft" | "discard_draft", confirmed?: string) {
    if (locked.current || !current || !client || useAutomationStore.getState().reviewSyncRequired) return;
    setHelpOrigin(null);
    const apply = action === "apply_draft";
    const changedField = editor.current?.value !== (sensitive ? "" : text) ? editor.current : null;
    if (apply && (stale || !valid || sessionOutputRevision(session_id) !== draft.output)) {
      // 새 출력으로 적용을 막을 때도 아직 input 이벤트가 오지 않은 편집은 보존한다.
      if (changedField && !unconfirmed) changeText(auditText(changedField.value));
      // 출력 갱신 전에 재시도해도 이전 요청의 미확정 상태와 기록 조회를 유지한다.
      setStaleOnApply(true);
      return;
    }
    // setRangeText 등으로 input 이벤트 없이 표시값이 바뀌면 이전 검토·확인을 사용하지 않는다.
    if (changedField) {
      if (unconfirmed) {
        // 재시도는 최초 요청과 같은 내용만 허용한다.
        changedField.value = text;
      } else {
        const edited = auditText(changedField.value);
        changeText(edited);
        if (!apply) {
          setConfirmation({ action, text: edited, draftId: draft_id });
          return;
        }
        setResult(null);
        setEditChanged(true);
      }
      // 확인창이 열려 있는 동안에는 뒤쪽 편집 칸이 비활성 상태다.
      if (confirmed !== undefined) restoreAfterConfirmation.current = changedField;
      else changedField.focus();
      return;
    }
    if (!apply && needsDiscardConfirmation && confirmed !== text) {
      setConfirmation({ action, text, draftId: draft_id });
      return;
    }
    if (apply && confirmed !== text && risks.length) {
      setConfirmation({ action, text, risks });
      return;
    }
    locked.current = true;
    if (apply && !canRetry) beforeInsert.current = inputLine(controller, session_id);
    setReceiptCheckFailed(false);
    setResult("busy");
    try {
      const receipt = await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action, ...(apply ? { draft_text: text } : {}),
        ...(apply && confirmed === text ? {
          draft_confirmation_sha256: sha256Hex(new TextEncoder().encode(draft_id + "\0" + text)),
        } : {}),
      });
      // 적용은 이미 입력됐을 수 있다. 같은 편집본의 확인 정보가 없으면 기록 조회만 허용한다.
      if (apply && (receipt?.rule_id !== rule_id || receipt.applied_draft_key !== editKey())) {
        setResult("uncertain");
        return;
      }
      setResult(apply ? "applied" : "discarded");
    } catch (error) {
      const failure = error as { code?: string; message?: string; details?: { reason_code?: string } } | null;
      const code = failure?.code;
      const reason = failure?.details?.reason_code ?? "";
      // 규칙 조회는 적용·버리기 전에 끝난다. 재시도라면 이전 적용의 미확정 상태는 유지한다.
      const priorInsertUnconfirmed = canRetry && busyKind !== "unqueued";
      if (!priorInsertUnconfirmed && code === "BUSY" && reason === "automation_restore_failed") {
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
      const retryable = !code || code === "BUSY" || code === "DAEMON_UNAVAILABLE" || code === "TIMEOUT";
      // 재시도 거절은 이번 요청에만 해당한다. 앞선 적용이 미확정이면 기록 조회만 허용한다.
      const retryRefused = priorInsertUnconfirmed && (!retryable || busyCase === "unqueued");
      const uncertain = apply && (code === "INPUT_OUTCOME_UNKNOWN" || retryRefused);
      const retry = apply && !uncertain && retryable;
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

  // 거절 응답이 빨라도 같은 더블클릭으로 다시 입력하지 않는다. 키보드 클릭은 detail이 0이다.
  function applyDraft(event: React.MouseEvent<HTMLButtonElement>) {
    if (event.detail > 1) return;
    void resolve("apply_draft");
  }

  const keys = confirmationKeys(() => {
    if (busy || confirmation) return;
    if (helpOrigin) toggleHelp(helpOrigin);
    else close();
  });
  return (<>
    <dialog {...compositionKeys} {...keys}
      onKeyDown={event => {
        // 확인을 취소한 Enter가 초점을 돌려받은 단추를 다시 누르지 않게 한다.
        if (event.key === "Enter" && event.repeat &&
            (event.target === applyButton.current || event.target === discardButton.current)) {
          event.preventDefault();
        }
        // 편집이나 창 크기 변경으로 넘침이 달라지므로 Tab 순환 직전에 스크롤할 미리보기만 포함한다.
        if (event.key === "Tab" && !event.defaultPrevented) {
          for (const preview of event.currentTarget.querySelectorAll("pre")) {
            const overflows = preview.scrollHeight > preview.clientHeight || preview.scrollWidth > preview.clientWidth;
            // 현재 위치를 먼저 빼면 Tab 순환이 대화상자 끝이나 처음에서 다시 시작된다.
            if (overflows || preview === document.activeElement) preview.tabIndex = 0;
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
          {t("automation.fields.before")} <del>{comparison.before}</del>{"\n"}
          <span id={title + "-after"}>{t("automation.fields.after")} <ins>{comparison.after}</ins></span>
        </> : draft.original}</pre>
        <label htmlFor={title + "-edit"}>{copy.edit}
          <textarea readOnly={unconfirmed} id={title + "-edit"} ref={editor} rows={3} value={sensitive ? "" : text} disabled={editorBusy}
            spellCheck={false} autoComplete="off" aria-invalid={!valid} aria-describedby={title + "-status"}
            aria-details={title + "-comparison"}
            aria-errormessage={fieldError ? title + "-error" : undefined}
            onKeyDown={handleReviewTextKey}
            onBlur={e => {
              // select보다 먼저 초점이 이동해도 목록 갱신이 편집값을 덮지 않게 한다.
              if (!unconfirmed && !editorBusy && e.currentTarget.value !== (sensitive ? "" : text)) {
                changeText(auditText(e.currentTarget.value));
              }
            }}
            onInput={e => {
              if (!unconfirmed && !editorBusy) changeText(auditText(e.currentTarget.value));
            }} />
        </label>
        {!unconfirmed && text !== draft.original && <div>{copy.changed} <button type="button" disabled={editorBusy}
          aria-controls={title + "-edit"} aria-details={title + "-comparison"}
          onClick={() => {
            // setRangeText는 input 이벤트 없이 선택 영역이나 커서 위치의 내용을 바꿀 수 있다.
            const field = editor.current;
            if (!field) return;
            const latest = auditText(field.value);
            changeText(draft.original, sensitive || latest === "[redacted]" || latest === draft.original ? null : {
              text: latest,
              selection: [field.selectionStart, field.selectionEnd, field.selectionDirection],
            });
            field.focus();
          }}>{copy.restore}</button></div>}
        {!unconfirmed && previousEdit !== null && <div>
          <button type="button" disabled={editorBusy} aria-controls={title + "-edit"}
            onClick={() => {
              // 원본 복원 뒤 input 이벤트 없이 바뀐 편집값도 새 수정으로 취급한다.
              const latest = editor.current?.value ?? text;
              pendingSelection.current = latest === text ? previousEdit.selection : null;
              changeText(latest === text ? previousEdit.text : auditText(latest));
              editor.current?.focus();
            }}>{copy.restoreEdits}</button>
        </div>}
      </>}
      <p ref={status} tabIndex={busy ? 0 : -1} id={title + "-status"} role="status" aria-live="polite" aria-atomic="true">
        {receiptCheckFailed && canCheckReceipt && <>{copy.checkFailed} </>}
        {undo === "restoreFailed" ? t("automation.error.rejected.automation_restore_failed") : undo ? copy[undo] : notice}
        {showUndo && !client && <> {copy.undoOffline}</>}
        {reviewSyncRequired && current && !busy && !settled && result !== "refused" && (!unconfirmed || canRetry)
          && <> {copy.syncPending}</>}
        {!resolved && fieldError && <>{notice && " "}<span id={title + "-error"}>{fieldError}</span></>}
      </p>
      {!resolved && !unconfirmed && invalidOffset !== undefined && (
        <button type="button" disabled={editorBusy} aria-controls={title + "-edit"} aria-describedby={title + "-error"}
          onClick={() => {
            const field = editor.current;
            if (!field || field.value !== text) return;
            field.focus();
            field.setSelectionRange(invalidOffset, invalidOffset + 1);
          }}>{copy.selectInvalid}</button>
      )}
      {canRenew && <p id={title + "-renew"}>{copy.renewHint}</p>}
      {showSelectEdits && text && !sensitive && (
        <button type="button" aria-controls={title + "-edit"} onClick={() => {
          editor.current?.focus();
          editor.current?.select();
        }}>{copy.selectEdits}</button>
      )}
      {helpOrigin && <p role="note" id={title + "-help"}>{copy.helpText}</p>}
      <footer>
        <button type="button" disabled={busy} aria-keyshortcuts={helpOrigin || busy ? undefined : "Escape"}
          onClick={close}>{settled || unconfirmed || !current ? copy.close : copy.back}</button>
        {showUndo &&
          <button type="button" disabled={!client} aria-describedby={title + "-status"} onClick={() => void undoInsert()}>{copy.undo}</button>}
        {canCheckReceipt && <button type="button" disabled={!client}
          aria-describedby={title + "-status"} onClick={() => void checkReceipt()}>{copy.check}</button>}
        {canRetry && <button ref={applyButton} type="button" aria-haspopup={popup} aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
          disabled={reviewSyncRequired} onClick={applyDraft}>{copy.retryApply}</button>}
        {!settled && !unconfirmed && <>
          <button type="button" ref={helpButton} disabled={busy} aria-label={copy.help} title={copy.help}
            aria-keyshortcuts={helpOrigin ? "? Escape" : "?"} aria-expanded={!!helpOrigin}
            aria-controls={helpOrigin ? title + "-help" : undefined} aria-describedby={helpOrigin ? title + "-help" : undefined}
            onClick={event => toggleHelp(event.currentTarget)}>?</button>
          {controller?.projects && <button type="button" aria-haspopup="dialog"
            disabled={stale || !valid || busy || reviewSyncRequired}
            onClick={() => {
              const projects = controller.projects;
              if (!projects || locked.current || sessionOutputRevision(session_id) !== draft.output) return;
              const latest = auditText(editor.current?.value ?? text);
              if (latest !== text) {
                changeText(latest);
                setEditChanged(true);
                editor.current?.focus();
                return;
              }
              close();
              useWorkbenchStore.getState().openModal({ kind: "projects", editorInsert: { projectId: projects.id, text } });
            }}>{t("project.chooseInsertFile")}</button>}
          {canRenew && <button type="button" aria-describedby={result === "refused" ? `${title}-status ${title}-renew` : title + "-renew"}
            onClick={() => void renew()}>{copy.renew}</button>}
          <button type="button" ref={discardButton} aria-haspopup={needsDiscardConfirmation ? "dialog" : undefined}
            disabled={!current || busy || reviewSyncRequired} onClick={() => void resolve("discard_draft")}>{copy.discard}</button>
          <button ref={applyButton} type="button" className="primary" aria-haspopup={popup} aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
            disabled={stale || !valid || busy || reviewSyncRequired} onClick={applyDraft}>{copy.apply}</button>
        </>}
      </footer>
    </dialog>
    {confirmation?.action === "discard_draft" && <DiscardEditedDraft key={confirmation.text} label={label}
      onCancel={() => {
        restoreAfterConfirmation.current = discardButton.current;
        setConfirmation(null);
      }}
      onConfirm={() => {
        setConfirmation(null);
        void resolve("discard_draft", confirmation.text);
      }} />}
    {confirmation?.action === "apply_draft" && <DraftRiskDialog label={label} confirmation={confirmation} retry={canRetry}
      onCancel={() => {
        restoreAfterConfirmation.current = applyButton.current;
        setConfirmation(null);
      }}
      onConfirm={() => {
        setConfirmation(null);
        void resolve("apply_draft", confirmation.text);
      }} />}
  </>);
}
