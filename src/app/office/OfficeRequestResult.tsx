import { useLayoutEffect, useRef } from "react";
import type { Decision } from "../../generated/Decision";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { deliveryLabelKey, roleLabel } from "../../features/missions/labels";
import { useReplyDrafts } from "../../features/missions/decisionAnswers";
import { isTaskReply, requestOrder } from "../../features/missions/selectors";
import { useMissionStore } from "../../features/missions/store";
import { ReplyRecord, savedReplyLabel } from "../../features/missions/ReplyIssues";

export type SeatReview = Pick<Decision, "id" | "requesting_run_id" | "kind"> & {
  taskId: string;
  closed: boolean;
};

export function OfficeRequestResult({ review, task, requests, tasks, open, openRecord, dismiss }: {
  review: SeatReview;
  task: Task;
  requests: ReadonlyMap<string, readonly Decision[]>;
  tasks: ReadonlyMap<string, Task>;
  open: (request: Decision) => void;
  openRecord: (taskId: string, runId: string) => void;
  dismiss: () => void;
}) {
  const { t } = useI18n();
  const status = useRef<HTMLSpanElement>(null);
  const drafts = useReplyDrafts(task.mission_id);
  const decision = useMissionStore(s => s.decisions[review.id]);
  const answered = decision?.state === "answered" && decision.kind === review.kind &&
    decision.mission_id === task.mission_id && decision.requesting_run_id === review.requesting_run_id &&
    decision.affected_task_ids.length === 1 && decision.affected_task_ids[0] === task.id;
  // Saving a decision and delivering its system message are separate events.
  const reply = useMissionStore(s => {
    if (!answered || !decision.answer_message_id) return;
    const message = s.messages[decision.answer_message_id];
    return message && isTaskReply(message, decision) ? message : undefined;
  });
  const delivery = reply?.delivery;
  const outcome = answered ? savedReplyLabel(decision) : "missions.office.requestEnded";

  // Each desk is already sorted. Compare its first request with the other desks.
  let earliest: Decision | undefined;
  let remaining = 0;
  for (const group of requests.values()) {
    const first = group[0];
    if (first && (!earliest || requestOrder(first, earliest) < 0)) earliest = first;
    remaining += group.length;
  }
  const next = earliest;
  const recipient = next && tasks.get(next.affected_task_ids[0]);
  const focusedNext = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const previous = focusedNext.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) status.current?.focus();
    if (previous !== document.activeElement) focusedNext.current = null;
  }, [next?.id]);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) status.current?.focus();
  }, []);
  return <div className="office-request-result" data-delivery={delivery}>
    <span role="status" ref={status} tabIndex={-1}>
      #{task.ordinal + 1} · {t(outcome)}
      {delivery && <> · {t(delivery === "queued" ? "missions.office.deliveryPending" : deliveryLabelKey(delivery))}</>}
    </span>
    <button type="button" aria-label={t("missions.common.close")} onClick={dismiss}>×</button>
    {answered && reply && (delivery === "rejected" || delivery === "unknown") &&
      <ReplyRecord message={reply} decision={decision} open={openRecord} />}
    {next && recipient && <button type="button" key={next.id} className="office-next-request"
      onFocus={event => { focusedNext.current = event.currentTarget; }}
      onBlur={event => { if (event.relatedTarget) focusedNext.current = null; }}
      title={recipient.title} onClick={() => open(next)}>
      {t("missions.office.nextRequest", { count: remaining })} · {t(next.kind === "product" && drafts.has(next.id)
        ? "missions.decision.resumeDraft" : `missions.banner.kind.${next.kind}`)} →
      <span>#{recipient.ordinal + 1} {roleLabel(t, recipient.role)} · {recipient.title}</span>
    </button>}
  </div>;
}
