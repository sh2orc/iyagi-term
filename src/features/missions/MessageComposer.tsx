import { useId, useLayoutEffect, useMemo, useRef } from "react";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { isEmptyTaskExtension, messageExcessBytes, messageTargetAcceptsInput, restoreMessageDraft, setMessageDraft, submitMessage, taskExtensionPrefix, useMessageDraft } from "./messageSubmission";
import "./missionMessages.css";

type Props = {
  mission: Mission;
  task?: Task;
  recipient: string;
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
  sendBlocked?: boolean;
};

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
  const extensionHintId = useId();
  const emptyExtension = !task && allowed && !unresolved && isEmptyTaskExtension(draft.text);
  // 작성 중 수신이 종료돼도 남은 초안은 키보드로 선택해 복사할 수 있게 한다.
  const copyableDraft = !allowed && draft.ready && !unresolved && !!draft.text;
  const offline = props.disconnected === true;
  const sizeErrorId = useId();
  const sendErrorId = useId();
  const sendDescription = draft.ready && draft.error ? sendErrorId : undefined;
  const offlineNoteId = useId();
  const excessBytes = useMemo(() => messageExcessBytes(draft.text), [draft.text]);
  const disabled = offline || !draft.ready || draft.busy || (props.sendBlocked && (!unresolved || unsent)) ||
    (!unresolved && (!allowed || !draft.text.trim() || emptyExtension || excessBytes > 0));
  const send = () => submitMessage(mission, task ?? null, undefined, props.eligible);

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

  if (next && nextReady && !draft.error && !draft.text.trim()) {
    return <div className="mission-composer mission-composer-done" data-testid="composer-done">
      <p className="muted" data-testid="composer-locked">{t(lockedComposerTextKey(mission))}</p>
      <button type="button" className="primary" onClick={next.run} data-testid={next.testId}>{t(next.label)}</button>
      {followUpNote}
    </div>;
  }

  return <div className={`mission-composer${task ? " mission-task-composer" : ""}`} data-testid={task ? "task-composer" : undefined}
    role="group" aria-label={props.recipient} tabIndex={-1}>
    <div className="mission-composer-recipient">
      <span data-testid={task ? "task-recipient" : "lead-recipient"}>{props.recipient}</span>
      {!task && allowed && draft.ready && !draft.busy && !unresolved && !draft.text
        && (mission.state === "running" || mission.state === "paused") && (
          <button type="button" className="link" data-testid="lead-add-task" onClick={() => {
            setMessageDraft(mission.id, null, taskExtensionPrefix[language] + "\n");
            inputRef.current?.focus();
          }}>{language === "ko" ? "+ 작업 추가" : "+ Add task"}</button>
        )}
    </div>
    <div className="mission-composer-row">
      <textarea ref={inputRef} className="mission-composer-input" value={draft.text} placeholder={props.placeholder}
        aria-label={props.recipient} rows={2} aria-invalid={excessBytes > 0 || undefined}
        aria-describedby={[excessBytes > 0 ? sizeErrorId : null, emptyExtension ? extensionHintId : null,
          offline ? offlineNoteId : null, sendDescription].filter(Boolean).join(" ") || undefined}
        // 보내는 동안은 읽기 전용만 — disabled면 브라우저가 초점을 빼서 Enter로 보낸 뒤 이어 쓸 수 없었다.
        disabled={!draft.busy && ((!draft.ready && !!draft.error) || unresolved || (!allowed && !copyableDraft))}
        readOnly={draft.busy || copyableDraft}
        data-testid={task ? "task-composer-input" : "lead-composer"}
        onChange={event => setMessageDraft(mission.id, task?.id ?? null, event.target.value)}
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
    {draft.error ? <p id={sendErrorId} className="mission-area-error" role="alert">{t(!draft.ready ? "missions.composer.restoreError"
      : unsent ? "missions.composer.notSent" : unresolved ? "missions.composer.receiptError" : "missions.lead.sendError", { message: draft.error })}</p> : null}
    {next && nextReady ? <>
      <button type="button" onClick={next.run} data-testid={next.testId}>{t(next.label)}</button>
      {followUpNote}
    </> : null}
  </div>;
}
