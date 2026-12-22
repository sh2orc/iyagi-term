import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { deliveryReviewLabel } from "./fleetInbox";
import { selectMissionMessages } from "./selectors";
import { useMissionStore } from "./store";
import { InstructionReceipt, TeamDeliveryReview, useTeamDelivery } from "./TeamDelivery";
import { useMissionUiStore } from "./uiStore";
import { openTeamIssue, useTeamDeliveryIssues, type DeliveryTarget, type OpenTaskInstructions } from "./TaskDeliveryLink";

// Only the team-wide entry point crosses task boundaries. Route every selection
// through the workspace so the task header, recipient and return link move together.
function AllTaskReview({ mission, task, id, replacements, open, offline }: {
  mission: Mission; task: Task; id: string; replacements: ReadonlyMap<string, Message>;
  open: OpenTaskInstructions; offline: boolean;
}) {
  const { entries, messages, draftIds } = useTeamDeliveryIssues(mission.id);
  const names = new Map([[task.id, `#${task.ordinal + 1} · ${task.title}`]]);
  for (const { task: recipient } of entries) {
    names.set(recipient.id, `#${recipient.ordinal + 1} · ${recipient.title}`);
  }
  return <TeamDeliveryReview mission={mission} names={names} teamQueue={{ draftIds }} id={id}
    issues={messages} replacements={replacements} sendBlocked={offline}
    select={messageId => {
      const next = entries.find(entry => entry.message.id === messageId);
      if (next && !offline) openTeamIssue(open, next);
    }} />;
}

type ReviewSelection = { id: string; allTasks?: boolean };

// Keep the latest receipt scoped to this run. A failed instruction from an earlier
// attempt can still be reviewed, but requires choosing the new recipient to resend.
export function TaskInstructionStatus({ mission, task, name, offline, revealComposer, deliveryTarget, onOpenInstructions, children }: {
  mission: Mission; task: Task; name: string; offline: boolean; revealComposer?: boolean; children: ReactNode;
  deliveryTarget?: DeliveryTarget;
  onOpenInstructions?: OpenTaskInstructions;
}) {
  const { t } = useI18n();
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const messages = useMissionStore(s => selectMissionMessages(s, mission.id));
  const notes = useMemo(() => messages.filter(m => m.target_task_id === task.id && m.role === "user"), [messages, task.id]);
  const runId = task.active_run_id;
  const { latest, queued, issues, replacements } = useTeamDelivery(mission, notes, runId);
  const last = latest.get(task.id);
  const issue = issues.filter(item => !item.run_id || item.run_id === runId).at(-1) ?? issues.at(-1);
  // Resolve the clicked message once. A replacement, reassignment or new
  // issue must never silently open another instruction's recovery form.
  const target = revealComposer && !offline && deliveryTarget?.runId === runId ? deliveryTarget : undefined;
  const requestedReview = target?.review && issues.some(message => message.id === target.messageId &&
    (!message.run_id || message.run_id === runId)) ? target.messageId : null;
  const [selectedReview, setReview] = useState<ReviewSelection | null>(null);
  const selectLocal = (id: string) => setReview({ id });
  const jump = useMemo(() => requestedReview ? { id: requestedReview, allTasks: target?.fromIssues } : null,
    [requestedReview, target?.fromIssues]);
  // AI Office may keep the composer expanded while a draft exists. Only
  // an explicit delivery jump takes precedence over a manual selection.
  const review = deliveryTarget && revealComposer ? jump : selectedReview;
  const reviewId = review?.id;
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const returning = useRef(false);
  const close = () => {
    returning.current = true;
    setReview(null);
  };
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!revealComposer) return;
    origin.current = null;
    setReview(jump);
  }, [revealComposer, jump]);
  useLayoutEffect(() => {
    if (reviewId) {
      if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    } else if (returning.current) {
      returning.current = false;
      const button = origin.current;
      origin.current = null;
      if (button?.isConnected && !button.disabled) button.focus();
      else if (toggle.current && !toggle.current.disabled) toggle.current.focus();
      else group.current?.querySelector<HTMLElement>(".mission-composer")?.focus();
    }
  }, [reviewId]);
  return <div className="task-instructions" ref={group}>
    <div className="task-instruction-status">
      {last && <InstructionReceipt key={runId ?? "pending"} last={last} queued={queued.get(task.id) ?? 0} runId={runId}
        revealId={target && !target.review ? target.messageId : undefined}
        recipient={name} disabled={offline || !!reviewId} showOutput={showOutput} issues={issues} replacements={replacements}
        review={(id, button) => { origin.current = button; selectLocal(id); }} />}
      {(issue || reviewId) && <button type="button" ref={toggle} className="task-review-toggle"
        aria-expanded={!!reviewId} aria-controls={reviewId ? panelId : undefined}
        disabled={offline && !reviewId} onClick={() => {
          if (reviewId) close();
          else if (issue) { origin.current = null; selectLocal(issue.id); }
        }}>
        {reviewId ? t("missions.talk.closeReview") : deliveryReviewLabel(t, showOutput, issues.length)}
      </button>}
    </div>
    {reviewId ? <div id={panelId} ref={panel} tabIndex={-1} className="task-instruction-review"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) close();
      }}>
      {review?.allTasks && onOpenInstructions
        ? <AllTaskReview mission={mission} task={task} id={reviewId} replacements={replacements}
            open={onOpenInstructions} offline={offline} />
        : <TeamDeliveryReview mission={mission} names={new Map([[task.id, name]])} issues={issues}
            replacements={replacements} id={reviewId} select={selectLocal} sendBlocked={offline} />}
    </div> : children}
  </div>;
}
