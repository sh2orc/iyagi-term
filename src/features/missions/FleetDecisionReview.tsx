import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { moreRequestsLabel, useReplyDraftIndex, useReplyDrafts } from "./decisionAnswers";
import { deliveryLabelKey, missionTitleIds, roleLabel } from "./labels";
import { useMissionConnectionStore } from "./missionConnection";
import { fleetAttention, isFinishedMissionState } from "./missionStatus";
import { ReplyRecord, savedReplyLabel } from "./ReplyIssues";
import { isCurrentRequest, isReconciledDecision, isTaskReply, replyRecipientRun, requestOrder, runInputs, selectOpenDecisions } from "./selectors";
import { type MissionStoreState, useMissionStore } from "./store";
import { formatClock } from "./viewUtils";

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

function agentRequest(request: Decision): request is Decision & {
  kind: "product" | "approval";
  requesting_run_id: string;
  affected_task_ids: [string];
} {
  return (request.kind === "product" || request.kind === "approval") &&
    !!request.requesting_run_id && request.affected_task_ids.length === 1;
}

function availableRequest(state: MissionStoreState, mission: Mission, request: Decision) {
  if (request.state !== "open" || request.mission_id !== mission.id || !matchesPlan(mission, request)) return false;
  // A stale run's question must not become a link to a different run on the board.
  if (agentRequest(request)) {
    return reviewableRequest(request, state.tasks[request.affected_task_ids[0]], state.runs[request.requesting_run_id]);
  }
  return isCurrentRequest(request, id => state.tasks[id]);
}

function RequestLink({ request, draft, navigate, label }: {
  request: Decision;
  draft: boolean;
  navigate: (request: Decision) => void;
  label?: string;
}) {
  const { t } = useI18n();
  const task = useMissionStore(s => request.affected_task_ids.length === 1 ? s.tasks[request.affected_task_ids[0]] : undefined);
  const action = !agentRequest(request) ? "missions.fleet.openInBoard" : draft ? "missions.decision.resumeDraft" : null;
  return <button type="button" className="fleet-review-choice" data-fleet-next-request={label ? request.id : undefined}
    data-fleet-pick-request={!label ? request.id : undefined} onClick={() => navigate(request)}>
    {label && <strong>{label}</strong>}
    {request.blocking && <b>{t("missions.decision.blocking")}</b>}
    <span>{t(isReconciledDecision(request) ? "missions.recovery.summary" : `missions.banner.kind.${request.kind}`)}</span>
    <time dateTime={request.created_at}>{formatClock(request.created_at)}</time>
    {task?.mission_id === request.mission_id &&
      <bdi>#{task.ordinal + 1} {roleLabel(t, task.role)} · {task.title}</bdi>}
    <span className="fleet-review-action">{action && t(action)} <span aria-hidden="true">→</span></span>
  </button>;
}

function RequestPicker({ requests, drafts, navigate }: {
  requests: readonly Decision[];
  drafts: ReadonlySet<string>;
  navigate: (request: Decision) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  return <div className="fleet-review-picker" onKeyDown={expanded ? event => dismissOnEscape(event, () => {
    setExpanded(false);
    toggle.current?.focus();
  }) : undefined}>
    <button type="button" ref={toggle} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {moreRequestsLabel(t, requests, drafts)}
    </button>
    {expanded && <div className="fleet-review-list">
      {requests.map(request => <RequestLink key={request.id} request={request} navigate={navigate}
        draft={request.kind === "product" && drafts.has(request.id)} />)}
    </div>}
  </div>;
}

// 이미 열어 본 질문만 대상으로 한다. 전체 작업을 다시 조회하거나 초안 내용을 읽지 않는다.
export function FleetReplyShortcuts({ missions, selectedId, resume }: {
  missions: Mission[];
  selectedId?: string;
  resume: (mission: Mission, request: Decision) => void;
}) {
  const { t } = useI18n();
  const drafts = useReplyDraftIndex(selectedId);
  const offline = useMissionConnectionStore(s => s.status === "disconnected");
  const visible = useMemo(() => {
    const teams = new Map<string, Mission>();
    if (!offline && drafts.size) {
      for (const m of missions) {
        if (drafts.has(m.id) && m.state !== "stopping" && fleetAttention(m) === "decision") teams.set(m.id, m);
      }
    }
    return teams;
  }, [missions, drafts, offline]);
  const requests = useMissionStore(useShallow(s => {
    if (!visible.size) return null;
    const pending = new Map<Decision, Task>();
    for (const [id, team] of visible) {
      for (const key of drafts.get(id)!) {
        const d = s.decisions[key];
        if (!d || d.mission_id !== id || d.kind !== "product" || !matchesPlan(team, d)) continue;
        const task = s.tasks[d.affected_task_ids[0]];
        if (task && reviewableRequest(d, task, d.requesting_run_id ? s.runs[d.requesting_run_id] : undefined)) {
          pending.set(d, task);
        }
      }
    }
    return pending;
  }));
  if (!requests?.size) return null;
  const fallback = t("missions.tabTitle");
  const suffixes = missionTitleIds(missions, fallback);
  return <div className="fleet-reply-shortcuts" role="group" aria-label={t("missions.decision.draftCount", { count: requests.size })}>
    {[...requests].map(([d, task]) => {
      const team = visible.get(d.mission_id)!;
      const teamName = [team.title || fallback, suffixes.get(team.id)].filter(Boolean).join(" · ");
      const work = `#${task.ordinal + 1} ${roleLabel(t, task.role)} · ${task.title}`;
      const label = `${teamName} · ${work}`;
      return <button key={d.id} type="button" data-resume-reply={d.id} title={label}
        onKeyDown={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
        onClick={() => resume(team, d)}>
        <strong>{t("missions.decision.resumeDraft")}</strong>
        <span className="fleet-reply-target"><bdi>{teamName}</bdi><bdi>{work}</bdi></span>
        <span aria-hidden="true">→</span>
      </button>;
    })}
  </div>;
}

export function FleetDecisionReview({ mission, target, close, next, openBoard, afterRequests }: {
  mission: Mission;
  target: Decision;
  close: () => void;
  next: (request: Decision) => void;
  openBoard: (id: string) => void;
  afterRequests?: JSX.Element;
}) {
  const { t } = useI18n();
  const back = useRef<HTMLButtonElement>(null);
  const focusedRequest = useRef<HTMLElement | null>(null);
  const id = mission.id;
  const drafts = useReplyDrafts(id);
  const resumeDraft = useRef(target.kind === "product" && drafts.has(target.id));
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
  const remaining = useMissionStore(useShallow(s => current ? selectOpenDecisions(s, id)
    .filter(d => d.id !== target.id && availableRequest(s, current, d)).sort(requestOrder) : []));
  // 미답변 요청을 둘러볼 때는 순서대로 순환하고, 답변을 마치면 차단 요청을 우선한다.
  const following = (!answered && remaining.find(item => requestOrder(item, target) > 0)) || remaining[0];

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
  const canNavigate = active && !offline && fresh && !sync?.dirty && !sync?.error;
  // A live update can remove the focused request, or collapse the entire list.
  useLayoutEffect(() => {
    const previous = focusedRequest.current;
    if (!previous || previous.isConnected) return;
    focusedRequest.current = null;
    if (document.activeElement !== document.body) return;
    const picker = back.current?.closest(".fleet-decision-review")?.querySelector<HTMLButtonElement>(".fleet-review-picker > button");
    (picker ?? back.current)?.focus();
  }, [remaining, canNavigate, following]);
  const [changed, setChanged] = useState(false);
  const navigate = (request: Decision) => {
    const state = useMissionStore.getState();
    const connection = useMissionConnectionStore.getState();
    if (!canNavigate || state.sync[id] !== sync || connection.status === "disconnected" || connection.reconnects !== reconnects ||
        version !== getMissionClientVersion() || state.missions[id] !== current ||
        state.decisions[request.id] !== request || !availableRequest(state, current, request)) {
      setChanged(true);
      return;
    }
    if (agentRequest(request)) next(request);
    else openBoard(request.id);
  };
  const loading = <span role="status">{t("missions.fleet.loading")}</span>;
  const backToInspector = () => {
    back.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
    close();
  };
  return <section className="fleet-decision-review" onKeyDown={event => dismissOnEscape(event, backToInspector)}
    onFocus={event => {
      focusedRequest.current = event.target.closest(".fleet-review-picker, .fleet-review-choice") ? event.target : null;
    }}
    onBlur={event => { if (event.relatedTarget) focusedRequest.current = null; }}>
    <div className="mission-fleet-toolbar">
      <button type="button" ref={back} onClick={backToInspector}>← {t("missions.fleet.inspect")}</button>
      {!offline && target.state !== "answered" && !answered && (reviewing || failed || !fresh) &&
        <button type="button" className="link" onClick={() => openBoard(target.id)}>
          {t("missions.fleet.openInBoard")} →
        </button>}
    </div>
    {canNavigate && remaining.length > 1 &&
      <RequestPicker requests={remaining} drafts={drafts} navigate={navigate} />}
    {changed && <span role="status">{t("missions.fleet.destinationChanged")}</span>}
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
        {!following && current?.open_decision_count === 0 && delivery !== "unknown" && delivery !== "rejected" && afterRequests}
      </>
      : reviewing ? <Suspense fallback={loading}>
        <DecisionPanel office mission={current} decision={decision} currentDecisionId={null}
          resumeReplyFrom={resumeDraft.current ? back : undefined}
          onJumpToCurrent={close} />
      </Suspense>
      : <span role="status">{t("missions.office.requestEnded")}</span>}
    {canNavigate && following &&
      <RequestLink key={following.id} request={following} navigate={navigate}
        draft={following.kind === "product" && drafts.has(following.id)}
        label={t(answered ? "missions.office.nextRequest" : "missions.fleet.otherRequest", { count: remaining.length })} />}
  </section>;
}
