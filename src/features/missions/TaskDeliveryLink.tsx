import { useLayoutEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Message } from "../../generated/Message";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { deliveryReviewLabel, selectTaskInboxes } from "./fleetInbox";
import { deliveryLabelKey, taskMatchesFilter } from "./labels";
import { liveRecipient, messageTargetAcceptsInput, useRecoveryDraftIds } from "./messageSubmission";
import { messageOrder } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { useMissionUiStore } from "./uiStore";
import { formatClock } from "./viewUtils";

export type DeliveryTarget = { messageId: string; runId: string | null; review: boolean; fromIssues?: boolean };
export type OpenTaskInstructions = (taskId: string, waitingId?: string, delivery?: DeliveryTarget) => void;

function canOpenReceipt(state: MissionStoreState, task: Task) {
  const mission = state.missions[task.mission_id];
  if (!mission) return false;
  if (!task.active_run_id) return taskMatchesFilter(task.state, "waiting") && messageTargetAcceptsInput(mission, task);
  const run = state.runs[task.active_run_id];
  return !!run && liveRecipient(mission, task, run);
}

// Count instructions once across the whole mission, including editors shown
// beside multiple waiting tasks. No message body is fetched by this list.
export function useTeamDeliveryIssues(missionId: string) {
  const inboxes = useMissionStore(s => selectTaskInboxes(s, missionId));
  const candidates = useMemo(() => Array.from(inboxes).flatMap(([id, inbox]) => inbox.issues.length ? [id] : []), [inboxes]);
  const tasks = useMissionStore(useShallow(s => candidates.flatMap(id => {
    const task = s.tasks[id];
    return task?.mission_id === missionId && canOpenReceipt(s, task) ? [task] : [];
  })));
  const entries = useMemo(() => tasks.flatMap(task =>
    (inboxes.get(task.id)?.issues ?? []).map(message => ({ task, message })))
    .sort((a, b) => messageOrder(a.message, b.message)), [tasks, inboxes]);
  const messages = useMemo(() => entries.map(entry => entry.message), [entries]);
  const draftIds = useRecoveryDraftIds(messages);
  return { entries, messages, draftIds };
}

// A run can end or a receipt can arrive while the user is choosing an item.
// Never redirect a stale selection to a different run or its newest issue.
export function openTeamIssue(open: OpenTaskInstructions, { task, message }: { task: Task; message: Message }) {
  const state = useMissionStore.getState();
  const latest = state.tasks[task.id];
  if (!latest || latest.mission_id !== task.mission_id || latest.active_run_id !== task.active_run_id ||
      latest.attempt_count !== task.attempt_count || !canOpenReceipt(state, latest)) return;
  const inbox = selectTaskInboxes(state, task.mission_id).get(task.id);
  if (!inbox?.issues.some(item => item.id === message.id)) return;
  open(task.id, undefined, {
    messageId: message.id, runId: task.active_run_id, review: true, fromIssues: true,
  });
}

export function TeamDeliveryIssues({ missionId, open }: { missionId: string; open: OpenTaskInstructions }) {
  const { t } = useI18n();
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const { entries: issues, draftIds } = useTeamDeliveryIssues(missionId);
  const focus = useRef<{ element: HTMLElement; header: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    // An acknowledgement may remove a focused item before the user opens it.
    const previous = focus.current;
    if (!previous || previous.element.isConnected) return;
    focus.current = null;
    if (document.activeElement !== document.body) return;
    const { header } = previous;
    (header.querySelector<HTMLElement>(".team-delivery-issues summary")
      ?? header.querySelector<HTMLElement>(".mission-team-search"))?.focus();
  }, [issues]);
  if (!issues.length) return null;
  return <details className="team-delivery-issues"
    onFocusCapture={event => {
      const header = event.currentTarget.closest("header");
      if (header) focus.current = { element: event.target, header };
    }}
    onBlurCapture={event => { if (event.relatedTarget) focus.current = null; }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
    <summary>{t("missions.team.deliveryIssues", { count: issues.length })}</summary>
    {!showOutput && <div className="muted">{t("missions.team.issueHint")}</div>}
    <ol className="team-delivery-items">
      {issues.map(({ task, message }) => <li key={message.id}>
        <button type="button" data-team-issue={message.id} data-delivery={message.delivery}
          onClick={() => openTeamIssue(open, { task, message })}>
          <bdi title={task.title}>#{task.ordinal + 1} {task.title}</bdi>
          <span><time dateTime={message.created_at}>{formatClock(message.created_at)}</time> · {t(deliveryLabelKey(message.delivery))}
            {draftIds.has(message.id) && <strong> · {t("missions.talk.draft")}</strong>}
          </span>
        </button>
      </li>)}
    </ol>
  </details>;
}

// A newer success must not hide an unresolved instruction. Read only
// metadata here, even when many rows are waiting for the same editor.
export function TaskDeliveryLink({ task, waitingId, open }: {
  task: Task; waitingId?: string; open: OpenTaskInstructions;
}) {
  const { t } = useI18n();
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const receipt = useMissionStore(useShallow(s => {
    const current = s.tasks[task.id];
    if (!current || current.mission_id !== task.mission_id || current.active_run_id !== task.active_run_id ||
        !canOpenReceipt(s, current)) return null;
    const inbox = selectTaskInboxes(s, task.mission_id).get(task.id);
    if (!inbox?.last) return null;
    return {
      message: inbox.issues[0] ?? inbox.oldestQueued ?? inbox.last,
      issues: inbox.issues.length, queued: inbox.queued,
    };
  }));
  if (!receipt) return null;
  const { message, issues, queued } = receipt;
  const time = formatClock(message.created_at);
  const label = issues === 1 && showOutput ? t(deliveryLabelKey(message.delivery))
    : issues ? deliveryReviewLabel(t, showOutput, issues)
    : queued ? t("missions.talk.queuedInstructions", { count: queued })
    : t("missions.team.instructionDelivered");
  const text = ["#" + (task.ordinal + 1), time, label].filter(Boolean).join(" · ");
  return <button type="button" className="link task-delivery-link"
    data-task-delivery={task.id} data-delivery={message.delivery}
    aria-label={text + " · " + task.title}
    onClick={() => open(task.id, waitingId, {
      messageId: message.id, runId: task.active_run_id, review: issues > 0,
    })}>{text} →</button>;
}
