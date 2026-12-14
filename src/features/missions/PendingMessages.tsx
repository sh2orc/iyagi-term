import { useRef } from "react";
import { useI18n } from "../../i18n";
import { messageScope, type PendingRecipient } from "./messageJournal";
import { restoreMessageDraft, usePendingRecipients } from "./messageSubmission";
import { useMissionStore } from "./store";
import { isDeterministicIntegration } from "./viewUtils";

type Props = { missionId: string; onOpen: (recipient: PendingRecipient) => void };

/** The journal records an unconfirmed save, not the agent's delivery status. */
export function PendingMessages({ missionId, onOpen }: Props) {
  const { t } = useI18n();
  const { result, reload } = usePendingRecipients(missionId);
  const disclosure = useRef<HTMLDetailsElement>(null);
  if (!result) return null;
  const { recipients, invalid, failed } = result;
  const warning = failed || invalid > 0;
  if (!recipients.length && !warning) return null;

  function open(recipient: PendingRecipient) {
    if (disclosure.current) disclosure.current.open = false;
    void restoreMessageDraft(missionId, recipient.taskId, recipient.sourceId, true);
    onOpen(recipient);
  }

  return <details className="mission-pending-messages" ref={disclosure} data-testid="pending-messages"
    onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
    <summary>{recipients.length ? t("missions.pending.count", { count: recipients.length })
      : t(failed ? "missions.pending.failed" : "missions.pending.damaged")}</summary>
    {recipients.length > 0 && <>
      <p>{t("missions.pending.hint")}</p>
      <ul>{recipients.map(recipient =>
        <Recipient key={messageScope(missionId, recipient.taskId, recipient.sourceId)}
          missionId={missionId} recipient={recipient} onOpen={open} />)}</ul>
    </>}
    {warning && <p role="alert">
      {t(failed ? "missions.pending.failed" : "missions.pending.invalid", { count: invalid })}{" "}
      <button type="button" onClick={reload}>{t("missions.composer.restoreRetry")}</button>
    </p>}
  </details>;
}

function Recipient({ missionId, recipient, onOpen }: Props & { recipient: PendingRecipient }) {
  const { t, language } = useI18n();
  const { taskId, sourceId } = recipient;
  const task = useMissionStore(s => taskId ? s.tasks[taskId] : undefined);
  const source = useMissionStore(s => sourceId ? s.messages[sourceId] : undefined);
  const validTask = task?.mission_id === missionId ? task : undefined;
  const available = sourceId
    ? source?.mission_id === missionId && source.target_task_id === taskId && source.role === "user"
      && (source.delivery === "unknown" || source.delivery === "rejected")
    : !taskId || (validTask && !isDeterministicIntegration(validTask));
  const name = taskId ? validTask?.title ?? t("missions.pending.missingTask") : t("missions.workspace.lead");
  const label = sourceId && available && source
    ? t("missions.pending.replacement", { name, time: new Date(source.created_at).toLocaleString(language) })
    : name;
  return <li>{available
    ? <button type="button" onClick={() => onOpen(recipient)}>{label}</button>
    : <span className="muted">{t("missions.pending.unavailable", { name })}</span>}</li>;
}
