import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { deliveryReviewLabel } from "./fleetInbox";
import { selectMissionMessages } from "./selectors";
import { useMissionStore } from "./store";
import { InstructionReceipt, TeamDeliveryReview, useTeamDelivery } from "./TeamDelivery";
import { useMissionUiStore } from "./uiStore";

// Keep the latest receipt scoped to this run. A failed instruction from an earlier
// attempt can still be reviewed, but requires choosing the new recipient to resend.
export function TaskInstructionStatus({ mission, task, name, offline, revealComposer, children }: {
  mission: Mission; task: Task; name: string; offline: boolean; revealComposer?: boolean; children: ReactNode;
}) {
  const { t } = useI18n();
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const messages = useMissionStore(s => selectMissionMessages(s, mission.id));
  const notes = useMemo(() => messages.filter(m => m.target_task_id === task.id && m.role === "user"), [messages, task.id]);
  const runId = task.active_run_id;
  const { latest, queued, issues, replacements } = useTeamDelivery(mission, notes, runId);
  const last = latest.get(task.id);
  const issue = issues.filter(item => !item.run_id || item.run_id === runId).at(-1) ?? issues.at(-1);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const returning = useRef(false);
  const close = () => {
    returning.current = true;
    setReviewId(null);
  };
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (revealComposer) setReviewId(null);
  }, [revealComposer]);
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
        recipient={name} disabled={offline || !!reviewId} showOutput={showOutput} issues={issues} replacements={replacements}
        review={(id, button) => { origin.current = button; setReviewId(id); }} />}
      {(issue || reviewId) && <button type="button" ref={toggle} className="task-review-toggle"
        aria-expanded={!!reviewId} aria-controls={reviewId ? panelId : undefined}
        disabled={offline && !reviewId} onClick={() => {
          if (reviewId) close();
          else { origin.current = null; setReviewId(issue?.id ?? null); }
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
      <TeamDeliveryReview mission={mission} names={new Map([[task.id, name]])} issues={issues}
        replacements={replacements} id={reviewId} select={setReviewId} sendBlocked={offline} />
    </div> : children}
  </div>;
}
