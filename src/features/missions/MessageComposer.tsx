import { useId, useLayoutEffect, useMemo, useRef } from "react";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { InstructionRecipient, RecipientRunNotice } from "./InstructionRecipient";
import { ConnectionSettingsLink, DisabledConnection } from "./DisabledConnection";
import { useMissionStore } from "./store";
import { usePendingTaskControl } from "./usePendingTaskControl";
import { teamBindingId, type OfficeBinding } from "./officeAssignment";
import { useDraftRecipientChange, instructionRecipient, isEmptyTaskExtension, messageExcessBytes, messageTargetAcceptsInput, readdressDraft,
  restoreMessageDraft, setMessageDraft, submitMessage, taskExtensionPrefix, useMessageDraft, useRecipientRunProblem } from "./messageSubmission";
import "./missionMessages.css";

type Props = {
  mission: Mission;
  task?: Task;
  /** Use the same catalog entry as the task header or team roster. */
  assigned?: OfficeBinding;
  recipient: string;
  deliveryHint?: string;
  placeholder: string;
  /** 완료 후 `이 결과로 후속 작업 만들기`. */
  onStartFollowUp?: () => void;
  /** 실패·취소 후 `같은 목표로 새 작업`. */
  onStartSameGoal?: () => void;
  /** 후속 작업 안내의 결과 화면(가져오기 안내) 링크. */
  onOpenResult?: () => void;
  /** 연결 끊김 — 전송·확인 버튼을 막는다(입력한 내용은 유지). */
  disconnected?: boolean;
  /** 실행을 지정해 연 대화는 업로드와 저장 뒤에도 같은 실행이어야 한다. */
  eligible?: () => boolean;
  pinnedRunId?: string;
  sendBlocked?: boolean;
  showEmptyDraftNotice?: boolean;
};

export function MessageSyncNotice({ missionId, seq, onReturnFocus }: {
  missionId: string; seq: string; onReturnFocus: () => void;
}) {
  const { t } = useI18n();
  const sync = useMissionStore(state => state.sync[missionId]);
  // The first snapshot has no dirty hint, and starting a retry clears its error.
  if (!sync || BigInt(sync.atSeq) >= BigInt(seq)) return null;
  return <div className="mission-sync-delayed" data-testid="message-sync-notice">
    <span role="status">{t(sync.loading ? "missions.sync.loading" : "missions.messageRecovery.syncDelayed")}</span>
    <button type="button" disabled={sync.loading} onClick={event => {
      if (document.activeElement === event.currentTarget) onReturnFocus();
      void useMissionStore.getState().syncMission(missionId);
    }}>
      {t("missions.sync.retry")}
    </button>
  </div>;
}

/** 잠긴 입력의 이유 문구 — 작업 상태별로 다음에 할 일을 알려 준다. */
export function lockedComposerTextKey(mission: Mission): string {
  if (mission.archived_at) return "missions.composer.lockedArchived";
  switch (mission.state) {
    case "completed":
      return "missions.composer.lockedCompleted";
    case "failed":
      return "missions.composer.lockedFailed";
    case "cancelled":
      return "missions.composer.lockedCancelled";
    case "stopping":
      return "missions.composer.lockedStopping";
    default:
      // 작업은 열려 있지만 이 수신자(할 일)가 끝났거나 받을 수 없다.
      return "missions.composer.closed";
  }
}

export function MessageComposer(props: Props): JSX.Element {
  const { mission, task } = props;
  const { language, t } = useI18n();
  const enterSend = usePreferences(s => s.missionEnterSend);
  const draft = useMessageDraft(mission.id, task?.id ?? null);
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const keyboardSend = useRef<{ button: HTMLButtonElement; missionId: string; taskId?: string } | null>(null);
  useLayoutEffect(() => {
    const pending = keyboardSend.current;
    if (!pending) return;
    const sameTarget = pending.missionId === mission.id && pending.taskId === task?.id;
    if (sameTarget && draft.busy) return;
    keyboardSend.current = null;
    if (!sameTarget) return;
    // 전송 결과가 DOM에 반영된 뒤에만 입력창과 확인 버튼 중 초점을 받을 곳을 고른다.
    const { button } = pending;
    if (button.isConnected && (document.activeElement === document.body || document.activeElement === button)) {
      (inputRef.current?.disabled ? button : inputRef.current)?.focus();
    }
  }, [draft, mission.id, task?.id]);
  const unresolved = !!draft.attempt?.params;
  const unsent = draft.attempt?.unsent;
  const allowed = messageTargetAcceptsInput(mission, task ?? null);
  const offline = props.disconnected === true;
  const { pendingAction } = usePendingTaskControl(task?.id ?? null);
  const assigning = task && !task.active_run_id && pendingAction === "model" && (!unresolved || unsent);
  const runProblem = useRecipientRunProblem(allowed && !unresolved ? task : undefined);
  const recipientLabel = runProblem && task ? `#${task.ordinal + 1} · ${task.title}` : props.recipient;
  const sendBlocked = assigning || props.sendBlocked || !!runProblem;
  const assigned = props.assigned;
  const bindingId = task && !task.active_run_id ? teamBindingId(task, mission.role_bindings) : null;
  // An active run keeps its launch snapshot. Only queued input needs a usable next connection.
  const needsModel = !!bindingId && allowed && (!unresolved || unsent) && !sendBlocked;
  const disabledModel = needsModel && assigned?.enabled === false && assigned.id === bindingId ? assigned : null;
  const unconfirmed = !!disabledModel || (needsModel && !unresolved && assigned?.id !== bindingId);
  const recipient = instructionRecipient(task, mission, assigned);
  const needsRecipient = task && !unconfirmed && allowed && !unresolved && !sendBlocked && draft.ready &&
    !!draft.text.trim() && draft.recipient !== undefined && draft.recipient !== recipient;
  const { previousModel, previousRun, routeChanged } = useDraftRecipientChange(mission, task, needsRecipient ? draft.recipient : undefined, assigned);
  const recipientHintId = useId();
  const timingId = useId();
  const timing = !offline && !runProblem && allowed && (assigning ? t("missions.composer.assigning")
    : !unresolved && !unconfirmed && props.deliveryHint);
  const extensionHintId = useId();
  const emptyExtension = !task && allowed && !unresolved && isEmptyTaskExtension(draft.text);
  // 작성 중 수신이 종료돼도 남은 초안은 키보드로 선택해 복사할 수 있게 한다.
  const copyableDraft = !allowed && draft.ready && !unresolved && !!draft.text;
  const sizeErrorId = useId();
  const sendErrorId = useId();
  const sendError = previousModel || (routeChanged && draft.error === t("missions.composer.modelChanged"))
    || (runProblem && !offline && draft.error === t("missions.composer.runInterrupted")) ? null : draft.error;
  const sendDescription = draft.ready && sendError ? sendErrorId : undefined;
  const offlineNoteId = useId();
  const excessBytes = useMemo(() => messageExcessBytes(draft.text), [draft.text]);
  const disabled = offline || unconfirmed || !draft.ready || draft.busy || !!needsRecipient || (sendBlocked && (!unresolved || unsent)) ||
    (!unresolved && (!allowed || !draft.text.trim() || emptyExtension || excessBytes > 0));
  const send = () => submitMessage(mission, task ?? null, undefined, props.eligible, assigned);

  // 작업 전체 입력창이 끝난 작업에서 권하는 다음 행동.
  const ended = !task && ["completed", "failed", "cancelled"].includes(mission.state);
  const next = !ended
    ? null
    : mission.state === "completed"
      ? { label: "missions.lead.followUp", run: props.onStartFollowUp, testId: "composer-follow-up" }
      : { label: "missions.outcome.sameGoal", run: props.onStartSameGoal, testId: "composer-same-goal" };
  const nextReady = next !== null && next.run !== undefined && draft.ready && !unresolved && !draft.busy;
  // 확정된 작업의 후속 작업은 확정 결과 커밋 위에서 시작한다(계약 E). 확정되지 않았으면 현재 HEAD에서
  // 시작하므로 결과를 먼저 내 브랜치로 가져오라는 기존 안내를 유지한다.
  const followUpNote = mission.state === "completed" ? (
    <p className="muted mission-follow-up-note" data-testid="follow-up-note">
      {t(mission.accepted_at !== null ? "missions.composer.followUpAcceptedNote" : "missions.composer.followUpBaseNote")}
      {props.onOpenResult ? (
        <>
          {" "}
          <button type="button" className="link" onClick={props.onOpenResult} data-testid="follow-up-open-result">
            {t("missions.composer.openResult")}
          </button>
        </>
      ) : null}
    </p>
  ) : null;

  if (props.showEmptyDraftNotice && task && !allowed && draft.ready && !draft.busy && !unresolved && !draft.error && !draft.text) {
    return <div className="mission-composer mission-task-composer" data-testid="task-composer"
      role="group" aria-label={props.recipient} tabIndex={-1}>
      <p className="muted" role="status">{t("missions.detail.noInstructions")}</p>
    </div>;
  }

  if (next && nextReady && !draft.error && !draft.text.trim()) {
    return <div className="mission-composer mission-composer-done" data-testid="composer-done">
      <p className="muted" data-testid="composer-locked">{t(lockedComposerTextKey(mission))}</p>
      <button type="button" className="primary" onClick={next.run} data-testid={next.testId}>{t(next.label)}</button>
      {followUpNote}
    </div>;
  }

  return <div className={`mission-composer${task ? " mission-task-composer" : ""}`} data-testid={task ? "task-composer" : undefined}
    role="group" aria-label={recipientLabel} tabIndex={-1}>
    <div className="mission-composer-recipient">
      <span data-testid={task ? "task-recipient" : "lead-recipient"}>{recipientLabel}</span>
      {!task && allowed && draft.ready && !draft.busy && !unresolved && !draft.text
        && (mission.state === "running" || mission.state === "paused") && (
          <button type="button" className="link" data-testid="lead-add-task" onClick={() => {
            setMessageDraft(mission.id, null, taskExtensionPrefix[language] + "\n");
            inputRef.current?.focus();
          }}>{language === "ko" ? "+ 작업 추가" : "+ Add task"}</button>
        )}
    </div>
    {timing && <small id={timingId} className="muted" data-testid="task-delivery-hint">{timing}</small>}
    {runProblem && !offline && <RecipientRunNotice id={recipientHintId} missionId={mission.id}
      problem={runProblem} focusEditor={() => inputRef.current?.focus()} />}
    {disabledModel && task && !offline ? <div id={recipientHintId}>
      <DisabledConnection task={task} binding={disabledModel} busy={draft.busy} />
    </div> : unconfirmed && !offline && !sendError && <p className="muted" role="status" id={recipientHintId}>
      {t("missions.composer.awaitingModel")}
    </p>}
    {needsRecipient && task && <div className="mission-draft-recipient">
      <span id={recipientHintId} role="status">
        {routeChanged && t("missions.composer.modelChanged") + " "}
        {previousModel ? <>
          {t("missions.composer.draftModel")} {previousModel.provider && previousModel.provider + " · "}{previousModel.model} · Effort {previousModel.effort ?? t("missions.settings.effortDefault")}
          {" → "}{t(task.active_run_id ? "missions.composer.currentAgent" : "missions.composer.nextModel")}
        </> : t(routeChanged ? "missions.composer.nextModel" : "missions.composer.reviewRecipient")}
        <InstructionRecipient mission={mission} task={task} assigned={assigned}
          previous={previousRun} previousProvider={previousModel?.provider} showDefaultEffort={!task.active_run_id} />
      </span>
      {routeChanged && assigned && <ConnectionSettingsLink task={task} binding={assigned} busy={offline || draft.busy} />}
      <button type="button" data-testid="draft-recipient" disabled={offline || draft.busy}
        onClick={() => {
          if ((!props.eligible || props.eligible()) && readdressDraft(mission, task, assigned)) inputRef.current?.focus();
        }}>{t(task.active_run_id ? "missions.talk.readdress" : "missions.messageRecovery.selectNext")}</button>
    </div>}
    <div className="mission-composer-row">
      <textarea ref={inputRef} className="mission-composer-input" value={draft.text} placeholder={props.placeholder}
        aria-label={recipientLabel} rows={2} aria-invalid={excessBytes > 0 || undefined}
        aria-describedby={[timing ? timingId : null, excessBytes > 0 ? sizeErrorId : null, emptyExtension ? extensionHintId : null,
          offline ? offlineNoteId : null, needsRecipient || (!offline && (runProblem || (unconfirmed && !sendError))) ? recipientHintId : null, sendDescription].filter(Boolean).join(" ") || undefined}
        // 보내는 동안은 읽기 전용만 — disabled면 브라우저가 초점을 빼서 Enter로 보낸 뒤 이어 쓸 수 없었다.
        disabled={!draft.busy && ((!draft.ready && !!draft.error) || unresolved || (!allowed && !copyableDraft))}
        readOnly={draft.busy || copyableDraft}
        data-testid={task ? "task-composer-input" : "lead-composer"}
        onChange={event => setMessageDraft(mission.id, task?.id ?? null, event.target.value, null,
          runProblem ? "" : recipient, props.pinnedRunId)}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onBlur={() => { composingRef.current = false; }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey) return;
          // WebKit은 조합 종료 뒤에도 후보를 확정한 키를 229로 표시한다.
          if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (enterSend || event.ctrlKey || event.metaKey) {
            event.preventDefault();
            if (!event.repeat && !disabled) void send();
          }
        }} />
      <button type="button" className="primary mission-composer-send" disabled={disabled}
        aria-describedby={sendDescription}
        data-testid={task ? "task-composer-send" : "lead-send"}
        onKeyDown={event => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        onClick={event => {
          const button = event.currentTarget;
          if (event.detail === 0 && document.activeElement === button) {
            keyboardSend.current = { button, missionId: mission.id, taskId: task?.id };
          }
          void send();
        }}>
        {t(draft.busy ? "missions.lead.sending" : unsent ? "missions.composer.retrySend"
          : unresolved ? "missions.messageRecovery.checkReceipt" : "missions.lead.send")}
      </button>
    </div>
    {draft.savedEventSeq && !offline && <MessageSyncNotice missionId={mission.id} seq={draft.savedEventSeq}
      onReturnFocus={() => inputRef.current?.focus({ preventScroll: true })} />}
    {emptyExtension && <p id={extensionHintId} className="muted" role="status">{t("missions.composer.addTaskHint")}</p>}
    {/* 읽기에 실패하면 진행 중 문구를 내린다 — 오류·다시 읽기와 함께 떠 기다려야 하는지 알 수 없었다. */}
    {!draft.ready && !draft.error ? <p className="muted" role="status">{t("missions.composer.restoring")}</p> : null}
    {!draft.ready && draft.error ? <button type="button" onClick={() => void restoreMessageDraft(mission.id, task?.id ?? null)}>{t("missions.composer.restoreRetry")}</button> : null}
    {unresolved && !unsent && !draft.busy ? <p className="muted" role="status" data-testid="message-receipt-note">{t("missions.composer.receiptPending")}</p> : null}
    {offline ? <p id={offlineNoteId} className="muted" role="status" data-testid="composer-offline">{t("missions.composer.lockedOffline")}</p> : null}
    {!allowed && !unresolved ? <p className="muted" data-testid="composer-locked">{t(lockedComposerTextKey(mission))}</p> : null}
    {excessBytes > 0 ? <p id={sizeErrorId} className="mission-area-error" role="alert">
      {t("missions.messageRecovery.tooLarge", { excess: excessBytes.toLocaleString(language) })}
    </p> : null}
    {sendError ? <p id={sendErrorId} className="mission-area-error" role="alert">{t(!draft.ready ? "missions.composer.restoreError"
      : unsent ? "missions.composer.notSent" : unresolved ? "missions.composer.receiptError" : "missions.lead.sendError", { message: sendError })}</p> : null}
    {next && nextReady ? <>
      <button type="button" onClick={next.run} data-testid={next.testId}>{t(next.label)}</button>
      {followUpNote}
    </> : null}
  </div>;
}
