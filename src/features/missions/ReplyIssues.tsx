import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Decision } from "../../generated/Decision";
import type { Message } from "../../generated/Message";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { deliveryLabelKey, roleLabel, runModelText } from "./labels";
import { isTaskReply, messageOrder, replyRecipientRun, selectDecisionByAnswerMessage, selectMissionMessages } from "./selectors";
import { useMissionStore } from "./store";
import { formatClock } from "./viewUtils";
import "./replyIssues.css";

type OpenRecord = (taskId: string, runId: string) => void;
type Reply = { message: Message; decision: Decision; task: Task };
type WaitingReplies = {
  openTask: (taskId: string, messageId: string) => void;
  describe: (task: Task, messageId: string, isCurrent: () => boolean) => ReactNode;
  returnOwnerId?: string;
  returnInstructRunId?: string;
};

// Mission snapshots can arrive in pages. Join the receipt to its decision
// only after all pages have been read, including for completed attempts.
function groupReplies(missionId: string, tasks: ReadonlyMap<string, Task>, messages: readonly Message[],
  decisionFor: (id: string) => Decision | null | undefined, includeWaiting: boolean) {
  const issues: Reply[] = [];
  const queued: Reply[] = [];
  for (const message of messages) {
    if (message.mission_id !== missionId || message.role !== "system" || !message.target_task_id) continue;
    const group = message.delivery === "unknown" || message.delivery === "rejected" ? issues
      : includeWaiting && message.delivery === "queued" ? queued : null;
    if (!group) continue;
    const task = tasks.get(message.target_task_id);
    const decision = decisionFor(message.id) ?? null;
    if (task?.mission_id !== missionId || !isTaskReply(message, decision)) continue;
    group.push({ task, message, decision });
  }
  issues.sort((a, b) => messageOrder(b.message, a.message));
  queued.sort((a, b) => messageOrder(a.message, b.message));
  return { issues, queued };
}

export function replyIssues(missionId: string, tasks: ReadonlyMap<string, Task>, messages: readonly Message[],
  decisionFor: (id: string) => Decision | null | undefined) {
  return groupReplies(missionId, tasks, messages, decisionFor, false).issues;
}

export function savedReplyLabel(decision: Decision) {
  if (decision.kind === "approval") {
    if (decision.selected_option_id === "accept") return "missions.office.allowSaved";
    if (decision.selected_option_id === "decline") return "missions.office.denySaved";
  }
  return "missions.office.replySaved";
}

export function ReplyRecord({ message, decision, open }: { message: Message; decision: Decision; open: OpenRecord }) {
  const { t } = useI18n();
  const run = useMissionStore(state => replyRecipientRun(state, message, decision));
  if (!run) return <small>{t("missions.office.replyRunMissing")}</small>;
  const label = [t("missions.team.attempt", { n: run.attempt }), runModelText(run), t("missions.detail.tab.activity")]
    .filter(Boolean).join(" · ");
  return <button type="button" className="reply-record" data-reply-id={message.id} onClick={() => {
    if (replyRecipientRun(useMissionStore.getState(), message, decision)?.id === run.id) open(run.task_id, run.id);
  }}>{label} →</button>;
}

// A queued answer can change assignment. Until a run is attached, navigate to
// the task only. An approval is tied to the run that asked for it.
function WaitingReply({ reply, waiting }: { reply: Reply; waiting: WaitingReplies }) {
  const { t } = useI18n();
  const { task, decision, message } = reply;
  const product = decision.kind === "product";
  if (!product && (!decision.requesting_run_id || decision.requesting_run_id !== task.active_run_id)) {
    return <small>{t("missions.office.replyRunMissing")}</small>;
  }
  const isCurrent = () => {
    const state = useMissionStore.getState();
    const latest = state.messages[message.id];
    const current = state.tasks[task.id];
    const linked = state.decisions[decision.id] ?? null;
    return latest?.delivery === "queued" && !latest.run_id && latest.target_task_id === task.id &&
      latest.mission_id === task.mission_id && current?.mission_id === task.mission_id &&
      current.active_run_id === task.active_run_id && current.attempt_count === task.attempt_count &&
      current.binding_id === task.binding_id && isTaskReply(latest, linked) && linked.kind === decision.kind &&
      linked.requesting_run_id === decision.requesting_run_id;
  };
  return <>
    {product && waiting.describe(task, message.id, isCurrent)}
    <button type="button" className="reply-task" data-reply-id={message.id}
      aria-label={`${t("missions.result.openTask")} · #${task.ordinal + 1} ${task.title}`}
      onClick={() => {
        if (isCurrent()) waiting.openTask(task.id, message.id);
      }}>{t("missions.result.openTask")} →</button>
  </>;
}

export function ReplyIssues({ missionId, tasks, open, returnMessageId, fallbackFocus, waiting }: {
  missionId: string; tasks: ReadonlyMap<string, Task>; returnMessageId?: string;
  fallbackFocus?: RefObject<HTMLElement>;
  waiting?: WaitingReplies;
  open: (taskId: string, runId: string, messageId: string) => void;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDetailsElement>(null);
  const focused = useRef<{ element: HTMLElement; row: Element | null } | null>(null);
  const [expanded, setExpanded] = useState(!!returnMessageId);
  const messages = useMissionStore(s => selectMissionMessages(s, missionId));
  const decisions = useMissionStore(s => s.decisions);
  const includeWaiting = !!waiting;
  const { issues, queued } = useMemo(() => groupReplies(missionId, tasks, messages,
    id => selectDecisionByAnswerMessage({ decisions }, missionId, id), includeWaiting),
    [messages, decisions, tasks, missionId, includeWaiting]);
  const hasReplies = issues.length + queued.length > 0;
  const returnOwnerId = waiting?.returnOwnerId;
  const returnInstructRunId = waiting?.returnInstructRunId;
  useLayoutEffect(() => {
    // An editor may finish or a receipt may arrive while the link has focus.
    const previous = focused.current;
    if (!previous || previous.element.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) {
      const sameReply = previous.row?.isConnected ? previous.row.querySelector<HTMLButtonElement>("[data-reply-id]") : null;
      (sameReply ?? panel.current?.querySelector("summary") ?? fallbackFocus?.current)?.focus();
    }
  });
  useLayoutEffect(() => {
    if (!hasReplies) {
      // A later, unrelated delivery problem should start collapsed.
      setExpanded(false);
      return;
    }
    if (!returnMessageId || !panel.current) return;
    const records = panel.current.querySelectorAll<HTMLButtonElement>("[data-reply-id]");
    const record = Array.from(records).find(button => button.dataset.replyId === returnMessageId);
    const owners = record?.closest(".reply-issue")?.querySelectorAll<HTMLButtonElement>("[data-team-owner]");
    const owner = returnOwnerId && owners ? Array.from(owners).find(button => button.dataset.teamOwner === returnOwnerId) : null;
    const contact = owner?.closest(".edit-wait-owner")?.querySelector<HTMLButtonElement>("[data-instruct-run]");
    const target = returnInstructRunId && contact?.dataset.instructRun === returnInstructRunId ? contact : owner;
    (target ?? record ?? panel.current.querySelector("summary"))?.focus();
  }, [hasReplies, returnMessageId, returnOwnerId, returnInstructRunId]);
  if (!hasReplies) return null;
  return <details ref={panel} className="reply-issues" open={expanded}
    onFocusCapture={event => { focused.current = { element: event.target, row: event.target.closest(".reply-issue") }; }}
    onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}
    onToggle={event => setExpanded(event.currentTarget.open)}
    onKeyDown={event => {
      if (expanded && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        panel.current?.querySelector("summary")?.focus();
      }
    }}>
    <summary data-waiting-only={!issues.length || undefined}>
      {issues.length > 0 && <b>{t("missions.office.replyIssues", { count: issues.length })}</b>}
      {issues.length > 0 && queued.length > 0 && " · "}
      {queued.length > 0 && <span>{t("missions.team.queuedReplies", { count: queued.length })}</span>}
    </summary>
    {expanded && <div>
      {issues.length > 0 && <p>{t("missions.office.checkBeforeResending")}</p>}
      {[...issues, ...queued].map(reply => {
        const { task, message, decision } = reply;
        const pending = message.delivery === "queued";
        return <div key={message.id} className="reply-issue" data-delivery={message.delivery}>
          <span><strong>#{task.ordinal + 1} {roleLabel(t, task.role)} · {task.title}</strong>
            <small>{formatClock(message.created_at)} · {t(savedReplyLabel(decision))} · {t(pending
              ? "missions.office.deliveryPending" : deliveryLabelKey(message.delivery))}</small>
          </span>
          {pending && !message.run_id && waiting ? <WaitingReply reply={reply} waiting={waiting} />
            : <ReplyRecord message={message} decision={decision} open={(taskId, runId) => open(taskId, runId, message.id)} />}
        </div>;
      })}
    </div>}
  </details>;
}
