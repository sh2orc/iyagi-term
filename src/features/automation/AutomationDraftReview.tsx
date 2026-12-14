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
import { useAutomationStore, type AutomationReviewDraft } from "./automationStore";
import { useDraftFocusRecovery } from "./draftReviewFocus";
import "./automationDraftReview.css";

const subscribeSecond = createVisibleTicker(1_000);

const labels = {
  ko: {
    title: "초안 검토", line: "검토를 열 때 터미널에 보인 줄", empty: "빈 줄", unavailable: "이 창에서 터미널 줄을 읽을 수 없습니다.",
    original: "AI 원본", edit: "적용할 내용", changed: "원본에서 수정됨", restore: "원본으로 되돌리기",
    help: "초안 검토 도움말",
    helpText: "Tab으로 버튼을 이동하고 ?로 도움말을 여닫습니다. 편집 칸에서는 ?가 그대로 입력됩니다. 수정 전후를 비교하고 필요하면 원본으로 되돌리세요. 적용해도 Enter는 보내지 않습니다. Esc는 도움말을 먼저 닫고, 다시 누르면 편집을 취소합니다.",
    hint: "현재 커서에 한 줄만 넣습니다. Enter는 보내지 않으며 자동 입력은 계속 꺼져 있습니다.",
    invalid: "제어 문자와 줄바꿈 없이 한 줄로 입력하세요 (최대 4,096바이트).",
    stale: "터미널이나 초안이 바뀌어 적용할 수 없습니다. 터미널을 확인하세요.",
    gone: "이 초안은 더 이상 이 규칙의 현재 초안이 아닙니다. 다른 창에서 적용·버렸거나 규칙이 바뀌었습니다. 이 창을 닫고 목록에서 최신 상태를 확인하세요.",
    renew: "새 초안 요청",
    renewHint: "같은 터미널의 현재 상태로 다시 작성합니다. 기존 초안과 편집 내용은 대체되며 자동 입력은 꺼져 있습니다.",
    refused: "새 초안을 요청할 수 없습니다. 터미널 연결과 규칙 상태를 확인하세요. 편집 내용은 이 창에 남아 있습니다.",
    requested: "새 초안을 요청했습니다. 이 창을 닫고 새 초안이 준비되면 다시 검토하세요. 자동 입력은 꺼져 있습니다.",
    retry: "처리 결과를 확인하지 못했습니다. 터미널을 확인한 뒤 같은 내용으로 다시 시도할 수 있습니다.",
    retryApply: "같은 초안 적용 재시도",
    busyPending: "같은 초안을 다른 요청이 이미 적용하고 있었습니다. 이 요청은 터미널에 아무것도 입력하지 않았습니다. 잠시 뒤 결과를 다시 확인하세요.",
    busyUnqueued: "터미널이 입력을 받아들이지 않아 적용하지 않았습니다. 터미널에는 아무것도 입력되지 않았습니다. 잠시 뒤 같은 초안으로 다시 시도하세요.",
    uncertain: "처리 결과를 확인하지 못했습니다. 일부만 입력됐을 수 있어 재전송하지 않습니다. 원래 터미널을 확인하세요.",
    check: "적용 기록만 확인",
    checking: "적용 기록을 확인하는 중…",
    recorded: "원래 터미널에 적용한 기록이 있습니다. Enter를 보내지 않았습니다. 다시 입력하지 않았습니다.",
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
    help: "Draft review help",
    helpText: "Use Tab to move between controls and ? to toggle help. In the editor, ? types a question mark. Compare your edits and restore the original if needed. Inserting text does not send Enter. Press Esc to close help, then Esc again to cancel edits.",
    hint: "Insert one line at the cursor without sending Enter. Automatic input stays off.",
    invalid: "Use a single line without control characters (up to 4,096 bytes).",
    stale: "The terminal or draft changed. Check the terminal before continuing.",
    gone: "This draft is no longer the current draft for this rule. Another window applied or discarded it, or the rule changed. Close this dialog and check the list.",
    renew: "Request new draft",
    renewHint: "Use the current state of this terminal. This replaces the draft and edits. Automatic input stays off.",
    refused: "Could not request a new draft. Check the terminal connection and rule. Your edits remain in this dialog.",
    requested: "New draft requested. Close this dialog and review the new draft when ready. Automatic input stays off.",
    retry: "Insert unconfirmed. Check the terminal before retrying the exact same draft.",
    retryApply: "Retry the same draft",
    busyPending: "Another request was already applying this draft. This request inserted nothing. Check the result again in a moment.",
    busyUnqueued: "Not inserted: the terminal is not accepting input right now. Nothing reached the terminal. Try the same draft again in a moment.",
    uncertain: "Insert unconfirmed. Some text may have reached the original terminal. Check it before typing. Resending is blocked.",
    check: "Check insert receipt only",
    checking: "Checking insert receipt…",
    recorded: "Inserted into the original terminal without Enter. Nothing was sent again.",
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

function validLine(text: string) {
  return text.trim() !== "" && new TextEncoder().encode(text).length <= 4096
    && !Array.from(text).some(c => c < " " || (c >= "\x7f" && c <= "\x9f")
      || (c >= "\u2028" && c <= "\u202e") || (c >= "\u2066" && c <= "\u2069"));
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
  const checking = useRef(false);
  const title = useId();
  // 화면을 떠났다가 돌아온 경우 고쳐 둔 내용을 이어 받는다(없으면 원본).
  const [text, setText] = useState(draft.text ?? draft.original);
  const [confirmation, setConfirmation] = useState<DraftConfirmation | null>(null);
  const [outcome, setResult] = useState<"busy" | "checking" | "recorded" | "uncertain" | "retry" | "unknown" | "applied" | "discarded" | "requested" | "refused" | "rejected" | "stale" | null>(null);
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
  const stale = !current || target?.draft_stale || output !== draft.output || outcome === "stale" || outcome === "refused";
  const result = recovered ? "applied" : outcome === "retry" && stale ? "uncertain" : outcome;
  const sensitive = text === "[redacted]";
  const valid = !sensitive && validLine(text);
  const risks = useMemo(() => valid ? draftRisks(text) : [], [text, valid]);
  const popup = !stale && risks.length ? "dialog" : undefined;
  const fieldError = valid ? null : sensitive ? t("automation.fields.sensitive") : copy.invalid;
  // 초안이 더 이상 데몬의 현재 초안이 아니면(다른 창의 적용·버리기, 규칙 변경) 새 초안 요청도 버리기도 할 수 없다.
  // "터미널을 확인하세요"만으로는 무엇을 해야 할지 알 수 없으므로 원인과 다음 행동을 따로 알린다.
  const guardNotice = result === "rejected" ? guardReason(rejection, copy) : null;
  const notice = result === "rejected" ? (guardNotice ? `${guardNotice} ${copy.guardTail}` : copy.rejected(rejection))
    : result === "retry" && busyKind ? copy[busyKind === "pending" ? "busyPending" : "busyUnqueued"]
    : result ? copy[result] : !current ? copy.gone : stale ? copy.stale : valid ? copy.hint : null;
  const showDiff = valid && text !== draft.original;
  const settled = result === "recorded" || result === "applied" || result === "discarded" || result === "requested";
  const busy = result === "busy" || result === "checking";
  const unconfirmed = result === "uncertain" || result === "checking" || result === "unknown" || result === "retry";
  const canRetry = result === "retry" && !stale && valid;
  const canRenew = stale && current && !busy && !settled && !unconfirmed;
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
    if (result) status.current?.focus();
  }, [result]);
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
    if (!client || checking.current || result !== "uncertain") return;
    checking.current = true;
    locked.current = true;
    setResult("checking");
    try {
      const key = editKey();
      const receipt = await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action: "draft_status", draft_apply_key: key,
      });
      setResult(receipt.rule_id === rule_id && receipt.applied_draft_key === key ? "recorded" : "uncertain");
    } catch {
      setResult("uncertain");
    } finally {
      checking.current = false;
    }
  }

  async function resolve(action: "apply_draft" | "discard_draft" | "regenerate", confirmed?: string) {
    if (locked.current || !current || !client || (action === "regenerate" && !stale)) return;
    setHelpOrigin(null);
    const apply = action === "apply_draft";
    if (apply && (stale || !valid || sessionOutputRevision(session_id) !== draft.output)) {
      setResult("stale");
      return;
    }
    if (apply && confirmed !== text && risks.length) {
      setConfirmation({ text, risks });
      return;
    }
    locked.current = true;
    setResult("busy");
    try {
      await client.automationUpdate({
        rule_id, session_id, expected_rule_revision, draft_id,
        action, ...(apply ? { draft_text: text } : {}),
        ...(apply && confirmed === text ? {
          draft_confirmation_sha256: sha256Hex(new TextEncoder().encode(draft_id + "\0" + text)),
        } : {}),
      });
      setResult(action === "regenerate" ? "requested" : apply ? "applied" : "discarded");
    } catch (error) {
      const failure = error as { code?: string; message?: string; details?: { reason_code?: string } } | null;
      const code = failure?.code;
      const reason = failure?.details?.reason_code ?? "";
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
      } else setResult(!refused ? "unknown" : action === "regenerate" ? "refused" : "stale");
    } finally {
      void useAutomationStore.getState().refresh(client);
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
        keys.onKeyDown?.(event);
        if (event.key !== "?" || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || busy || settled || unconfirmed || confirmation ||
            event.target === editor.current) return;
        event.preventDefault();
        toggleHelp(event.target as HTMLElement);
      }}
      ref={dialog} className="automation-draft-review" aria-labelledby={title} aria-describedby={title + "-status"}>
      <h2 id={title}>{copy.title} · {label}</h2>
      {!settled && <>
        <div id={title + "-line"}>{copy.line}</div>
        <pre role="group" aria-labelledby={title + "-line"}>{draft.line === undefined ? copy.unavailable : draft.line || copy.empty}</pre>
        <div id={title + "-original"}>{showDiff ? t("automation.fields.diff") : copy.original}</div>
        <pre id={title + "-comparison"} role="group" aria-labelledby={title + "-original"}>{showDiff ? <>
          {t("automation.fields.before")} <del>{draft.original}</del>{"\n"}
          <span id={title + "-after"}>{t("automation.fields.after")} <ins>{text}</ins></span>
        </> : draft.original}</pre>
        <label htmlFor={title + "-edit"}>{copy.edit}
          <textarea readOnly={unconfirmed} id={title + "-edit"} ref={editor} rows={3} value={sensitive ? "" : text} disabled={busy}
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
            onChange={e => { const next = auditText(e.target.value); setText(next); onEdit?.(next); }} />
        </label>
        {!unconfirmed && text !== draft.original && <div>{copy.changed} <button type="button" disabled={busy}
          aria-controls={title + "-edit"} aria-details={title + "-comparison"}
          onClick={() => { setText(draft.original); onEdit?.(draft.original); editor.current?.focus(); }}>{copy.restore}</button></div>}
      </>}
      <p ref={status} tabIndex={busy ? 0 : -1} id={title + "-status"} role="status" aria-live="polite" aria-atomic="true">
        {notice}
        {!settled && fieldError && <>{notice && " "}<span id={title + "-error"}>{fieldError}</span></>}
      </p>
      {canRenew && <p id={title + "-renew"}>{copy.renewHint}</p>}
      {helpOrigin && <p role="note" id={title + "-help"} aria-label={copy.help}>{copy.helpText}</p>}
      <footer>
        <button type="button" disabled={busy} aria-keyshortcuts={helpOrigin || busy ? undefined : "Escape"}
          onClick={close}>{settled || unconfirmed || !current ? copy.close : copy.back}</button>
        {result === "uncertain" && <button type="button" disabled={!client}
          aria-describedby={title + "-status"} onClick={() => void checkReceipt()}>{copy.check}</button>}
        {canRetry && <button ref={applyButton} type="button" aria-haspopup={popup} aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
          onClick={() => void resolve("apply_draft")}>{copy.retryApply}</button>}
        {!settled && !unconfirmed && <>
          <button type="button" ref={helpButton} disabled={busy} aria-label={copy.help} title={copy.help}
            aria-keyshortcuts={helpOrigin ? "? Escape" : "?"} aria-expanded={!!helpOrigin}
            aria-controls={helpOrigin ? title + "-help" : undefined} aria-describedby={helpOrigin ? title + "-help" : undefined}
            onClick={event => toggleHelp(event.currentTarget)}>?</button>
          {canRenew && <button type="button" aria-describedby={title + "-renew"}
            onClick={() => void resolve("regenerate")}>{copy.renew}</button>}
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
