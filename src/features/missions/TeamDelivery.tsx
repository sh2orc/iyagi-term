import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { deliveryLabelKey, roleLabel } from "./labels";
import { MessageRecovery } from "./MessageRecovery";
import { canReplaceInstruction, previousInstructionRun } from "./messageSubmission";
import { selectDecisionByAnswerMessage } from "./selectors";
import { useMissionStore } from "./store";
import { formatClock, useArtifactText } from "./viewUtils";

// Index metadata only. A long conversation should not load every message body
// or restore a journal entry for each recipient just to show the issue count.
export function useTeamDelivery(mission: Mission, notes: readonly Message[]) {
  const decisions = useMissionStore(state => state.decisions);
  const index = useMemo(() => {
    const latest = new Map<string | null, Message>();
    const queued = new Map<string | null, number>();
    const replacements = new Map<string, Message>();
    const failed: Message[] = [];
    const instructions = notes.filter(message => message.role === "user" && message.mission_id === mission.id &&
      !selectDecisionByAnswerMessage({ decisions }, mission.id, message.id));
    for (const message of instructions) {
      if (message.supersedes_message_id) replacements.set(message.supersedes_message_id, message);
    }
    for (const message of instructions) {
      if (replacements.has(message.id)) continue;
      const target = message.target_task_id;
      // Active agents use the same run-scoped inbox as the office. For a task
      // between runs, only unassigned instructions belong to its next attempt.
      if (!target || !message.run_id) {
        latest.set(target, message);
        if (message.delivery === "queued") queued.set(target, (queued.get(target) ?? 0) + 1);
      }
      if (message.delivery === "unknown" || message.delivery === "rejected") failed.push(message);
    }
    return { latest, queued, replacements, failed };
  }, [notes, decisions, mission.id]);
  const issues = useMissionStore(useShallow(state => index.failed.filter(message => {
    const task = message.target_task_id ? state.tasks[message.target_task_id] : null;
    return canReplaceInstruction(mission, message, task ?? null);
  })));
  return { issues, latest: index.latest, queued: index.queued, replacements: index.replacements };
}

export function TeamDeliveryReview({ mission, names, issues, replacements, id, select, focusTask, sendGuard, sendBlocked }: {
  mission: Mission; names: ReadonlyMap<string, string>; issues: readonly Message[];
  replacements: ReadonlyMap<string, Message>; id: string; select: (id: string) => void;
  focusTask?: (id: string, anchor: string) => void;
  sendGuard?: () => boolean;
  sendBlocked?: boolean;
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const current = issues.find(message => message.id === id);
  const replacement = replacements.get(id);
  const original = useMissionStore(state => state.messages[id]);
  const tasks = useMissionStore(state => state.tasks);
  const taskId = current?.target_task_id;
  const body = useArtifactText(current?.body_ref ?? null, retry);
  const recipient = (message: Message) => message.target_task_id
    ? names.get(message.target_task_id) ?? t("missions.pending.missingTask") : roleLabel(t, "lead");
  const label = (message: Message) => {
    const previous = previousInstructionRun(message, message.target_task_id ? tasks[message.target_task_id] : undefined);
    return [recipient(message), previous && t("missions.talk.previousRun"), formatClock(message.created_at),
      t(deliveryLabelKey(message.delivery))].filter(Boolean).join(" · ");
  };
  return <section className="team-delivery-review" aria-label={t("missions.talk.reviewTitle")}>
    {issues.length > (current ? 1 : 0) && <label>{t("missions.talk.reviewTitle")}{" "}
      <select value={current?.id ?? ""} onChange={event => select(event.target.value)}>
        {!current && <option value="" disabled>{t("missions.talk.chooseIssue")}</option>}
        {issues.map((message, index) => <option key={message.id} value={message.id}>
          {index + 1}. {label(message)}
        </option>)}
      </select>
    </label>}
    {current ? <>
      {issues.length === 1 && <strong>{label(current)}</strong>}
      {taskId && names.has(taskId) && focusTask && <button type="button" className="link"
        data-chat-locate={"review-" + id} onClick={() => focusTask(taskId, "review-" + id)}>
        {t("missions.talk.locate", { name: recipient(current) })} ↗
      </button>}
      {body.error ? <button type="button" onClick={() => setRetry(n => n + 1)}>{t("missions.result.refresh")}</button>
        : <p className="team-original" dir="auto">{body.text ?? t("missions.list.loading")}</p>}
      <MessageRecovery key={current.id} mission={mission} message={current} text={body.text}
        recipientLabel={recipient(current)} bodyError={body.error} sendGuard={sendGuard} sendBlocked={sendBlocked} />
    </> : <span role="status">{replacement
      ? t("missions.talk.followUp", { info: label(replacement) })
      : original?.mission_id === mission.id && original.delivery === "delivered" ? label(original)
      : t("missions.messageRecovery.changed")}</span>}
  </section>;
}
