import { useLayoutEffect, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { fleetOfficeReturn } from "../../features/missions/entryPoints";
import { FleetAgentChat, type VisibleNoteSender } from "../../features/missions/FleetAgentChat";
import { deliveryReviewLabel, fleetChatPosition, instructionReceipt, type FleetChatPosition, type FleetInbox, type NoteStamp } from "../../features/missions/fleetInbox";
import { deliveryLabelKey, runModelText, type LabelTranslate } from "../../features/missions/labels";
import { useHasTaskDraft } from "../../features/missions/messageSubmission";
import { useMissionUiStore, type OfficeSeat } from "../../features/missions/uiStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { Seat } from "./Desk";

export type OfficeSelection =
  | ({ kind: "seat" } & OfficeSeat)
  | { kind: "source"; runId: string }
  | ({ kind: "chat"; restored?: boolean; focusNotes?: number } & FleetChatPosition)
  | null;

// 오피스에서는 한 좌석만 선택한다. 관제로 돌아갈 때 쓸 별도의 로그 선택은 그대로 둔다.
export function initialOfficeSelection(missionId?: string): OfficeSelection {
  const store = useWorkbenchStore.getState();
  const modal = store.modal;
  if (missionId && modal?.kind === "ai-office" && modal.missionId === missionId && modal.seat) {
    return { kind: "seat", ...modal.seat };
  }
  const fromBoard = modal?.kind === "ai-office" && modal.fromBoard && modal.missionId === missionId;
  if (missionId && fromBoard) {
    const saved = useMissionUiStore.getState().getUi(missionId).officeReturn;
    if (saved?.chat) return { kind: "chat", ...saved.chat, restored: true };
    if (saved) {
      if (!saved.taskId) return null;
      return { kind: "seat", taskId: saved.taskId, recordId: saved.recordId,
        trackedRunId: saved.trackedRunId, detailTab: saved.detailTab };
    }
  }
  const origin = fleetOfficeReturn(store);
  const position = origin?.dashboardPosition?.inspector;
  if (!missionId || origin?.inspectedId !== missionId || position?.missionId !== missionId) return null;
  if (!fromBoard && position.chat) return { kind: "chat", ...position.chat, restored: true };
  return position.source ? { kind: "source", runId: position.source } : null;
}

// 전송 실패는 작업 중단과 다르므로 좌석의 실행 상태와 별도로 표시한다.
export function seatInstruction(t: LabelTranslate, inbox?: FleetInbox): Seat["instruction"] {
  if (!inbox?.last) return;
  const receipt = instructionReceipt(t, inbox.last, inbox.queued);
  if (inbox.issues.length) {
    const label = t("missions.office.checkDelivery", { count: inbox.issues.length });
    const reasons = new Set(inbox.issues.map(issue => issue.delivery));
    reasons.delete(inbox.last.delivery);
    const detail = [label, ...Array.from(reasons, reason => t(deliveryLabelKey(reason))), receipt].join(" · ");
    return { kind: "review", label, detail };
  }
  if (inbox.queued) return {
    kind: "queued", label: t("missions.talk.queuedInstructions", { count: inbox.queued }), detail: receipt,
  };
  return { kind: "delivered", label: t("missions.office.delivered"), detail: receipt };
}

export function OfficeConversation({ mission, task, run, chat, select, label, inbox, onDecision, onNoteSender, lastSeen }: {
  mission: Mission; task: Task; run: Run; label?: string;
  chat?: Extract<OfficeSelection, { kind: "chat" }>;
  select: (next: OfficeSelection) => void;
  onDecision: (id: string) => void;
  onNoteSender: (sender: VisibleNoteSender | null) => void;
  inbox?: FleetInbox;
  lastSeen?: NoteStamp;
}) {
  const { t } = useI18n();
  const draft = useHasTaskDraft(mission.id, task.id);
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const [reviewId, setReviewId] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const focusedReview = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef(false);
  const issue = inbox?.issues[0];
  useLayoutEffect(() => {
    const previous = focusedReview.current;
    if (previous && !previous.isConnected) {
      focusedReview.current = null;
      if (!chat && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
    }
  }, [chat, issue?.id, showOutput]);
  useLayoutEffect(() => {
    if (chat) return;
    setReviewId(undefined);
    if (returnFocus.current) {
      returnFocus.current = false;
      button.current?.focus();
    }
  }, [chat]);
  if (!chat) {
    const open = () => select({ kind: "chat", taskId: task.id, runId: run.id });
    return <>
      <div className="office-instruction-actions">
        <button ref={button} type="button" className="mission-instruct-toggle" data-testid="instruct-toggle" onClick={open}>
          {t("missions.talk.direct")}{draft && " · " + t("missions.talk.draft")}
          {!!inbox?.peers.length && " · " + t("missions.talk.noteCount", { count: inbox.peers.length })}
        </button>
        {inbox && issue && <button key={issue.id} type="button" className="office-review"
          onFocus={event => { focusedReview.current = event.currentTarget; }}
          onBlur={event => { if (event.relatedTarget) focusedReview.current = null; }}
          onClick={() => {
            setReviewId(issue.id);
            open();
          }}>{deliveryReviewLabel(t, showOutput, inbox.issues.length)}</button>}
      </div>
      {inbox?.last && <small className="muted" data-delivery={inbox.last.delivery}>
        {instructionReceipt(t, inbox.last, inbox.queued)}
      </small>}
    </>;
  }
  const cli = runModelText(run);
  return <FleetAgentChat mission={mission} showOutput={showOutput} onDecision={onDecision} focusNotes={chat.focusNotes}
    onNoteSender={onNoteSender} lastSeen={lastSeen}
    target={{ task, runId: chat.runId, cli, label, restored: chat.restored, reviewId,
      noteCursor: chat.noteCursor, returnNote: chat.returnNote, returnChat: chat.returnChat }}
    close={() => {
      returnFocus.current = true;
      select({ kind: "seat", taskId: task.id });
    }}
    onCursor={noteCursor => select({ ...chat, noteCursor })}
    onReply={sender => select({ kind: "chat", ...fleetChatPosition(sender.task.id, sender) })} />;
}
