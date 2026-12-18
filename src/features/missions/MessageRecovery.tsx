import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { useMissionStore } from "./store";
import { useMissionConnectionStore } from "./missionConnection";
import { selectDecisionByAnswerMessage } from "./selectors";
import { messageExcessBytes, messageTargetAcceptsInput, restoreMessageDraft, setMessageDraft, submitMessage, useMessageDraft } from "./messageSubmission";

type Props = { mission: Mission; message: Message; text: string | null; bodyError: boolean; original?: Message; replacement?: Message };

function jump(id: string): void {
  const element = document.getElementById(`mission-message-${id}`);
  element?.scrollIntoView?.({ block: "center" });
  element?.focus({ preventScroll: true });
}

export function MessageRecovery(props: Props): JSX.Element | null {
  const { mission, message } = props;
  const { language, t } = useI18n();
  const decisionAnswer = useMissionStore(s => message.role === "user" &&
    selectDecisionByAnswerMessage(s, mission.id, message.id) !== null);
  const target = useMissionStore(s => message.target_task_id ? s.tasks[message.target_task_id] : undefined);
  const { original, replacement } = props;
  const eligible = message.mission_id === mission.id && message.role === "user"
    && ["unknown", "rejected"].includes(message.delivery) && !decisionAnswer && !replacement
    // submitMessage와 같은 판정 — 다르면 보내기가 아무 표시 없이 멈춘다(자동 통합 단계).
    && (!message.target_task_id || !!target) && messageTargetAcceptsInput(mission, target ?? null);
  const [open, setOpen] = useState(false);
  // 여는 단추·닫기는 누르면 사라진다 — 열면 본문 칸(autoFocus)으로, 닫으면 여는 단추로 초점을 옮긴다.
  const openButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (open || !returnFocus.current) return;
    returnFocus.current = false;
    openButton.current?.focus();
  }, [open]);
  const state = useMessageDraft(mission.id, message.target_task_id, message.id,
    message.role === "user" && ["unknown", "rejected"].includes(message.delivery));
  const { text: draft, busy, saved, error } = state;
  const current = useRef({ missionId: mission.id, sourceId: message.id, eligible });
  current.current = { missionId: mission.id, sourceId: message.id, eligible };
  const setDraft = (text: string) => setMessageDraft(mission.id, message.target_task_id, text, message.id);
  const sizeErrorId = useId();
  const excessBytes = useMemo(() => messageExcessBytes(draft), [draft]);
  const unresolved = !!state.attempt?.params;
  const connection = useMissionConnectionStore(s => open || unresolved ? s.status : "unknown");
  const offline = connection === "disconnected";
  const action = t(state.attempt?.unsent ? "missions.composer.retrySend"
    : unresolved ? "missions.messageRecovery.checkReceipt" : "missions.messageRecovery.send");
  const [retryBlocked, setRetryBlocked] = useState(false);
  useEffect(() => {
    if (!unresolved || busy) setRetryBlocked(false);
    else if (offline) setRetryBlocked(true);
  }, [unresolved, busy, offline]);
  const body = useRef<HTMLTextAreaElement>(null);
  const savedNotice = useRef<HTMLParagraphElement>(null);
  const submitter = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (busy || !submitter.current) return;
    const button = submitter.current;
    submitter.current = null;
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    if (saved) savedNotice.current?.focus();
    else if (error) (unresolved ? button : body.current)?.focus();
  }, [busy, error, unresolved, saved]);
  const send = () => submitMessage(mission, target ?? null, message, () =>
    current.current.eligible && current.current.missionId === mission.id && current.current.sourceId === message.id);

  return <div className="mission-message-recovery" data-testid="message-recovery">
    {original ? <button type="button" onClick={() => jump(original.id)} data-testid="message-original-link">{t("missions.messageRecovery.original")}</button> : null}
    {replacement ? <button type="button" onClick={() => jump(replacement.id)} data-testid="message-replacement-link">{t("missions.messageRecovery.replacement")}</button> : null}
    {eligible && !saved && !open && !unresolved ? <button ref={openButton} type="button" disabled={!state.ready || busy || props.bodyError || props.text === null}
      onClick={() => { setDraft(draft || props.text || ""); setOpen(true); }} data-testid="message-replace-open">
      {t("missions.messageRecovery.open")}
    </button> : null}
    {(open && eligible && !saved) || unresolved ? <div className="mission-message-recovery-form">
      <p className="muted">{t(message.delivery === "unknown" ? "missions.messageRecovery.unknown" : "missions.messageRecovery.rejected")}</p>
      <label htmlFor={`replacement-${message.id}`}>{t("missions.messageRecovery.body")}{target ? ` · ${target.title}` : ` · ${t("missions.lead.composerLabel")}`}</label>
      <textarea ref={body} id={`replacement-${message.id}`} rows={3} value={draft} autoFocus disabled={!state.ready || busy || unresolved}
        aria-invalid={excessBytes > 0 || undefined} aria-describedby={excessBytes > 0 ? sizeErrorId : undefined}
        onChange={event => setDraft(event.target.value)} data-testid="message-replacement-body" />
      {excessBytes > 0 ? <p id={sizeErrorId} role="alert">
        {t("missions.messageRecovery.tooLarge", { excess: excessBytes.toLocaleString(language) })}
      </p> : null}
      <button type="button" disabled={offline || !state.ready || busy || (!unresolved && (!draft.trim() || excessBytes > 0))}
        onClick={event => {
          submitter.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
          // 복원한 요청이 거절돼도 같은 입력란에서 편집을 계속한다.
          if (unresolved && eligible) setOpen(true);
          void send();
        }} data-testid="message-replacement-send">
        {action}
      </button>
      {!unresolved ? <button type="button" disabled={busy} onClick={() => { returnFocus.current = true; setOpen(false); }}>{t("missions.messageRecovery.close")}</button> : null}
    </div> : null}
    {open || unresolved || saved ? <div role="status" aria-atomic="true">
      {saved ? <p ref={savedNotice} tabIndex={-1} data-testid="message-replacement-saved">{t("missions.messageRecovery.saved")}</p>
        : busy ? t("missions.messageRecovery.processing")
        : offline ? t("missions.composer.lockedOffline")
        : retryBlocked && unresolved && state.ready && connection === "connected"
          ? t("missions.messageRecovery.reconnected", { action }) : null}
    </div> : null}
    {!state.ready && error ? <button type="button" onClick={() => void restoreMessageDraft(mission.id, message.target_task_id, message.id)}>{t("missions.composer.restoreRetry")}</button> : null}
    {error ? <p className="mission-area-error" role="alert">{t(!state.ready ? "missions.composer.restoreError"
      : state.attempt?.unsent ? "missions.composer.notSent" : unresolved ? "missions.composer.receiptError" : "missions.lead.sendError", { message: error })}</p> : null}
  </div>;
}
