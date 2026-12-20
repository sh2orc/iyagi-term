import type { Message } from "../../generated/Message";
import { useI18n } from "../../i18n";
import { roleLabel } from "./labels";
import { useMissionStore } from "./store";

// The message's run_id is the receiving attempt. The daemon stamps the author
// separately after validating the sending attempt's result.
export function useTeamNote(message: Message, text: string | null) {
  const { t } = useI18n();
  const stamp = message.role === "agent" && text?.match(/^\[TEAM_NOTE ([^ ]+) ([^\]]+)\] /);
  const sender = useMissionStore(s => {
    if (!stamp) return;
    const task = s.tasks[stamp[1]], run = s.runs[stamp[2]];
    if (task?.mission_id === message.mission_id && run?.mission_id === message.mission_id && run.task_id === task.id) return task;
  });
  // Read outside the selector: selectors rerun for every row on every store update.
  const targetId = message.target_task_id;
  const recipient = useMissionStore(s => targetId ? s.tasks[targetId] : null);
  return {
    sender,
    senderRunId: sender && stamp ? stamp[2] : null,
    from: sender ? [roleLabel(t, sender.role), sender.title].join(" · ")
      : message.role === "agent" && (stamp || !text) && targetId
        ? t("missions.talk.peer") : t(`missions.lead.role.${message.role}`),
    to: recipient?.mission_id === message.mission_id ? [roleLabel(t, recipient.role), recipient.title].join(" · ")
      : targetId ?? roleLabel(t, "lead"),
    text: stamp && sender && text ? text.slice(stamp[0].length) : text,
  };
}
