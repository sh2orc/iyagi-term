import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { useMissionStore } from "./store";
import { useMissionConnectionStore } from "./missionConnection";
import { usePendingTaskControl } from "./usePendingTaskControl";
import { selectDecisionByAnswerMessage } from "./selectors";
import { canReplaceInstruction, useDraftRecipientChange, instructionRecipient, messageExcessBytes, previousInstructionRun, readdressDraft,
  restoreMessageDraft, setMessageDraft, submitMessage, useMessageDraft, useRecipientRunProblem, useUnsentReplacementText } from "./messageSubmission";
import { runModelText, llmName } from "./labels";
import { InstructionRecipient, RecipientRunNotice } from "./InstructionRecipient";
import { ConnectionSettingsLink, DisabledConnection } from "./DisabledConnection";
import { MessageSyncNotice } from "./MessageComposer";
import { teamBindingId } from "./officeAssignment";
import { useBindingCatalog } from "./usePendingBinding";
import "./missionMessages.css";

type Props = { mission: Mission; message: Message; text: string | null; bodyError: boolean;
  original?: Message; replacement?: Message; recipientLabel?: string;
  sendGuard?: () => boolean; sendBlocked?: boolean; comparing?: boolean };

function jump(id: string): void {
  const element = document.getElementById(`mission-message-${id}`);
  element?.scrollIntoView?.({ block: "center" });
  element?.focus({ preventScroll: true });
}

// Another window's replacement can settle while this editor has a different draft.
export function UnsentReplacementDraft({ message, replacement }: { message: Message; replacement?: Message }) {
  const { t } = useI18n();
  const text = useUnsentReplacementText(message, replacement);
  if (!text.trim()) return null;
  return <label className="mission-message-recovery-form">
    {t("missions.messageRecovery.unsentDraft")}
    <textarea readOnly rows={3} value={text} data-testid="unsent-replacement-draft" />
  </label>;
}

export function MessageRecovery(props: Props): JSX.Element | null {
  const { mission, message } = props;
  const { language, t } = useI18n();
  const decisionAnswer = useMissionStore(s => message.role === "user" &&
    selectDecisionByAnswerMessage(s, mission.id, message.id) !== null);
  const target = useMissionStore(s => message.target_task_id ? s.tasks[message.target_task_id] : undefined);
  const { original, replacement } = props;
  const eligible = canReplaceInstruction(mission, message, target ?? null, { decisionAnswer, replaced: !!replacement });
  const [open, setOpen] = useState(false);
  const [reviewedRecipient, setReviewedRecipient] = useState<string>();
  const previous = previousInstructionRun(message, target);
  const prior = useMissionStore(s => {
    const run = open && previous && message.run_id ? s.runs[message.run_id] : null;
    return run && run.mission_id === mission.id && run.task_id === message.target_task_id ? run : null;
  });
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
  const { text: draft, busy, error } = state;
  const saved = state.savedBodyHash !== undefined;
  // An empty edit means the user cleared the text during this session.
  const needsOriginal = !draft && !state.edit;
  const current = useRef({ missionId: mission.id, sourceId: message.id, eligible });
  current.current = { missionId: mission.id, sourceId: message.id, eligible: eligible && !props.sendBlocked };
  const sizeErrorId = useId();
  const excessBytes = useMemo(() => messageExcessBytes(draft), [draft]);
  const unresolved = !!state.attempt?.params;
  const runProblem = useRecipientRunProblem(eligible && !unresolved ? target : undefined);
  const runHintId = useId();
  const { pendingAction } = usePendingTaskControl(open || unresolved ? target?.id ?? null : null);
  const assigning = !target?.active_run_id && pendingAction === "model";
  const holdSend = (assigning || props.comparing) && (!unresolved || state.attempt?.unsent);
  const connection = useMissionConnectionStore(s => open || unresolved || saved ? s.status : "unknown");
  const offline = connection === "disconnected";
  const nextBindingId = target && !target.active_run_id ? teamBindingId(target, mission.role_bindings) : null;
  const bindingId = open && eligible && !saved && (!unresolved || state.attempt?.unsent) && !offline && !props.sendBlocked
    ? nextBindingId : null;
  const catalog = useBindingCatalog(bindingId ? [bindingId] : [], 0, target ? [target] : undefined);
  const assigned = bindingId ? catalog.models?.get(bindingId) : undefined;
  const unconfirmed = assigned?.enabled === false || (!unresolved && !!bindingId && !assigned);
  const unavailable = unconfirmed && (catalog.failed || !!catalog.models);
  const recipient = instructionRecipient(target, mission, assigned);
  // Resolve the first catalog read for the original target only. Subsequent edits require review.
  useEffect(() => {
    if (unavailable) setReviewedRecipient(undefined);
    else if (assigned && target && reviewedRecipient === instructionRecipient(target, mission)) {
      // Keep the first resolved model with an untouched copy of the original, too.
      if (state.recipient === undefined) readdressDraft(mission, target, assigned, message.id);
      setReviewedRecipient(recipient);
    }
  }, [assigned, reviewedRecipient, recipient, target, mission, unavailable, state.recipient, message.id]);
  const needsRecipient = !unresolved && !!target && (recipient !== reviewedRecipient ||
    (state.recipient !== undefined && state.recipient !== recipient));
  const { previousModel, previousRun, routeChanged } = useDraftRecipientChange(mission, target,
    open && needsRecipient ? state.recipient ?? reviewedRecipient : undefined, assigned);
  // A draft may have been readdressed since the original instruction failed.
  // Only label a saved draft with a run that matches its own attempt.
  const draftRun = useMissionStore(s => {
    if (!previousRun || previousRun.id === prior?.id || !target) return;
    const run = s.runs[previousRun.id];
    if (run?.id === previousRun.id && run.mission_id === mission.id &&
        run.task_id === target.id && run.attempt === previousRun.attempt) return run;
  });
  const routeNotice = !unconfirmed && routeChanged && target && assigned;
  const routeError = routeNotice && error === t("missions.composer.modelChanged");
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
    current.current.eligible && current.current.missionId === mission.id && current.current.sourceId === message.id &&
    (!props.sendGuard || props.sendGuard()), assigned);

  return <div className="mission-message-recovery" data-testid="message-recovery">
    {original ? <button type="button" onClick={() => jump(original.id)} data-testid="message-original-link">{t("missions.messageRecovery.original")}</button> : null}
    {replacement ? <button type="button" onClick={() => jump(replacement.id)} data-testid="message-replacement-link">{t("missions.messageRecovery.replacement")}</button> : null}
    {eligible && !saved && !open && !unresolved ? <button ref={openButton} type="button"
      disabled={!state.ready || busy || (needsOriginal && (props.bodyError || props.text === null))}
      onClick={() => {
        if (needsOriginal) setMessageDraft(mission.id, message.target_task_id, props.text || "", message.id,
          previous || runProblem ? "" : nextBindingId ? undefined : recipient);
        setReviewedRecipient(state.recipient ?? (previous || runProblem ? undefined : recipient));
        setOpen(true);
      }} data-testid="message-replace-open">
      {t(state.ready && draft.trim() ? "missions.talk.resumeDraft" : "missions.messageRecovery.open")}
    </button> : null}
    {(open && eligible && !saved) || unresolved ? <div className="mission-message-recovery-form">
      <p className="muted">{t(message.delivery === "unknown" ? "missions.messageRecovery.unknown" : "missions.messageRecovery.rejected")}</p>
      {!unresolved && prior && <p className="muted">{t("missions.talk.previousRun")} · {t("missions.team.attempt", { n: prior.attempt })}
        {prior.binding_snapshot && " · " + llmName(prior.binding_snapshot)}
        {prior.observed_model ? " · " + t("missions.office.observedModel") + " " + prior.observed_model
          : prior.requested_model && " · " + t("missions.office.requestedModel") + " " + prior.requested_model}
        {prior.binding_snapshot?.effort && " · Effort " + prior.binding_snapshot.effort}
      </p>}
      <label htmlFor={`replacement-${message.id}`}>{t("missions.messageRecovery.body")} · {props.recipientLabel ?? target?.title ?? t("missions.lead.composerLabel")}
        {!unresolved && !runProblem && target && assigned?.enabled !== false &&
          <InstructionRecipient mission={mission} task={target} assigned={assigned}
            previousProvider={previousModel?.provider ?? draftRun?.binding_snapshot?.provider_id} showDefaultEffort={!!assigned} />}
      </label>
      <textarea ref={body} id={`replacement-${message.id}`} rows={3} value={draft} autoFocus disabled={!state.ready || busy || unresolved}
        aria-invalid={excessBytes > 0 || undefined}
        aria-describedby={[excessBytes > 0 && sizeErrorId, runProblem && !offline && runHintId].filter(Boolean).join(" ") || undefined}
        onChange={event => setMessageDraft(mission.id, message.target_task_id, event.target.value, message.id,
          runProblem || unconfirmed || needsRecipient || offline ? "" : recipient)} data-testid="message-replacement-body" />
      {excessBytes > 0 ? <p id={sizeErrorId} role="alert">
        {t("missions.messageRecovery.tooLarge", { excess: excessBytes.toLocaleString(language) })}
      </p> : null}
      {runProblem && !offline && <RecipientRunNotice id={runHintId} missionId={mission.id}
        problem={runProblem} focusEditor={() => body.current?.focus()} />}
      {target && assigned?.enabled === false ? <DisabledConnection task={target} binding={assigned} busy={busy} />
        : unconfirmed && <div role="status">
          {t(catalog.failed ? "missions.office.catalogError" : unavailable ? "missions.composer.modelMissing" : "missions.messageRecovery.checkingModel")}
          {unavailable && <button type="button" onClick={() => { body.current?.focus(); catalog.retry(); }}>
            {t("missions.detail.refreshBindings")}
          </button>}
        </div>}
      {!unconfirmed && needsRecipient && <>
        {routeNotice && target && <p role={routeError ? "alert" : "status"}>
          {t("missions.composer.modelChanged")}{" "}
          <ConnectionSettingsLink task={target} binding={routeNotice} busy={offline || busy} />
        </p>}
        {!runProblem && (previousModel || !routeNotice) && <p role="status">{previousModel
          ? [t("missions.composer.draftModel"), previousModel.provider, previousModel.model,
            "Effort " + (previousModel.effort ?? t("missions.settings.effortDefault"))].filter(Boolean).join(" · ")
          : draftRun ? [t("missions.composer.draftModel"), t("missions.team.attempt", { n: draftRun.attempt }),
              runModelText(draftRun), draftRun.binding_snapshot?.provider_id].filter(Boolean).join(" · ")
          : t(target?.active_run_id ? "missions.messageRecovery.newAgent" : "missions.messageRecovery.nextRun")}</p>}
        <button type="button" disabled={!!runProblem || busy || offline || props.sendBlocked || holdSend} data-testid="message-replacement-recipient"
          onClick={() => {
            if (!target || !readdressDraft(mission, target, assigned, message.id)) return;
            setReviewedRecipient(recipient);
            body.current?.focus();
          }}>
          {t(target?.active_run_id ? "missions.talk.readdress" : "missions.messageRecovery.selectNext")}
        </button>
      </>}
      {holdSend && !offline && <small role="status">{t(assigning ? "missions.composer.assigning" : "missions.talk.comparing")}</small>}
      <button type="button" disabled={!!runProblem || holdSend || unconfirmed || needsRecipient || offline || !state.ready || busy || (props.sendBlocked && (!unresolved || state.attempt?.unsent)) ||
          (!unresolved && (!draft.trim() || excessBytes > 0))}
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
    {state.savedEventSeq && !replacement && !offline && <MessageSyncNotice missionId={mission.id} seq={state.savedEventSeq}
      onReturnFocus={() => savedNotice.current?.focus({ preventScroll: true })} />}
    {(saved || replacement) && draft && !unresolved && <UnsentReplacementDraft message={message} replacement={replacement} />}
    {!state.ready && error ? <button type="button" onClick={() => void restoreMessageDraft(mission.id, message.target_task_id, message.id)}>{t("missions.composer.restoreRetry")}</button> : null}
    {error && !routeError && !(runProblem && !offline && error === t("missions.composer.runInterrupted")) ? <p className="mission-area-error" role="alert">{t(!state.ready ? "missions.composer.restoreError"
      : state.attempt?.unsent ? "missions.composer.notSent" : unresolved ? "missions.composer.receiptError" : "missions.lead.sendError", { message: error })}</p> : null}
  </div>;
}
