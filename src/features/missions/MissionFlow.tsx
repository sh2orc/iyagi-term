import { useId, useLayoutEffect, useMemo, useRef } from "react";
import type { Decision } from "../../generated/Decision";
import type { Finding } from "../../generated/Finding";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "./resultI18n";
import { flowStages as stages, taskStage, taskRunsInPhase, type FlowStage as Stage } from "./executionKind";
import { activePhaseLabelKey, blockedReasonLabel, compactBlockedReason, missionStateLabelKey, modelText, roleLabel, severityLabel } from "./labels";
import { runModelDisplay } from "./officeAssignment";
import { missionError } from "./errors";
import { sessionFailure, sessionResult } from "./codexSession";
import { useArtifactText } from "./viewUtils";
import { automaticWaitKey, earlierWait, editWaitText, needsModelChoice, waitsForDependency } from "./orchestrationLanes";
import { AutomaticWaitSummary, AutomaticWaitText } from "./RateLimitNotice";
import type { CrewAttentionState, CrewTask } from "./MissionCrew";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { flowAcceptance, flowChecks, flowReview, type FlowResultTarget } from "./flowEvidence";
import { blocksAcceptance } from "./acceptanceChecklist";
import { currentFailedRun, firstBlockingDecision, hasRepeatedInternalFailure, isTaskFailureDecision, matchesTaskInput, planningSetupFailureKey, selectMissionRuns, selectPrimaryRun } from "./selectors";
import { isFinishedMissionState } from "./missionStatus";
import { BoardEditWaitLinks, prerequisiteOrder, TaskContact, TaskModelAction, TaskPrerequisites, unfinishedParents, type ManageTask, type OpenBoardChat } from "./TaskPrerequisites";
import { ReviewReport, useReviewEvidence } from "./ReviewEvidence";

function findingLocation(finding: Finding) {
  return finding.path ? finding.path + (finding.line !== null ? ":" + finding.line : "") : finding.requirement_id;
}

function needsAttention({ task, lane, status }: CrewTask) {
  return task.required && lane === "attention" && (task.state === "failed" || task.state === "blocked"
    || task.state === "awaiting_review" || status === "missions.taskStatus.awaitingInput"
    || status === "missions.office.runUnconfirmed" || status === "missions.runState.unknown"
    || status === "missions.runState.interrupted");
}

function needsRecovery(item: CrewTask) {
  return item.lane === "attention" && item.status === "missions.taskStatus.failed" && !item.repairOwner;
}

function activityOrder(item: CrewTask) {
  if (item.status === "missions.taskStatus.awaitingInput") return 0;
  if (needsRecovery(item)) return 1;
  if (item.status === "missions.taskStatus.running") return 2;
  return 3;
}

function useFailureRecovery(task: Task | null, decisions: readonly Decision[]) {
  const run = useMissionStore(state => task && currentFailedRun(task, selectPrimaryRun(state, task)));
  // Prefer a decision for this attempt over older task-wide recovery prompts.
  let recovery: Decision | undefined;
  if (task) {
    for (const item of decisions) {
      if (item.state !== "open" || item.mission_id !== task.mission_id ||
        !isTaskFailureDecision(item) || !item.affected_task_ids.includes(task.id)) continue;
      if (run && item.requesting_run_id === run.id) return { run, recovery: item };
      if (!item.requesting_run_id) recovery ??= item;
    }
  }
  return { run, recovery };
}

function RecoveryAction({ task, decisions, manage, openDecision }: {
  task: Task;
  decisions: readonly Decision[];
  manage: ManageTask;
  openDecision: (id: string) => void;
}) {
  const { t } = useI18n();
  const { recovery } = useFailureRecovery(task, decisions);
  const action = t("missions.board.recoveryOptions");
  return <button key={recovery?.id ?? task.attempt_count} type="button" className="task-contact-request" data-flow-recovery={task.id}
    aria-label={action + " · " + (task.ordinal + 1) + " · " + task.title}
    onClick={event => recovery ? openDecision(recovery.id) : manage(task.id, event.currentTarget)}>
    {action} →
  </button>;
}

function waitingOn({ task, lane, editWait }: CrewTask, byId: ReadonlyMap<string, Task>) {
  if (lane !== "waiting" || editWait) return false;
  return waitsForDependency(task) || ((task.state === "planned" || task.state === "ready") &&
    task.depends_on.some(id => byId.get(id)?.state !== "succeeded"));
}

export function MissionFlow({ mission, work, byId, crewAttention, decisions, disconnected, focusTask, manage, openResult, openDecision, openChat }: {
  mission: Mission;
  work: readonly CrewTask[];
  crewAttention: CrewAttentionState;
  byId: ReadonlyMap<string, Task>;
  decisions: readonly Decision[];
  disconnected: boolean;
  focusTask: (id: string, anchor: string, parentId?: string) => void;
  manage: ManageTask;
  openDecision: (id: string) => void;
  openChat: OpenBoardChat;
  openResult?: (target: FlowResultTarget) => void;
}) {
  const { t } = useI18n();
  const { byId: workById, queue, priorities } = crewAttention;
  const detailsId = useId();
  const current = mission.phase === "done" ? "awaiting_acceptance" : mission.phase;
  const selection = useMissionUiStore(s => s.perMission[mission.id]?.boardStage);
  const following = selection === "current";
  const expanded = following ? current : selection;
  const selectStage = (boardStage: typeof selection) => useMissionUiStore.getState().patchUi(mission.id, { boardStage });
  const stageList = useRef<HTMLOListElement>(null);
  const focusStage = useMissionUiStore(s => s.perMission[mission.id]?.focusBoardStage);
  useLayoutEffect(() => {
    if (!focusStage) return;
    useMissionUiStore.getState().patchUi(mission.id, { focusBoardStage: undefined });
    if (focusStage !== expanded) return;
    const button = stageList.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]');
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: "start", inline: "nearest" });
  }, [mission.id, focusStage, expanded]);
  const goToStage = (stage: Stage) => {
    selectStage(stage);
    stageList.current?.querySelector<HTMLButtonElement>(`[data-phase="${stage}"] button`)?.focus();
  };
  const detailFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // A live update can replace the focused record. Leave focus elsewhere on the board untouched.
    if (!detailFocus.current || detailFocus.current.isConnected) return;
    detailFocus.current = null;
    if (document.activeElement === document.body) {
      (stageList.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
        ?? stageList.current?.querySelector<HTMLButtonElement>('[aria-current="step"]'))?.focus();
    }
  });
  const index = stages.indexOf(current);
  const needsReview = mission.policy.require_independent_review;
  const next = current === "validating" && !needsReview ? "awaiting_acceptance" : stages[index + 1];
  const candidateId = mission.candidate_id;
  const candidate = useMissionStore(s => candidateId ? s.candidates[candidateId] : undefined);
  const revision = candidate?.revision;
  const runs = useMissionStore(s => candidate && (current === "awaiting_acceptance" || current === "reviewing" || expanded === "reviewing")
    ? selectMissionRuns(s, mission.id) : null);
  const tasks = useMemo(() => [...byId.values()], [byId]);
  const evidence = useReviewEvidence(mission, candidate, tasks, runs);
  const reviewEvidence = evidence.match;
  const findingStore = useMissionStore(s => candidateId ? s.findings : null);
  const verificationStore = useMissionStore(s => candidateId ? s.verifications : null);
  const findings = useMemo(() => findingStore ? Object.values(findingStore).filter(f => f.candidate_id === candidateId) : [],
    [findingStore, candidateId]);
  // Preserve snapshot order for the acceptance checklist's first passing verification.
  const verifications = useMemo(() => verificationStore ? Object.values(verificationStore).filter(v => v.candidate_id === candidateId) : [],
    [verificationStore, candidateId]);
  const acks = useMissionUiStore(s => s.perMission[mission.id]?.resultAcks);
  const { groups, done, total, repair, live, executing, failedCount, scheduled, earliest } = useMemo(() => {
    const groups: Record<Stage, CrewTask[]> = {
      planning: [], implementing: [], integrating: [], validating: [], reviewing: [], awaiting_acceptance: [],
    };
    const live = new Map<Stage, { running: number; waiting: number }>();
    const scheduled = new Map<Stage, { first: Task; count: number }>();
    let earliest: Task | undefined;
    let done = 0, total = 0, repair = 0, executing = 0, failedCount = 0;
    for (const item of work) {
      const { task } = item;
      const stage = taskStage(task);
      groups[stage].push(item);
      if (task.state === "superseded") continue;
      if (stage === mission.phase && needsRecovery(item)) failedCount++;
      if (item.lane === "waiting" && automaticWaitKey(task) && taskRunsInPhase(task, mission)) {
        const previous = scheduled.get(stage);
        scheduled.set(stage, { first: earlierWait(previous?.first, task), count: (previous?.count ?? 0) + 1 });
        earliest = earlierWait(earliest, task);
      }
      // A Lead can repair the plan alongside independent workers. An approval
      // waiting on the user occupies a slot but isn't executing.
      if (item.status === "missions.taskStatus.running" || item.status === "missions.taskStatus.awaitingInput") {
        const stats = live.get(stage) ?? { running: 0, waiting: 0 };
        if (item.status === "missions.taskStatus.running") {
          stats.running++;
          executing++;
        } else stats.waiting++;
        live.set(stage, stats);
      }
      if (stage === "planning") repair = Math.max(repair, task.repair_cycle);
      if (stage === "implementing") {
        total++;
        if (task.state === "succeeded") done++;
      }
    }
    return { groups, done, total, repair, live, executing, failedCount, scheduled, earliest };
  }, [work, mission]);

  const checks = useMemo(() => flowChecks(mission, byId, verifications), [mission, verifications, byId]);
  const review = useMemo(() => flowReview(mission, findings), [mission, findings]);
  const acceptance = useMemo(() => mission.phase === "awaiting_acceptance" && runs ? flowAcceptance({
    mission, candidate, tasks, runs, verifications, findings, decisions, reviewEvidence,
  }, acks) : null, [runs, mission, candidate, tasks, verifications, findings, decisions, acks, reviewEvidence]);
  const running = mission.state === "running";
  const active = running && !disconnected;
  // The engine also checks required work outside the review stage before acceptance.
  const reviewed = active && current === "reviewing" && !!candidateId && (!needsReview || !!reviewEvidence);
  const remaining = useMemo(() => reviewed ? work.filter(({ task }) =>
    task.required && task.state !== "succeeded" && task.state !== "superseded") : [], [reviewed, work]);
  const stageWork = useMemo(() => {
    if (!expanded) return [];
    const items = expanded === "awaiting_acceptance" ? remaining : groups[expanded];
    if (!active || items.length < 2) return items;
    const rank = (item: CrewTask) => priorities.get(item.task.id) ?? (queue.length + activityOrder(item));
    return [...items].sort((a, b) => rank(a) - rank(b));
  }, [active, expanded, groups, remaining, priorities, queue.length]);
  // Cancelling a required task prevents the engine from advancing, even in another phase.
  const cancelled = useMemo(() => work.find(({ task }) => task.required && task.state === "cancelled"), [work]);
  const repairLead = groups.planning.find(item => item.repairSources?.length);
  const stalled = useMemo(() => {
    // A question from the active repair plan takes priority over the failure it owns.
    const needsInput = (item: CrewTask) => item.status === "missions.taskStatus.awaitingInput" && needsAttention(item);
    const lead = current === "implementing" ? groups.planning.find(needsInput) : undefined;
    // Only rank required work relevant to this phase. A downstream dependency
    // error omitted from Check first must not hide the action on its parent.
    const first = (items: readonly CrewTask[], matches: (item: CrewTask) => boolean) => {
      let best: CrewTask | undefined;
      for (const item of items) {
        if (!matches(item)) continue;
        if (!best || (priorities.get(item.task.id) ?? Infinity) < (priorities.get(best.task.id) ?? Infinity)) best = item;
      }
      return best;
    };
    return lead ?? first(groups[current], needsInput) ?? first(remaining, needsInput)
      ?? (repairLead && needsAttention(repairLead) ? repairLead : undefined)
      ?? first(groups[current], needsAttention) ?? first(remaining, needsAttention)
      ?? cancelled;
  }, [groups, current, remaining, cancelled, repairLead, priorities]);
  const checkProgress = t("missions.flow.checks", { done: checks.done, total: checks.total });
  const dependent = useMemo(() => groups[current].filter(item => waitingOn(item, byId)).length, [groups, current, byId]);
  const name = (stage: Stage) => t(`missions.flow.${stage}`);
  const pending = (stage: Stage) => {
    if (stage === current && disconnected) return t("missions.office.unconfirmed");
    if (stage === current && !running) return t(missionStateLabelKey(mission.state));
    if (stage === current && live.has(stage)) return null;
    const preparing = groups[stage].find(item => item.status === "missions.taskStatus.starting" || item.task.state === "ready");
    if (stage === current && preparing) return t(preparing.status);
    return t("missions.flow.waiting");
  };
  const reviewing = current === "reviewing" && active && !!live.get("reviewing")?.running;
  const beforeReview = active && needsReview && index < stages.indexOf("reviewing");
  // A repair plan can run alongside workers. Include both, even when the card lanes
  // are filtered. The review stage keeps its own history separate from these tasks.
  const prerequisites = useMemo(() => {
    if (!beforeReview) return [];
    const failedChecks = new Set(checks.records.map(record => record.task_id));
    const items = work.filter(({ task, status, repairOwner }) => {
      if (repairOwner) return false;
      if (task.kind === "review" || task.state === "superseded" || task.state === "succeeded") return false;
      if (task.state === "cancelled") return task.required || status === "missions.runState.stopping";
      if (!taskRunsInPhase(task, mission)) return false;
      if (task.state !== "failed") return true;
      return task.kind === "verify" ? failedChecks.has(task.id) : task.required;
    });
    return expanded === "reviewing" ? items.sort((a, b) => prerequisiteOrder(a) - prerequisiteOrder(b)) : items;
  }, [beforeReview, work, mission, checks.records, expanded]);
  const reviewWait = !beforeReview ? null
    : current === "validating" && checks.failed ? t("missions.flow.failedChecks", { count: checks.failed })
    : current === "validating" && checks.done < checks.total
      ? t("missions.flow.beforeReview", { count: checks.total - checks.done })
    : current === "validating" && prerequisites.some(({ task }) => task.kind === "verify" && task.state !== "cancelled")
      ? t("missions.flow.waitChecks")
    : prerequisites.length ? t("missions.flow.beforeReviewTasks", { count: prerequisites.length })
    : current === "planning" ? t("missions.flow.waitPlan")
    : current === "implementing" || current === "integrating" ? t("missions.flow.waitIntegration") : null;
  const accepted = mission.state === "completed" && mission.accepted_at !== null;
  const readingReview = evidence.status === "loading";
  const reviewUnconfirmed = needsReview && !reviewEvidence && !readingReview && !accepted &&
    (current === "awaiting_acceptance" || (current === "reviewing" && active && !reviewing &&
      (evidence.status === "other" || evidence.status === "failed")));
  const pendingCount = acceptance?.pending.length ?? 0;
  const requiredLeft = remaining.length ? t("missions.flow.requiredLeft", { count: remaining.length }) : null;
  const captions: Record<Stage, string | null> = {
    planning: repair ? t("missions.flow.repair", { count: repair })
      : mission.plan_revision ? t("missions.flow.plan", { revision: mission.plan_revision }) : pending("planning"),
    implementing: total ? t("missions.flow.tasks", { done, total }) : pending("implementing"),
    integrating: revision !== undefined ? t("missions.flow.candidate", { revision })
      : candidateId ? t("missions.flow.created") : pending("integrating"),
    validating: !checks.total ? t("missions.flow.noChecks")
      : checks.failed ? t("missions.flow.failedChecks", { count: checks.failed }) : checkProgress,
    reviewing: review.open ? t("missions.flow.open", { count: review.open })
      : active && live.has("reviewing") ? null
      : current === "reviewing" && active && stalled?.task.kind === "review" ? t(stalled.status)
      : !needsReview ? t("missions.flow.optional")
      : reviewWait ? reviewWait
      : readingReview ? t("missions.flow.reviewEvidence.loading")
      : reviewEvidence ? t("missions.flow.reviewed")
      : accepted || reviewUnconfirmed ? t("missions.flow.reviewUnconfirmed") : t("missions.flow.required"),
    awaiting_acceptance: accepted ? t("missions.flow.accepted")
      : requiredLeft ? t("missions.flow.pendingTasks", { count: remaining.length })
      : acceptance ? t("missions.flow.conditions", { done: acceptance.done, total: acceptance.total })
      : t("missions.flow.manual"),
  };
  const attention = active && stalled;
  const allowRequests = !mission.archived_at && !isFinishedMissionState(mission.state);
  const decision = useMemo(() => allowRequests && firstBlockingDecision(mission.id, decisions, id => byId.get(id)),
    [allowRequests, decisions, mission.id, byId]);
  const taskAction = !decision && !review.blocking && !checks.failed && (attention || remaining[0]);
  // With parallel failures the blocking request can belong to a later task.
  const recoveryTarget = !decision ? stalled : isTaskFailureDecision(decision)
    ? workById.get(decision.affected_task_ids[0]) : undefined;
  const failed = active && !review.blocking && !checks.failed && recoveryTarget && needsRecovery(recoveryTarget)
    ? recoveryTarget.task : null;
  const { run: failedRun, recovery } = useFailureRecovery(failed, decisions);
  const question = allowRequests && taskAction && taskAction.status === "missions.taskStatus.awaitingInput" &&
    taskAction.decision && matchesTaskInput(taskAction.task, taskAction.decision) ? taskAction.decision : null;
  const actionTask = disconnected ? null : failed ?? (decision
    ? decision.affected_task_ids.length === 1 ? byId.get(decision.affected_task_ids[0]) : null
    : taskAction ? taskAction.task : null);
  const priority = actionTask ? priorities.get(actionTask.id) : undefined;
  const entry = priority === undefined ? undefined : queue[priority];
  const actionImpact = entry && (!decision || entry.decision?.id === decision.id) ? entry : null;
  const warning = !!decision || !!attention || review.blocking > 0 || checks.failed > 0 || pendingCount > 0
    || reviewUnconfirmed || mission.state === "failed";
  // Keep approvals, failures and review findings actionable while other agents wait.
  const scheduledTask = active && !warning && !requiredLeft && !mission.archived_at ? earliest : undefined;
  const repairDecision = decision && decision.kind === "plan" && repairLead && decision.affected_task_ids.includes(repairLead.task.id);
  const request = !failed && !disconnected && (decision || question);
  const requestLabel = request && t(repairDecision ? "missions.requiredRepair.review"
    : request.kind === "approval" ? "missions.talk.reviewApproval"
    : actionTask && matchesTaskInput(actionTask, request) ? "missions.talk.answer" : "missions.board.decide");
  const showRepair = active && !warning && !requiredLeft && !scheduledTask && repairLead;
  const progress = active && [
    executing > 1 && t("missions.flow.parallel", { count: executing }),
    executing === 1 && (stalled || scheduledTask) && t("missions.flow.stillRunning"),
    dependent > 0 && !actionImpact?.impact && t("missions.flow.dependencies", { count: dependent }),
  ].filter(Boolean).join(" · ");
  const phaseLabel = !warning && !scheduledTask && !disconnected ? activePhaseLabelKey(mission) : null;
  const statusText = ({ task, status, repairOwner, editWait }: CrewTask) =>
    editWait ? editWaitText(t, editWait)
    : task.state === "blocked" && !repairOwner ? compactBlockedReason(t, task.blocked_code) : t(status);
  const planSetupFailure = failed && planningSetupFailureKey(failed, failedRun);
  const diagnostic = useArtifactText(!disconnected && !planSetupFailure ? sessionResult(failedRun) : null);
  const failureReason = planSetupFailure
    ? t(planSetupFailure, { missionId: mission.id, path: mission.repository_path, commit: mission.base_oid.slice(0, 12) })
    : sessionFailure(t, diagnostic.text, failedRun?.binding_snapshot?.effort);
  const repeatedInternal = useMissionStore(state =>
    !planSetupFailure && !!failed && hasRepeatedInternalFailure(state, failed, failedRun));
  const failedModel = runModelDisplay(failedRun);
  const message = disconnected ? t("missions.office.unconfirmed")
    : failed ? [roleLabel(t, failed.role), failedRun && t("missions.team.attempt", { n: failedRun.attempt }),
        failedModel.model && t(failedModel.labelKey), modelText(failedModel.binding, failedModel.model),
        failureReason ?? (repeatedInternal ? t("missions.detail.repeatedInternal")
          : failedRun?.failure_code === "INTERNAL" ? t("missions.detail.internalFailure")
          : failedRun?.failure_code ? missionError(t, { code: failedRun.failure_code, message: "" }).message
          : t("missions.taskStatus.failed"))].filter(Boolean).join(" · ")
    : repairDecision ? t("missions.requiredRepair.applyPending")
    : decision ? t("missions.flow.decision")
    : !running ? t(missionStateLabelKey(mission.state))
    : scheduledTask ? <AutomaticWaitSummary task={scheduledTask} />
    : showRepair ? t("missions.requiredRepair.summary", {
        count: showRepair.repairSources?.length ?? 0, cycle: showRepair.task.repair_cycle,
        status: statusText(showRepair),
      })
    : current === "planning" && repair && !attention ? t("missions.flow.replanning", { count: repair })
    : review.blocking ? t("missions.flow.blockers", { count: review.blocking })
    : checks.failed ? t("missions.flow.failedChecks", { count: checks.failed })
    : attention && needsModelChoice(mission, attention)
      ? `${roleLabel(t, attention.task.role)} · ${statusText(attention)}`
    : attention ? t("missions.flow.attention", { status: statusText(attention) })
    : requiredLeft ? requiredLeft
    : readingReview && (current === "awaiting_acceptance" || current === "reviewing") ? t("missions.flow.reviewEvidence.loading")
    : reviewUnconfirmed ? t("missions.flow.reviewUnconfirmed")
    : current === "reviewing" && needsReview && !reviewEvidence && !reviewing ? t("missions.flow.required")
    : pendingCount ? t("missions.flow.remaining", { count: pendingCount })
    : current === "awaiting_acceptance" && !acceptance ? t("missions.flow.noEvidence")
    : next ? t("missions.flow.next", { stage: name(next) }) : t("missions.flow.confirm");
  const problemStage = review.blocking ? "reviewing" : checks.failed ? "validating" : null;
  const showReviewNotice = !expanded && current === "reviewing" && reviewUnconfirmed &&
    !decision && !taskAction && !problemStage;
  const destination = current === "awaiting_acceptance" ? current
    : expanded === "reviewing" || expanded === "validating" ? expanded : problemStage ?? current;
  const hasReviewResults = !!reviewEvidence || review.total > 0;
  const target = destination === "reviewing" && hasReviewResults ? "findings"
    : destination === "validating" || (destination === "reviewing" && current === "validating") ? "verification" : "summary";
  // While collapsed, follow the same priority as the warning. An explicitly
  // opened stage keeps its section link and its own individual evidence links.
  const blocker = review.records.find(blocksAcceptance);
  const failure = checks.records[0];
  const condition = reviewUnconfirmed ? acceptance?.pending.find(item => item.category === "review")
    : acceptance?.pending.find(item => item.category !== "review" || !readingReview);
  const shortcut = !expanded && running && !disconnected && !decision && candidateId && (
    blocker ? {
      section: "findings" as const, anchor: "finding:" + blocker.id,
      action: t("missions.flow.viewEvidence"), detail: findingLocation(blocker) ?? severityLabel(t, blocker.severity),
    } : failure ? {
      section: "verification" as const, anchor: "verification:" + failure.id,
      action: t("missions.flow.viewCheck"), detail: byId.get(failure.task_id)?.title,
    } : condition ? {
      section: "checklist" as const, anchor: "checklist:" + condition.category,
      action: t("missions.flow.viewCondition"), detail: t(`missions.result.check.${condition.category}`),
    } : null
  );
  const contact = { mission, decisions, disconnected, openDecision, openChat, manage };
  const taskRows = (items: readonly CrewTask[], groupLabel: string) => (
    <div className="mission-flow-tasks" role="group" aria-label={groupLabel}>
      {items.map(item => {
        const { task, status } = item;
        const autoWait = active && item.lane === "waiting" && automaticWaitKey(task) && taskRunsInPhase(task, mission);
        const failedDependency = task.state === "blocked" && task.blocked_code === "dependency_failed";
        return <div className="mission-flow-task" key={task.id}
          data-running={(active && status === "missions.taskStatus.running") || undefined}>
          <button type="button" data-flow-locate={task.id}
            title={t("missions.crew.locate")} onClick={() => focusTask(task.id, task.id)}>
            <span>{task.ordinal + 1} · {task.title}</span>
            {task.repair_cycle > 0 && <small>{t("missions.flow.repair", { count: task.repair_cycle })}</small>}
            {task.role && <small>{roleLabel(t, task.role)}</small>}
            <b>{autoWait ? <AutomaticWaitText task={task} /> : statusText(item)}</b>
          </button>
          {autoWait && !mission.archived_at &&
            <button type="button" data-flow-manage={task.id} aria-label={t("missions.board.manage") + " · " + task.title}
              onClick={event => manage(task.id, event.currentTarget)}>{t("missions.board.manage")}</button>}
          {active && allowRequests && needsRecovery(item) && taskStage(task) === current &&
            <RecoveryAction {...contact} task={task} />}
          {!autoWait && <TaskModelAction {...contact} item={item} />}
          <TaskContact {...contact} item={item} />
          {item.editWait && <BoardEditWaitLinks {...contact} source="flow" waitingId={task.id} wait={item.editWait}
            locate={id => focusTask(id, task.id, id)} />}
          {(failedDependency || waitingOn(item, byId)) &&
            <TaskPrerequisites {...contact} source="flow" task={task} parents={unfinishedParents(task, workById)}
              locate={(id, anchor) => focusTask(id, anchor, id)} />}
        </div>;
      })}
    </div>
  );
  return <section className="mission-flow" aria-label={t("missions.flow.title")}>
    <div className="mission-flow-header"
      onFocusCapture={event => { detailFocus.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) detailFocus.current = null; }}>
      <strong>{t("missions.flow.title")}</strong>
      <span role="status" aria-atomic="true" data-warning={warning || undefined}>
        {phaseLabel ? t(phaseLabel) : name(current)} · {progress && <>{progress} · </>}
        {actionTask && <><bdi className="mission-flow-task-title" title={actionTask.title}>#{actionTask.ordinal + 1} {actionTask.title}</bdi> · </>}
        {message}
        {actionImpact && actionImpact.impact > actionImpact.edits &&
          " · " + t("missions.office.impact", { count: actionImpact.impact - actionImpact.edits })}
        {actionImpact && actionImpact.edits > 0 && " · " + t("missions.crew.editImpact", { count: actionImpact.edits })}
      </span>
      {scheduledTask && <button key={scheduledTask.id} type="button" data-flow-wait={scheduledTask.id}
        aria-label={t("missions.board.manage") + " · " + scheduledTask.title}
        onClick={event => manage(scheduledTask.id, event.currentTarget)}>
        {t("missions.board.manage")} →
      </button>}
      {showRepair && <button key={"repair:" + showRepair.task.id} type="button" data-flow-locate={"repair:" + showRepair.task.id}
        onClick={() => focusTask(showRepair.task.id, "repair:" + showRepair.task.id)}>
        {t("missions.requiredRepair.view")} →
      </button>}
      {failed && <button key={`recovery-${failed.id}-${failed.attempt_count}-${recovery?.id ?? ""}`}
        type="button" className="primary" data-flow-recovery={failed.id} title={failed.title}
        aria-label={t("missions.board.recoveryOptions") + " · #" + (failed.ordinal + 1) + " · " + failed.title}
        onClick={event => recovery ? openDecision(recovery.id) : manage(failed.id, event.currentTarget)}>
        {t("missions.board.recoveryOptions")} →
      </button>}
      {request && <button key={request.id} type="button" onClick={() => openDecision(request.id)}
        aria-label={actionTask ? requestLabel + " · #" + (actionTask.ordinal + 1) + " · " + actionTask.title : undefined}>
        {requestLabel} →
      </button>}
      {!failed && !request && taskAction && (needsModelChoice(mission, taskAction)
        ? <TaskModelAction key={taskAction.task.id} {...contact} item={taskAction} />
        : <button key={taskAction.task.id} type="button" data-flow-locate={`attention:${taskAction.task.id}`} title={taskAction.task.title}
          aria-label={t("missions.crew.locate") + " · #" + (taskAction.task.ordinal + 1) + " · " + taskAction.task.title}
          onClick={() => focusTask(taskAction.task.id, `attention:${taskAction.task.id}`)}>
          {t("missions.crew.locate")} →
        </button>)}
      {showReviewNotice ? <button type="button" onClick={() => goToStage("reviewing")}>
        {t("missions.flow.locateReview")} →
      </button> : candidateId && openResult && (expanded || disconnected || (!decision && !taskAction && !scheduledTask && !showRepair)) && (shortcut ?
        <button key={candidateId + ":" + shortcut.anchor} type="button" data-flow-link={shortcut.anchor}
          className="mission-flow-shortcut" title={shortcut.detail}
          onClick={() => openResult({ section: shortcut.section, candidateId, anchor: shortcut.anchor })}>
          {shortcut.detail && <bdi>{shortcut.detail}</bdi>} <span>{shortcut.action} →</span>
        </button> : <button type="button" onClick={() => openResult(target)}>
        {t(`missions.flow.open.${target}`)} →
      </button>)}
      {running && !disconnected && <button type="button" className="mission-flow-follow" aria-pressed={following}
        aria-label={t("missions.flow.follow")} title={t(following ? "missions.flow.pinHint" : "missions.flow.followHint")}
        onClick={() => selectStage(following ? current : "current")}>
        {following ? "✓ " : ""}{t("missions.flow.follow")}
      </button>}
    </div>
    <ol ref={stageList} className="mission-flow-stages">
      {stages.map((stage, i) => {
        const stats = active ? live.get(stage) : undefined;
        const wait = active ? scheduled.get(stage) : undefined;
        const problem = attention && taskStage(attention.task) === stage ? attention : null;
        const failures = active && stage === current ? failedCount : 0;
        const showWait = wait && !stats && !problem && !failures && stage !== "implementing" &&
          !(stage === "validating" && checks.total) && !(stage === "reviewing" && review.open)
          ? wait.first : null;
        const caption = stage === "validating" && checks.failed ? captions.validating
          : !stats && failures > 1 ? t("missions.flow.failedTasks", { count: failures })
          : !stats && failures ? t("missions.taskStatus.failed")
          : !stats && problem && stage === "planning" ? statusText(problem)
          : showWait ? blockedReasonLabel(t, showWait.blocked_code) : captions[stage];
        return <li key={stage} data-phase={stage} data-live={!!stats?.running || undefined}
          data-position={i < index ? "past" : i === index ? "current" : "future"}
          data-warning={!!stats?.waiting || !!problem || failures > 0
            || (stage === "awaiting_acceptance" && pendingCount > 0)
            || (stage === "reviewing" && (review.blocking > 0 || reviewUnconfirmed))
            || (stage === "validating" && checks.failed > 0) || undefined}>
          <button type="button" aria-current={stage === current ? "step" : undefined}
            aria-expanded={expanded === stage} aria-controls={expanded === stage ? detailsId : undefined}
            onClick={() => selectStage(expanded === stage ? undefined : stage)}>
            <span className="mission-flow-number">{i + 1}</span>
            <strong>{name(stage)}</strong>
            {caption && <small>{caption}</small>}
            {(stats || (wait && (!showWait || wait.count > 1))) && <span className="mission-flow-live">
              {stats && stats.running > 0 && <b>{t("missions.flow.runningTasks", { count: stats.running })}</b>}
              {stats && stats.waiting > 0 && <b data-waiting>{t("missions.flow.waitingTasks", { count: stats.waiting })}</b>}
              {stats && failures > 0 && <b data-waiting>{t("missions.flow.failedTasks", { count: failures })}</b>}
              {wait && <b>{t("missions.flow.scheduled", { count: wait.count })}</b>}
            </span>}
          </button>
        </li>;
      })}
    </ol>
    {expanded && <div key={expanded} className="mission-flow-detail" id={detailsId}
      onFocusCapture={event => { detailFocus.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) detailFocus.current = null; }}>
      <strong>{name(expanded)}</strong>{" "}
      {expanded === "reviewing" && !needsReview ? t("missions.flow.hint.skipReview") : t(`missions.flow.hint.${expanded}`)}
      {expanded === "reviewing" && reviewWait && <div className="mission-flow-prerequisites">
        <p>
          <strong>{reviewWait}</strong>
          {current !== "validating" && checks.total > 0 && <> · {t("missions.flow.plannedChecks", { count: checks.total })}</>}
          {" "}<button type="button" className="link" onClick={() => goToStage(current)}>
            {current === "validating" ? t("missions.flow.locateChecks") : t("missions.flow.showStage", { stage: name(current) })} →
          </button>
        </p>
        {prerequisites.length > 0 && taskRows(prerequisites, t("missions.flow.prerequisites"))}
      </div>}
      {expanded === "planning" && current === "planning" && repair > 0 && problemStage &&
        <p className="mission-flow-repair">
          {t("missions.flow.repairFrom", { count: repair, stage: name(problemStage) })}{" "}
          {review.blocking ? t("missions.flow.blockers", { count: review.blocking })
            : t("missions.flow.failedChecks", { count: checks.failed })}
        </p>}
      {current === "awaiting_acceptance" && ((expanded === "reviewing" && hasReviewResults) || expanded === "validating") && candidateId && openResult &&
        <button type="button" className="link" onClick={() => openResult(expanded === "reviewing" ? "findings" : "verification")}>
          {t(expanded === "reviewing" ? "missions.flow.open.findings" : "missions.flow.open.verification")} →
        </button>}
      {expanded === "awaiting_acceptance" && candidateId && acceptance && pendingCount > 0 && <>
        {evidence.status === "failed" && <ReviewReport key={candidateId} review={evidence} />}
        <p>{t("missions.flow.remaining", { count: pendingCount })}</p>
        <div className="mission-flow-evidence">
          {acceptance.pending.map(({ category }) => {
            if (category === "review" && readingReview) return <p key={category}>{t("missions.flow.reviewEvidence.loading")}</p>;
            const anchor = "checklist:" + category;
            return <button type="button" key={category} data-flow-link={anchor} disabled={!openResult}
              onClick={() => openResult?.({ section: "checklist", candidateId, anchor })}>
              <b>{t("missions.result.checkUnmet")}</b>
              <bdi>{t(`missions.result.check.${category}`)}</bdi>
              <span>{t("missions.flow.viewCondition")} →</span>
            </button>;
          })}
        </div>
      </>}
      {expanded === "reviewing" && candidateId && <>
        <ReviewReport key={candidateId} review={evidence} />
        {hasReviewResults && <p>{t("missions.flow.findings", { total: review.total, open: review.open, blocking: review.blocking })}</p>}
        {openResult && review.open > 0 && <div className="mission-flow-evidence">
          {review.records.map((finding, i) => {
            const anchor = "finding:" + finding.id;
            const location = findingLocation(finding) ?? t("missions.office.whole");
            return <button type="button" key={anchor} data-flow-link={anchor} data-blocking={blocksAcceptance(finding) || undefined}
              onClick={() => openResult({ section: "findings", candidateId, anchor })}>
              <b>{i + 1} · {severityLabel(t, finding.severity)}</b>
              <bdi>{location}</bdi>
              <span>{t("missions.flow.viewEvidence")} →</span>
            </button>;
          })}
        </div>}
      </>}
      {expanded === "validating" && checks.total > 0 && <>
        <p>{checkProgress}</p>
        {openResult && candidateId && checks.failed > 0 && <div className="mission-flow-evidence">
          {checks.records.map(record => {
            const anchor = "verification:" + record.id;
            return <button type="button" key={anchor} data-flow-link={anchor} data-blocking
              onClick={() => openResult({ section: "verification", candidateId, anchor })}>
              <b>{t("missions.verification.failed")}</b>
              <bdi>{byId.get(record.task_id)?.title || record.task_id}</bdi>
              <span>{t("missions.flow.viewCheck")} →</span>
            </button>;
          })}
        </div>}
      </>}
      {stageWork.length > 0 && <>
        <p>{expanded === "awaiting_acceptance" ? requiredLeft : t("missions.flow.history")}</p>
        {taskRows(stageWork, t("missions.crew.locate"))}
      </>}
    </div>}
  </section>;
}
