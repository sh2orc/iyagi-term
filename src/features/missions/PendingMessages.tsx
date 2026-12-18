import { useLayoutEffect, useMemo, useRef } from "react";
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
  const retryFocus = useRef<{ previous: Element | null } | null>(null);
  useLayoutEffect(() => {
    const target = retryFocus.current;
    retryFocus.current = null;
    if (!target || document.activeElement !== document.body) return;
    // 재조회로 경고가 사라지면 첫 수신자로, 목록까지 사라지면 앞의 탐색 단추로 돌아간다.
    const list = disclosure.current;
    const next = list?.open ? list.querySelector("li button") : null;
    const control = next ?? list?.querySelector("summary") ?? target.previous;
    if (control instanceof HTMLElement) control.focus();
  }, [result]);
  // MissionPage는 렌더마다 새 콜백을 전달한다. 행은 재사용하되 선택은 최신 화면으로 연결한다.
  const latestOpen = useRef(onOpen);
  useLayoutEffect(() => { latestOpen.current = onOpen; }, [onOpen]);
  const rows = useMemo(() => {
    function open(recipient: PendingRecipient) {
      if (disclosure.current) disclosure.current.open = false;
      void restoreMessageDraft(missionId, recipient.taskId, recipient.sourceId, true);
      latestOpen.current(recipient);
    }
    return result?.recipients.map(recipient =>
      <Recipient key={messageScope(missionId, recipient.taskId, recipient.sourceId)}
        missionId={missionId} recipient={recipient} onOpen={open} />);
  }, [missionId, result?.recipients]);
  if (!result) return null;
  const { recipients, invalid, failed } = result;
  const warning = failed || invalid > 0;
  if (!recipients.length && !warning) return null;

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
      <ul>{rows}</ul>
    </>}
    {warning && <p role="alert">
      {t(failed ? "missions.pending.failed" : "missions.pending.invalid", { count: invalid })}{" "}
      <button type="button" onClick={event => {
        if (document.activeElement === event.currentTarget) {
          retryFocus.current = { previous: disclosure.current?.previousElementSibling ?? null };
        }
        reload();
      }}>{t("missions.composer.restoreRetry")}</button>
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
