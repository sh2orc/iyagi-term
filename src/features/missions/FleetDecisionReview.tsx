import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { deliveryLabelKey, roleLabel } from "./labels";
import { useMissionConnectionStore } from "./missionConnection";
import { isFinishedMissionState } from "./missionStatus";
import { ReplyRecord, savedReplyLabel } from "./ReplyIssues";
import { isTaskReply, replyRecipientRun, requestOrder, runInputs, selectOpenDecisions } from "./selectors";
import { useMissionStore } from "./store";

// Keep the full approval UI and its model picker out of the initial dashboard load.
const DecisionPanel = lazy(async () => {
  const [panel] = await Promise.all([import("./DecisionPanel"), import("./missions.css")]);
  return { default: panel.DecisionPanel };
});

const AttemptRecord = lazy(async () => {
  const [detail] = await Promise.all([import("./RunDetail"), import("./missions.css")]);
  return { default: detail.AttemptRecord };
});

function dismissOnEscape(event: KeyboardEvent, dismiss: () => void) {
  if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  if (event.target instanceof HTMLSelectElement && CSS.supports("selector(:open)") && event.target.matches(":open")) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) dismiss();
}

function DeliveryProblem({ message, decision, task }: { message: Message; decision: Decision; task: Task }) {
  const { t } = useI18n();
  const [recordId, setRecordId] = useState<string>();
  const problem = useRef<HTMLDivElement>(null);
  const recipient = useMissionStore(s => recordId ? replyRecipientRun(s, message, decision) : null);
  const showing = !!recipient && recipient.id === recordId;
  const wasShowing = useRef(false);
  useLayoutEffect(() => {
    if (recordId && !showing) setRecordId(undefined);
    if (wasShowing.current && !showing && document.activeElement === document.body) {
      (problem.current?.querySelector("button") ?? problem.current)?.focus();
    }
    wasShowing.current = showing;
  }, [showing, recordId]);
  const closeRecord = () => setRecordId(undefined);
  return <div ref={problem} className="fleet-delivery-problem" tabIndex={-1}
    onKeyDown={showing ? event => dismissOnEscape(event, closeRecord) : undefined}>
    <p>{t("missions.office.checkBeforeResending")}</p>
    {showing ? <>
      <button type="button" aria-keyshortcuts="Escape" onClick={closeRecord}>{t("missions.fleet.closeRecord")}</button>
      <Suspense fallback={<span role="status">{t("missions.fleet.loading")}</span>}>
        <AttemptRecord task={task} runId={recipient.id} />
      </Suspense>
    </> : <ReplyRecord message={message} decision={decision} open={(_, id) => setRecordId(id)} />}
  </div>;
}

export function reviewableRequest(d: Decision, task?: Task, run?: Run) {
  return !!task && d.affected_task_ids.length === 1 && runInputs(task, run, [d]).length === 1;
}

function matchesPlan(mission: Mission, request: Decision) {
  return request.plan_revision === mission.plan_revision &&
    (request.candidate_id === null || request.candidate_id === mission.candidate_id);
}

export function FleetDecisionReview({ mission, target, close, next, openBoard }: {
  mission: Mission;
  target: Decision;
  close: () => void;
  next: (request: Decision) => void;
  openBoard: (id: string) => void;
}) {
  const { t } = useI18n();
  const back = useRef<HTMLButtonElement>(null);
  const id = mission.id;
  const version = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(s => s.reconnects);
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const sync = useMissionStore(s => s.sync[id]);
  const decision = useMissionStore(s => s.decisions[target.id]);
  const task = useMissionStore(s => s.tasks[target.affected_task_ids[0]]);
  const run = useMissionStore(s => target.requesting_run_id ? s.runs[target.requesting_run_id] : undefined);
  const current = useMissionStore(s => s.missions[id]);
  const same = decision?.mission_id === id && decision.kind === target.kind &&
    decision.requesting_run_id === target.requesting_run_id && decision.question_ref.id === target.question_ref.id &&
    (target.state !== "answered" || (decision.state === "answered" && decision.answer_message_id === target.answer_message_id)) &&
    decision.plan_revision === target.plan_revision && decision.candidate_id === target.candidate_id &&
    decision.affected_task_ids.length === 1 && decision.affected_task_ids[0] === target.affected_task_ids[0];
  const answered = same && decision.state === "answered";
  const reply = useMissionStore(s => {
    const message = answered && decision.answer_message_id && s.messages[decision.answer_message_id];
    return message && isTaskReply(message, decision) ? message : null;
  });
  const delivery = reply?.delivery;
  const remaining = useMissionStore(useShallow(s => answered && current ? selectOpenDecisions(s, id).filter(d =>
    matchesPlan(current, d) && reviewableRequest(d, s.tasks[d.affected_task_ids[0]], d.requesting_run_id ? s.runs[d.requesting_run_id] : undefined)
  ).sort(requestOrder) : []));
  const following = remaining[0];
  const recipient = useMissionStore(s => following && s.tasks[following.affected_task_ids[0]]);

  // The list snapshot is local to the inspector. Only an explicitly opened
  // request needs the shared snapshot used by the decision and draft guards.
  const required = mission.semantic_revision ?? mission.revision;
  const connection = sync?.snapshotConnection;
  const fresh = sync?.hasSnapshot && connection?.clientVersion === version &&
    connection.reconnects === reconnects && BigInt(sync.revision) >= BigInt(required);
  useEffect(() => {
    if (offline || fresh) return;
    const store = useMissionStore.getState();
    const source = store.sync[id]?.snapshotConnection;
    const changed = source && (source.clientVersion !== version || source.reconnects !== reconnects);
    void store.syncMission(id, changed ? "reconnect" : undefined);
  }, [id, version, reconnects, required, offline, fresh, connection?.clientVersion, connection?.reconnects]);
  useLayoutEffect(() => {
    back.current?.focus();
    back.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const active = current && !current.archived_at && current.state !== "stopping" && !isFinishedMissionState(current.state);
  const reviewing = active && same && matchesPlan(current, decision) && reviewableRequest(decision, task, run);
  useLayoutEffect(() => {
    if (!reviewing && document.activeElement === document.body) back.current?.focus();
  }, [reviewing, delivery]);
  const failed = !sync?.loading && (sync?.error || sync?.dirty);
  const loading = <span role="status">{t("missions.fleet.loading")}</span>;
  const backToInspector = () => {
    back.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
    close();
  };
  return <section className="fleet-decision-review" onKeyDown={event => dismissOnEscape(event, backToInspector)}>
    <div className="mission-fleet-toolbar">
      <button type="button" ref={back} onClick={backToInspector}>← {t("missions.fleet.inspect")}</button>
      {!offline && target.state !== "answered" && !answered && (reviewing || failed || !fresh) &&
        <button type="button" className="link" onClick={() => openBoard(target.id)}>
          {t("missions.fleet.openInBoard")} →
        </button>}
    </div>
    {offline ? <span role="status">{t("missions.banner.offline")}</span>
      : failed ? <div role="alert">{t("missions.fleet.snapshotError")}{" "}
          <button type="button" onClick={() => void useMissionStore.getState().syncMission(id)}>{t("missions.common.retry")}</button>
        </div>
      : !fresh ? loading
      : answered ? <>
        {task?.mission_id === id && <strong>#{task.ordinal + 1} {roleLabel(t, task.role)} · {task.title}</strong>}
        <span role="status" data-delivery={delivery}>{t(savedReplyLabel(decision))}
          {delivery && " · " + t(delivery === "queued" ? "missions.office.deliveryPending" : deliveryLabelKey(delivery))}
        </span>
        {target.state === "answered" && !reply && <small>{t("missions.office.replyRunMissing")}</small>}
        {reply && (delivery === "unknown" || delivery === "rejected") &&
          (task?.mission_id === id ? <DeliveryProblem message={reply} decision={decision} task={task} />
            : <small>{t("missions.office.replyRunMissing")}</small>)}
        {active && following && recipient && <button type="button" data-fleet-next-request={following.id}
          key={following.id} onClick={() => next(following)}>
          {t("missions.office.nextRequest", { count: remaining.length })} · {t(`missions.banner.kind.${following.kind}`)}
          {" · "}#{recipient.ordinal + 1} {roleLabel(t, recipient.role)} · {recipient.title} →
        </button>}
      </>
      : reviewing ? <Suspense fallback={loading}>
        <DecisionPanel office mission={current} decision={decision} currentDecisionId={null}
          onJumpToCurrent={close} />
      </Suspense>
      : <span role="status">{t("missions.office.requestEnded")}</span>}
  </section>;
}
