import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useOfficeTool } from "./OfficeTools";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { RequestModels, RequestPreview } from "../../features/missions/ChatRequests";
import { microsToDollars, summarizeUsage } from "../../features/missions/costs";
import { moreRequestsLabel, useReplyDrafts } from "../../features/missions/decisionAnswers";
import { fleetOfficeReturn, rememberMissionList } from "../../features/missions/entryPoints";
import { flowStages, type FlowStage } from "../../features/missions/executionKind";
import { flowChecks, flowReview } from "../../features/missions/flowEvidence";
import { FleetOutputToggle } from "../../features/missions/FleetOutputToggle";
import { fleetChatPosition, type FleetChatPosition } from "../../features/missions/fleetInbox";
import { activePhaseLabelKey, missionStateLabelKey, runtimeNames } from "../../features/missions/labels";
import { assignmentKey, type OfficeBinding } from "../../features/missions/officeAssignment";
import { useReviewEvidence } from "../../features/missions/ReviewEvidence";
import { isReturnedQuestion, requestOrder, selectMissionRuns, selectOpenDecisions, selectPriorAuthFailure } from "../../features/missions/selectors";
import { openMissionTabAndSync, useMissionStore } from "../../features/missions/store";
import { showMissionBoard, useMissionUiStore, type OfficeSeat } from "../../features/missions/uiStore";
import { UsageSummary } from "../../features/missions/UsageSummary";
import { formatElapsedTime } from "../../features/missions/viewUtils";
import { confirmPageNavigation } from "../pageRoutes";
import { ReplyIssues } from "../../features/missions/ReplyIssues";

export function useOfficeNavigation(mission: Mission | undefined, pinned?: OfficeSeat, chat?: FleetChatPosition) {
  const pinnedTaskId = pinned?.taskId;
  const [limit, setLimit] = useState(false);
  function openMission(decisionId?: string, stage?: FlowStage) {
    if (!mission || !confirmPageNavigation()) return;
    const state = useMissionStore.getState();
    const live = state.missions[mission.id];
    if (!live) return;
    let focusTaskId = pinnedTaskId;
    if (decisionId) {
      const decision = state.decisions[decisionId];
      if (!decision || !selectOpenDecisions(state, live.id).includes(decision)) return;
      focusTaskId = decision.affected_task_ids.length === 1 ? decision.affected_task_ids[0] : undefined;
    }
    if (focusTaskId && state.tasks[focusTaskId]?.mission_id !== mission.id) focusTaskId = undefined;
    const origin = fleetOfficeReturn(useWorkbenchStore.getState());
    const tabId = openMissionTabAndSync(live.id, live.title);
    if (tabId === null) {
      setLimit(true);
      return;
    }
    if (origin?.inspectedId === mission.id) rememberMissionList(tabId, origin);
    // Keep the seat for the return trip without routing the board to its chat
    // when the user asked to inspect a request or a workflow stage.
    const seat = pinned ?? (focusTaskId ? { taskId: focusTaskId } : undefined);
    const position = chat && fleetChatPosition(chat.taskId, chat);
    const source = decisionId ? "decision" : stage ? "stage" : undefined;
    showMissionBoard(live, {
      overview: true,
      expandCurrentStage: true, stage, focusTaskId: stage ? undefined : focusTaskId,
      chat: decisionId || stage ? undefined : position,
      officeReturn: seat ? { ...seat, chat: position, source } : source ? { source } : undefined,
    });
    if (decisionId) useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: decisionId });
    useWorkbenchStore.getState().closeModal();
  }
  return { limit, openMission, pinnedTaskId, chat };
}

export type StageActivity = Map<FlowStage, {
  running: number; waiting: number; scheduled: number; done: number; total: number; failed: number; repair: number;
}>;

function SeatRequestPreview({ request, task, models }: {
  request: Decision; task: Task; models?: ReadonlyMap<string, OfficeBinding>;
}) {
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const run = useMissionStore(s => request.requesting_run_id ? s.runs[request.requesting_run_id] : undefined);
  const author = run?.binding_snapshot;
  const replyId = run && isReturnedQuestion(request, task, run) ? task.binding_id : null;
  const next = replyId ? models?.get(replyId) : undefined;
  const priorAuth = useMissionStore(s => {
    if (!showOutput || !run || !next) return;
    const previous = selectPriorAuthFailure(s, task, run)?.binding_snapshot;
    return previous && previous.runtime !== next.runtime ? runtimeNames[previous.runtime] : undefined;
  });
  return <>
    {replyId && <small className="office-reply-route">
      <RequestModels cli={author ? runtimeNames[author.runtime] : undefined} authorAssignment={assignmentKey(author)}
        authorProvider={author?.provider_id} next={next ?? null} />
    </small>}
    {showOutput && <RequestPreview kind={request.kind} question={request.question_ref} priorAuth={priorAuth} />}
  </>;
}

export function MissionBrief({ children, health, mission, decisions, labels, navigation, byId, activity, seatRequests, openAtSeat, openRecord, models, reviewingId, recoverAtSeat }: {
  children?: ReactNode;
  health?: ReactNode;
  mission: Mission; decisions: readonly Decision[]; labels: Map<string, string>;
  byId: ReadonlyMap<string, Task>; activity: StageActivity;
  seatRequests: ReadonlyMap<string, readonly Decision[]>;
  models?: ReadonlyMap<string, OfficeBinding>;
  reviewingId?: string;
  openAtSeat?: (request: Decision) => void;
  recoverAtSeat?: (request: Decision) => (() => void) | undefined;
  openRecord: (taskId: string, runId: string) => void;
  navigation: ReturnType<typeof useOfficeNavigation>;
}) {
  const { t } = useI18n();
  const stages = useOfficeTool();
  const costs = useOfficeTool();
  const runs = useMissionStore(s => selectMissionRuns(s, mission.id));
  const { limit, openMission, pinnedTaskId, chat } = navigation;
  const usage = useMemo(() => summarizeUsage(runs), [runs]);
  const findings = useMissionStore(s => mission.candidate_id ? s.findings : null);
  const verifications = useMissionStore(s => mission.candidate_id ? s.verifications : null);
  const review = useMemo(() => flowReview(mission, findings ? Object.values(findings) : []), [mission, findings]);
  const checks = useMemo(() => flowChecks(mission, byId, verifications ? Object.values(verifications) : []),
    [mission, byId, verifications]);
  const current = mission.phase === "done" ? "awaiting_acceptance" : mission.phase;
  const candidate = useMissionStore(s => mission.candidate_id ? s.candidates[mission.candidate_id] : undefined);
  const tasks = useMemo(() => [...byId.values()], [byId]);
  const reviewers = activity.get("reviewing");
  const reviewActive = !!(reviewers?.running || reviewers?.waiting || reviewers?.scheduled);
  const checkReview = !review.open && !reviewActive && (current === "reviewing" || current === "awaiting_acceptance");
  // A completed reviewer may have examined a previous candidate. Use the same
  // result reference as the team monitor, without opening the report body.
  const evidence = useReviewEvidence(mission, candidate, tasks, checkReview ? runs : null);
  const accepted = mission.state === "completed" && mission.accepted_at !== null;
  const reviewPending = mission.policy.require_independent_review && checkReview && !accepted && !evidence.match &&
    evidence.status !== "loading" && (current === "awaiting_acceptance" || evidence.status !== "none");
  const reviewHint = evidence.status === "other" ? t("missions.flow.reviewEvidence.other")
    : evidence.status === "failed" ? t("missions.flow.reviewEvidence.failed") : null;
  const repair = activity.get("planning")?.repair;
  const implementation = activity.get("implementing");
  const captions: Record<FlowStage, string | null> = {
    planning: repair ? t("missions.flow.repair", { count: repair })
      : mission.plan_revision ? t("missions.flow.plan", { revision: mission.plan_revision }) : null,
    implementing: implementation ? t("missions.flow.tasks", { done: implementation.done, total: implementation.total }) : null,
    integrating: candidate ? t("missions.flow.candidate", { revision: candidate.revision })
      : mission.candidate_id ? t("missions.flow.created") : null,
    validating: checks.failed ? t("missions.flow.failedChecks", { count: checks.failed })
      : !checks.total ? t("missions.flow.noChecks")
      : mission.candidate_id ? t("missions.flow.checks", { done: checks.done, total: checks.total })
      : t("missions.flow.plannedChecks", { count: checks.total }),
    reviewing: review.open ? t("missions.flow.open", { count: review.open })
      : reviewActive ? null
      : !mission.policy.require_independent_review ? t("missions.flow.optional")
      : evidence.match && candidate ? t("missions.flow.reviewedRevision", { revision: candidate.revision })
      : evidence.status === "loading" ? t("missions.flow.reviewEvidence.loading")
      : accepted || reviewPending ? t("missions.flow.reviewUnconfirmed") : t("missions.flow.required"),
    awaiting_acceptance: accepted ? t("missions.flow.accepted")
      : mission.phase === "awaiting_acceptance" ? t("missions.flow.manual") : null,
  };
  const reported = usage.reportedRuns
    ? t("missions.cost.reported", { amount: "$" + microsToDollars(usage.observed) })
    : t("missions.cost.notReported");
  // Keep the oldest request first within each priority, without mutating store data.
  const [first, ...rest] = [...decisions].sort(requestOrder);
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    if (!rest.length) setMoreOpen(false);
  }, [rest.length]);
  const drafts = useReplyDrafts(mission.id);
  const local = useMemo(() => {
    const ids = new Set<string>();
    for (const group of seatRequests.values()) for (const input of group) ids.add(input.id);
    return ids;
  }, [seatRequests]);

  function request(d: Decision) {
    const targets = d.affected_task_ids.map(id => labels.get(id) ?? id).join(", ") || t("missions.office.whole");
    // Keep a different agent's conversation available on the return trip.
    const openHere = local.has(d.id) && (!chat || chat.taskId === d.affected_task_ids[0]) ? openAtSeat : undefined;
    const recover = !chat ? recoverAtSeat?.(d) : undefined;
    const hasReply = d.kind === "product" && drafts.has(d.id);
    // Only read visible, current seat requests. Shared decisions stay on the board.
    const preview = local.has(d.id) && d.id !== reviewingId && (d === first || moreOpen)
      ? byId.get(d.affected_task_ids[0]) : undefined;
    const retry = recover && d.options.some(option => option.id === "retry_failed_task");
    return <button key={d.id} type="button" data-blocking={d.blocking || undefined} data-retry={retry || undefined}
      onClick={() => recover ? recover() : openHere ? openHere(d) : openMission(d.id)}>
      <b>{t(d.blocking ? "missions.decision.blocking" : "missions.office.nonBlocking")}</b>
      <strong>{t(hasReply && !openHere ? "missions.decision.replyDraft" : `missions.banner.kind.${d.kind}`)}</strong>
      <span title={targets}>{targets}</span>
      {preview && <SeatRequestPreview request={d} task={preview} models={models} />}
      <span className="office-request-action">{retry && "↻ "}{t(retry ? "missions.office.retryOptions" : recover ? "missions.office.recover" : openHere ? (hasReply ? "missions.decision.resumeDraft"
        : d.kind === "approval" ? "missions.office.review" : "missions.office.answerHere")
        : "missions.workspace.board")} →</span>
    </button>;
  }

  return <section className="office-brief" aria-label={t("missions.office.overview")}>
    <button {...stages.trigger} data-tool="stages" title={t("missions.flow.title")}>
      <strong>{t(activePhaseLabelKey(mission) ?? missionStateLabelKey(mission.state))}</strong>
      {captions[current] && <span> · {captions[current]}</span>}
    </button>
    <span className="office-elapsed" title={t("missions.detail.elapsed")}>
      {formatElapsedTime(mission.active_time_ms)}
    </span>
    {health}
    <ReplyIssues missionId={mission.id} tasks={byId} open={openRecord} />
    <button {...costs.trigger} data-tool="usage" title={reported}>
      {t("missions.office.usage")}
      {usage.unknownCost > 0 && <b> · {t("missions.office.unpriced", { count: usage.unknownCost })}</b>}
    </button>
    <div {...costs.panel}>
      {costs.open && <><strong>{reported}</strong><UsageSummary runs={runs} /></>}
    </div>
    <FleetOutputToggle />
    {children}
    <button type="button" className="office-open-board" title={pinnedTaskId ? labels.get(pinnedTaskId) : t("missions.fleet.boardHint")} onClick={() => openMission()}>
      {t(chat ? "missions.office.continueOnBoard" : pinnedTaskId ? "missions.office.locateOnBoard" : "missions.workspace.board")} →
    </button>
    {limit && <p role="alert">{t("missions.tabLimit", { count: MAX_MISSION_TABS })}</p>}
    <nav {...stages.panel} className="office-tools-panel office-stages" aria-label={t("missions.flow.title")}>
      {flowStages.map((stage, index) => {
        const live = activity.get(stage);
        const name = t(`missions.flow.${stage}`);
        const failed = stage === current && stage !== "validating" ? live?.failed ?? 0 : 0;
        const warning = failed > 0 || !!live?.waiting || (stage === "validating" && checks.failed > 0)
          || (stage === "reviewing" && (!!review.blocking || reviewPending));
        const blockers = stage === "reviewing" && review.blocking ? t("missions.flow.blockers", { count: review.blocking }) : null;
        const status = [live?.running && t("missions.flow.runningTasks", { count: live.running }),
          live?.waiting && t("missions.flow.waitingTasks", { count: live.waiting }),
          live?.scheduled && t("missions.flow.scheduledTasks", { count: live.scheduled }),
          failed && t("missions.board.failedCount", { count: failed }), captions[stage]].filter(Boolean).join(" · ");
        const action = t("missions.office.openStage", { stage: name });
        const hint = stage === "reviewing" ? blockers ?? reviewHint : null;
        return <button type="button" key={stage} data-phase={stage} aria-current={stage === current ? "step" : undefined}
          data-live={!!live?.running || undefined} data-warning={warning || undefined}
          title={[action, hint].filter(Boolean).join(" · ")} aria-label={[action, status, hint].filter(Boolean).join(" · ")}
          onClick={() => openMission(undefined, stage)}>
          <span aria-hidden="true">{index + 1}</span> {name}
          {status && <small>{status}</small>}
          {blockers && <small>{blockers}</small>}
        </button>;
      })}
    </nav>
    {first && <div className="office-requests">
      {request(first)}
      {rest.length > 0 && <details open={moreOpen} onToggle={event => setMoreOpen(event.currentTarget.open)}>
        <summary>{moreRequestsLabel(t, rest, drafts)}</summary>
        <div>{rest.map(request)}</div>
      </details>}
    </div>}
  </section>;
}
