import { useLayoutEffect, useMemo, useRef, useState } from "react";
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

// Mission snapshots can arrive in pages. Join the receipt to its decision
// only after all pages have been read, including for completed attempts.
export function replyIssues(missionId: string, tasks: ReadonlyMap<string, Task>, messages: readonly Message[],
  decisionFor: (id: string) => Decision | null | undefined) {
  const issues: { message: Message; decision: Decision; task: Task }[] = [];
  for (const message of messages) {
    if (message.mission_id !== missionId || message.role !== "system" || !message.target_task_id ||
      (message.delivery !== "unknown" && message.delivery !== "rejected")) continue;
    const task = tasks.get(message.target_task_id);
    const decision = decisionFor(message.id) ?? null;
    if (task?.mission_id === missionId && isTaskReply(message, decision)) issues.push({ task, message, decision });
  }
  return issues.sort((a, b) => messageOrder(b.message, a.message));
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

export function ReplyIssues({ missionId, tasks, open, returnMessageId }: {
  missionId: string; tasks: ReadonlyMap<string, Task>; returnMessageId?: string;
  open: (taskId: string, runId: string, messageId: string) => void;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(!!returnMessageId);
  const messages = useMissionStore(s => selectMissionMessages(s, missionId));
  const decisions = useMissionStore(s => s.decisions);
  const issues = useMemo(() => replyIssues(missionId, tasks, messages,
    id => selectDecisionByAnswerMessage({ decisions }, missionId, id)), [messages, decisions, tasks, missionId]);
  const hasIssues = issues.length > 0;
  useLayoutEffect(() => {
    if (!hasIssues) {
      // A later, unrelated delivery problem should start collapsed.
      setExpanded(false);
      return;
    }
    if (!returnMessageId || !panel.current) return;
    const records = panel.current.querySelectorAll<HTMLButtonElement>("[data-reply-id]");
    const record = Array.from(records).find(button => button.dataset.replyId === returnMessageId);
    (record ?? panel.current.querySelector("summary"))?.focus();
  }, [hasIssues, returnMessageId]);
  if (!hasIssues) return null;
  return <details ref={panel} className="reply-issues" open={expanded}
    onToggle={event => setExpanded(event.currentTarget.open)}
    onKeyDown={event => {
      if (expanded && event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        panel.current?.querySelector("summary")?.focus();
      }
    }}>
    <summary><b>{t("missions.office.replyIssues", { count: issues.length })}</b></summary>
    {expanded && <div>
      <p>{t("missions.office.checkBeforeResending")}</p>
      {issues.map(({ task, message, decision }) => <div key={message.id} className="reply-issue">
        <span><strong>#{task.ordinal + 1} {roleLabel(t, task.role)} · {task.title}</strong>
          <small>{formatClock(message.created_at)} · {t(savedReplyLabel(decision))} · {t(deliveryLabelKey(message.delivery))}</small>
        </span>
        <ReplyRecord message={message} decision={decision} open={(taskId, runId) => open(taskId, runId, message.id)} />
      </div>)}
    </div>}
  </details>;
}
