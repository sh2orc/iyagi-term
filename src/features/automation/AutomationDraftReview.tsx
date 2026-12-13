import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { useAutomationStore } from "./automationStore";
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
    renew: "새 초안 요청",
    renewHint: "같은 터미널의 현재 상태로 다시 작성합니다. 기존 초안과 편집 내용은 대체되며 자동 입력은 꺼져 있습니다.",
    refused: "새 초안을 요청할 수 없습니다. 터미널 연결과 규칙 상태를 확인하세요. 편집 내용은 이 창에 남아 있습니다.",
    requested: "새 초안을 요청했습니다. 이 창을 닫고 새 초안이 준비되면 다시 검토하세요. 자동 입력은 꺼져 있습니다.",
    retry: "처리 결과를 확인하지 못했습니다. 터미널을 확인한 뒤 같은 내용으로 다시 시도할 수 있습니다.",
    retryApply: "같은 초안 적용 재시도",
    uncertain: "처리 결과를 확인하지 못했습니다. 일부만 입력됐을 수 있어 재전송하지 않습니다. 원래 터미널을 확인하세요.",
    check: "적용 기록만 확인",
    checking: "적용 기록을 확인하는 중…",
    recorded: "원래 터미널에 적용한 기록이 있습니다. Enter를 보내지 않았습니다. 다시 입력하지 않았습니다.",
    unknown: "처리 결과를 확인하지 못했습니다. 다시 입력하기 전에 터미널을 확인하세요.",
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
    renew: "Request new draft",
    renewHint: "Use the current state of this terminal. This replaces the draft and edits. Automatic input stays off.",
    refused: "Could not request a new draft. Check the terminal connection and rule. Your edits remain in this dialog.",
    requested: "New draft requested. Close this dialog and review the new draft when ready. Automatic input stays off.",
    retry: "Insert unconfirmed. Check the terminal before retrying the exact same draft.",
    retryApply: "Retry the same draft",
    uncertain: "Insert unconfirmed. Some text may have reached the original terminal. Check it before typing. Resending is blocked.",
    check: "Check insert receipt only",
    checking: "Checking insert receipt…",
    recorded: "Inserted into the original terminal without Enter. Nothing was sent again.",
    unknown: "Result unconfirmed. Check the terminal before typing again.",
    apply: "Insert into input line", discard: "Discard draft", close: "Close", back: "Cancel edits", busy: "Working…",
    applied: "Inserted without sending Enter. Check the terminal.", discarded: "Draft discarded. Nothing was inserted.",
  },
};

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

export function captureDraft(rule: AutomationRuleSnapshot | undefined, sessionId: string, registry?: TerminalRegistry) {
  const target = rule?.targets.find(t => t.session_id === sessionId);
  if (!rule?.rule_revision || rule.status !== "paused" || target?.reason_code !== "cli-draft"
    || !target.draft_id || !target.draft_preview || auditText(target.draft_preview) === "[redacted]") return null;
  // xterm exposes the rendered row, not the shell's private line editor. Never read another host.
  const pane = Object.values(useWorkbenchStore.getState().panes).find(p =>
    p.sessionId === sessionId && p.phase === "live" && normalizeHostId(p.hostId) === "local");
  const buffer = pane && registry?.get(pane.viewId)?.terminal.buffer?.active;
  const row = buffer?.getLine(buffer.baseY + buffer.cursorY) as { translateToString?(trim: boolean): string } | undefined;
  const line = row?.translateToString?.(true);
  return {
    rule_id: rule.rule_id, session_id: sessionId, expected_rule_revision: rule.rule_revision, draft_id: target.draft_id,
    original: target.draft_preview, line: line && auditText(line), output: sessionOutputRevision(sessionId),
  };
}

type Review = NonNullable<ReturnType<typeof captureDraft>>;

function validLine(text: string) {
  return text.trim() !== "" && new TextEncoder().encode(text).length <= 4096
    && !Array.from(text).some(c => c < " " || (c >= "\x7f" && c <= "\x9f")
      || (c >= "\u2028" && c <= "\u202e") || (c >= "\u2066" && c <= "\u2069"));
}

export function AutomationDraftReview({ draft, rules, client, label, onClose }: {
  draft: Review;
  rules: readonly AutomationRuleSnapshot[];
  client: AutomationPageClient | null;
  label: string;
  onClose: () => void;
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
  const [text, setText] = useState(draft.original);
  const [confirmation, setConfirmation] = useState<DraftConfirmation | null>(null);
  const [outcome, setResult] = useState<"busy" | "checking" | "recorded" | "uncertain" | "retry" | "unknown" | "applied" | "discarded" | "requested" | "refused" | "stale" | null>(null);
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
  const fieldError = valid ? null : sensitive ? t("automation.fields.sensitive") : copy.invalid;
  const notice = result ? copy[result] : stale ? copy.stale : valid ? copy.hint : null;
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
    if (apply && confirmed !== text) {
      const risks = draftRisks(text);
      if (risks.length) {
        setConfirmation({ text, risks });
        return;
      }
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
      const code = (error as { code?: string } | null)?.code;
      const refused = code === "REVISION_CONFLICT";
      // Missing RPC reply is recoverable with the same draft. A possibly
      // partial PTY write (INPUT_OUTCOME_UNKNOWN) must never be replayed.
      const retry = apply && (!code || code === "BUSY" || code === "DAEMON_UNAVAILABLE" || code === "TIMEOUT");
      locked.current = !refused && !retry;
      if (retry) setResult("retry");
      else if (apply && !refused) setResult("uncertain");
      else setResult(!refused ? "unknown" : action === "regenerate" ? "refused" : "stale");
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
            onChange={e => setText(auditText(e.target.value))} />
        </label>
        {!unconfirmed && text !== draft.original && <div>{copy.changed} <button type="button" disabled={busy}
          aria-controls={title + "-edit"} aria-details={title + "-comparison"}
          onClick={() => { setText(draft.original); editor.current?.focus(); }}>{copy.restore}</button></div>}
      </>}
      <p ref={status} tabIndex={busy ? 0 : -1} id={title + "-status"} role="status" aria-live="polite" aria-atomic="true">
        {notice}
        {!settled && fieldError && <>{notice && " "}<span id={title + "-error"}>{fieldError}</span></>}
      </p>
      {canRenew && <p id={title + "-renew"}>{copy.renewHint}</p>}
      {helpOrigin && <p role="note" id={title + "-help"} aria-label={copy.help}>{copy.helpText}</p>}
      <footer>
        <button type="button" disabled={busy} aria-keyshortcuts={helpOrigin || busy ? undefined : "Escape"}
          onClick={close}>{settled || unconfirmed ? copy.close : copy.back}</button>
        {result === "uncertain" && <button type="button" disabled={!client}
          aria-describedby={title + "-status"} onClick={() => void checkReceipt()}>{copy.check}</button>}
        {canRetry && <button ref={applyButton} type="button" aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
          onClick={() => void resolve("apply_draft")}>{copy.retryApply}</button>}
        {!settled && !unconfirmed && <>
          <button type="button" ref={helpButton} disabled={busy} aria-label={copy.help} title={copy.help}
            aria-keyshortcuts={helpOrigin ? "? Escape" : "?"} aria-expanded={!!helpOrigin}
            aria-controls={helpOrigin ? title + "-help" : undefined} aria-describedby={helpOrigin ? title + "-help" : undefined}
            onClick={event => toggleHelp(event.currentTarget)}>?</button>
          {canRenew && <button type="button" aria-describedby={title + "-renew"}
            onClick={() => void resolve("regenerate")}>{copy.renew}</button>}
          <button type="button" disabled={!current || busy} onClick={() => void resolve("discard_draft")}>{copy.discard}</button>
          <button ref={applyButton} type="button" className="primary" aria-describedby={showDiff ? `${title}-status ${title}-after` : title + "-status"}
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
