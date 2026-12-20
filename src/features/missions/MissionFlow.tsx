import { useId, useLayoutEffect, useMemo, useRef } from "react";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "./resultI18n";
import { isInternalIntegration } from "./executionKind";
import { activePhaseLabelKey, missionStateLabelKey, roleLabel, severityLabel } from "./labels";
import type { CrewTask } from "./MissionCrew";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { flowAcceptance, flowChecks, flowReview, type FlowResultTarget } from "./flowEvidence";
import { blocksAcceptance } from "./acceptanceChecklist";
import { selectMissionRuns } from "./selectors";
import { isFinishedMissionState } from "./missionStatus";
import { ReviewReport, useReviewEvidence } from "./ReviewEvidence";

const stages = ["planning", "implementing", "integrating", "validating", "reviewing", "awaiting_acceptance"] as const;
type Stage = typeof stages[number];

// Match engine::phase_allows. A task waiting for a change review is still implementation work.
function taskStage(task: Task): Stage {
  switch (task.kind) {
    case "plan": return "planning";
    case "verify": return "validating";
    case "review": return "reviewing";
    case "integrate": return isInternalIntegration(task) ? "integrating" : "implementing";
    default: return "implementing";
  }
}

export function MissionFlow({ mission, work, byId, decisions, disconnected, focusTask, openResult, openDecision }: {
  mission: Mission;
  work: readonly CrewTask[];
  byId: ReadonlyMap<string, Task>;
  decisions: readonly Decision[];
  disconnected: boolean;
  focusTask: (id: string, anchor: string) => void;
  openDecision: (id: string) => void;
  openResult?: (target: FlowResultTarget) => void;
}) {
  const { t } = useI18n();
  const detailsId = useId();
  const current = mission.phase === "done" ? "awaiting_acceptance" : mission.phase;
  const selection = useMissionUiStore(s => s.perMission[mission.id]?.boardStage);
  const following = selection === "current";
  const expanded = following ? current : selection;
  const selectStage = (boardStage: typeof selection) => useMissionUiStore.getState().patchUi(mission.id, { boardStage });
  const stageList = useRef<HTMLOListElement>(null);
  const detailFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // A live update can replace the focused record. Leave focus elsewhere on the board untouched.
    if (!detailFocus.current || detailFocus.current.isConnected) return;
    detailFocus.current = null;
    if (document.activeElement === document.body) {
      stageList.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus();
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
  const { groups, done, total, repair } = useMemo(() => {
    const groups: Record<Stage, CrewTask[]> = {
      planning: [], implementing: [], integrating: [], validating: [], reviewing: [], awaiting_acceptance: [],
    };
    let done = 0, total = 0, repair = 0;
    for (const item of work) {
      const { task } = item;
      const stage = taskStage(task);
      groups[stage].push(item);
      if (task.state === "superseded") continue;
      if (stage === "planning") repair = Math.max(repair, task.repair_cycle);
      if (stage === "implementing") {
        total++;
        if (task.state === "succeeded") done++;
      }
    }
    return { groups, done, total, repair };
  }, [work]);

  const checks = useMemo(() => flowChecks(mission, byId, verifications), [mission, verifications, byId]);
  const review = useMemo(() => flowReview(mission, findings), [mission, findings]);
  const acceptance = useMemo(() => mission.phase === "awaiting_acceptance" && runs ? flowAcceptance({
    mission, candidate, tasks, runs, verifications, findings, decisions, reviewEvidence,
  }, acks) : null, [runs, mission, candidate, tasks, verifications, findings, decisions, acks, reviewEvidence]);
  const stalled = useMemo(() => groups[current].find(({ task, lane, status }) =>
    lane === "attention" && task.required && (task.state === "failed" || task.state === "blocked"
      || status === "missions.taskStatus.awaitingInput" || status === "missions.office.runUnconfirmed"
      || status === "missions.runState.unknown" || status === "missions.runState.interrupted")), [groups, current]);
  const checkProgress = t("missions.flow.checks", { done: checks.done, total: checks.total });

  const name = (stage: Stage) => t(`missions.flow.${stage}`);
  const pending = (stage: Stage) => {
    if (stage === current) return t(missionStateLabelKey(mission.state));
    return t("missions.flow.waiting");
  };
  const reviewing = current === "reviewing" && mission.state === "running" && !disconnected
    && groups.reviewing.some(({ status }) => status === "missions.taskStatus.running");
  const accepted = mission.state === "completed" && mission.accepted_at !== null;
  const readingReview = evidence.status === "loading";
  const reviewUnconfirmed = current === "awaiting_acceptance" && needsReview && !reviewEvidence && !readingReview && !accepted;
  const pendingCount = acceptance?.pending.length ?? 0;
  const captions: Record<Stage, string> = {
    planning: repair ? t("missions.flow.repair", { count: repair })
      : mission.plan_revision ? t("missions.flow.plan", { revision: mission.plan_revision }) : pending("planning"),
    implementing: total ? t("missions.flow.tasks", { done, total }) : pending("implementing"),
    integrating: revision !== undefined ? t("missions.flow.candidate", { revision })
      : candidateId ? t("missions.flow.created") : pending("integrating"),
    validating: !checks.total ? t("missions.flow.noChecks")
      : checks.failed ? t("missions.flow.failedChecks", { count: checks.failed }) : checkProgress,
    reviewing: review.open ? t("missions.flow.open", { count: review.open })
      : reviewing ? t("missions.phase.reviewing")
      : !needsReview ? t("missions.flow.optional")
      : readingReview ? t("missions.flow.reviewEvidence.loading")
      : reviewEvidence ? t("missions.flow.reviewed")
      : accepted || reviewUnconfirmed ? t("missions.flow.reviewUnconfirmed") : t("missions.flow.required"),
    awaiting_acceptance: accepted ? t("missions.flow.accepted")
      : acceptance ? t("missions.flow.conditions", { done: acceptance.done, total: acceptance.total })
      : t("missions.flow.manual"),
  };
  const decision = !mission.archived_at && !isFinishedMissionState(mission.state) && decisions.find(d => d.blocking);
  const running = mission.state === "running";
  const attention = running && !disconnected && stalled;
  const taskAction = !decision && !review.blocking && !checks.failed && attention;
  const warning = !!decision || !!attention || review.blocking > 0 || checks.failed > 0 || pendingCount > 0
    || reviewUnconfirmed || mission.state === "failed";
  const phaseLabel = !warning && !disconnected ? activePhaseLabelKey(mission) : null;
  const message = disconnected ? t("missions.office.unconfirmed")
    : decision ? t("missions.flow.decision")
    : !running ? t(missionStateLabelKey(mission.state))
    : current === "planning" && repair && !attention ? t("missions.flow.replanning", { count: repair })
    : review.blocking ? t("missions.flow.blockers", { count: review.blocking })
    : checks.failed ? t("missions.flow.failedChecks", { count: checks.failed })
    : attention ? t("missions.flow.attention", { status: t(attention.status) })
    : readingReview && current === "awaiting_acceptance" ? t("missions.flow.reviewEvidence.loading")
    : reviewUnconfirmed ? t("missions.flow.reviewUnconfirmed")
    : pendingCount ? t("missions.flow.remaining", { count: pendingCount })
    : current === "awaiting_acceptance" && !acceptance ? t("missions.flow.noEvidence")
    : next ? t("missions.flow.next", { stage: name(next) }) : t("missions.flow.confirm");
  const problemStage = review.blocking ? "reviewing" : checks.failed ? "validating" : null;
  const destination = current === "awaiting_acceptance" ? current
    : expanded === "reviewing" || expanded === "validating" ? expanded : problemStage ?? current;
  const target = destination === "validating" ? "verification"
    : destination === "reviewing" ? "findings" : "summary";
  return <section className="mission-flow" aria-label={t("missions.flow.title")}>
    <div className="mission-flow-header">
      <strong>{t("missions.flow.title")}</strong>
      <span role="status" aria-atomic="true" data-warning={warning || undefined}>
        {phaseLabel ? t(phaseLabel) : name(current)} · {message}
      </span>
      {decision && !disconnected && <button type="button" onClick={() => openDecision(decision.id)}>
        {t("missions.board.decide")} →
      </button>}
      {taskAction && <button type="button" data-flow-locate={`attention:${taskAction.task.id}`}
        onClick={() => focusTask(taskAction.task.id, `attention:${taskAction.task.id}`)}>
        {t("missions.crew.locate")} →
      </button>}
      {candidateId && openResult && (expanded || disconnected || (!decision && !taskAction)) && <button type="button" onClick={() => openResult(target)}>
        {t(`missions.flow.open.${target}`)} →
      </button>}
      {running && !disconnected && <button type="button" className="mission-flow-follow" aria-pressed={following}
        aria-label={t("missions.flow.follow")} title={t(following ? "missions.flow.pinHint" : "missions.flow.followHint")}
        onClick={() => selectStage(following ? current : "current")}>
        {following ? "✓ " : ""}{t("missions.flow.follow")}
      </button>}
    </div>
    <ol ref={stageList} className="mission-flow-stages">
      {stages.map((stage, i) => <li key={stage} data-phase={stage}
        data-position={i < index ? "past" : i === index ? "current" : "future"}
        data-warning={(stage === current && !!attention) || (stage === "awaiting_acceptance" && pendingCount > 0)
          || (stage === "reviewing" && (review.blocking > 0 || reviewUnconfirmed))
          || (stage === "validating" && checks.failed > 0) || undefined}>
        <button type="button" aria-current={stage === current ? "step" : undefined}
          aria-expanded={expanded === stage} aria-controls={expanded === stage ? detailsId : undefined}
          onClick={() => selectStage(expanded === stage ? undefined : stage)}>
          <span className="mission-flow-number">{i + 1}</span>
          <strong>{name(stage)}</strong>
          <small>{captions[stage]}</small>
        </button>
      </li>)}
    </ol>
    {expanded && <div key={expanded} className="mission-flow-detail" id={detailsId}
      onFocusCapture={event => { detailFocus.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) detailFocus.current = null; }}>
      <strong>{name(expanded)}</strong>{" "}
      {expanded === "reviewing" && !needsReview ? t("missions.flow.hint.skipReview") : t(`missions.flow.hint.${expanded}`)}
      {expanded === "planning" && current === "planning" && repair > 0 && problemStage &&
        <p className="mission-flow-repair">
          {t("missions.flow.repairFrom", { count: repair, stage: name(problemStage) })}{" "}
          {review.blocking ? t("missions.flow.blockers", { count: review.blocking })
            : t("missions.flow.failedChecks", { count: checks.failed })}
        </p>}
      {current === "awaiting_acceptance" && (expanded === "reviewing" || expanded === "validating") && candidateId && openResult &&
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
        <p>{t("missions.flow.findings", { total: review.total, open: review.open, blocking: review.blocking })}</p>
        {openResult && review.open > 0 && <div className="mission-flow-evidence">
          {review.records.map((finding, i) => {
            const anchor = "finding:" + finding.id;
            const location = finding.path ? finding.path + (finding.line !== null ? ":" + finding.line : "")
              : finding.requirement_id ?? t("missions.office.whole");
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
      {groups[expanded].length > 0 && <>
        <p>{t("missions.flow.history")}</p>
        <div className="mission-flow-tasks" role="group" aria-label={t("missions.crew.locate")}>
          {groups[expanded].map(({ task, status }) => <button key={task.id} type="button" data-flow-locate={task.id}
            title={t("missions.crew.locate")} onClick={() => focusTask(task.id, task.id)}>
            <span>{task.ordinal + 1} · {task.title}</span>
            {task.repair_cycle > 0 && <small>{t("missions.flow.repair", { count: task.repair_cycle })}</small>}
            {task.role && <small>{roleLabel(t, task.role)}</small>}
            <b>{t(status)}</b>
          </button>)}
        </div>
      </>}
    </div>}
  </section>;
}
