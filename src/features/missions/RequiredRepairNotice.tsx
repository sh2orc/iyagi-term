import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useMissionStore, type MissionStoreState } from "./store";
import { StatusNotice } from "./StatusNotice";
import { selectOpenDecisions, selectPrimaryRun, selectRepairOwners, taskInputs } from "./selectors";

export function requiredRepairOwner(s: Pick<MissionStoreState, "tasks" | "runs">, task: Task): Task | null {
  if (task.state !== "failed") return null;
  const latest = Object.values(s.runs).filter(r => r.task_id === task.id && r.mission_id === task.mission_id).sort((a, b) => b.attempt - a.attempt)[0];
  if (!latest) return null;
  return Object.values(s.tasks).find(candidate => candidate.mission_id === task.mission_id
    && candidate.kind === "plan" && candidate.role === "lead"
    && !["cancelled", "superseded"].includes(candidate.state)
    && candidate.failure_repair_run_ids?.includes(latest.id)) ?? null;
}

export function RequiredRepairNotice({ mission, task, plan, sources, onSelectTask, onOpenQuestion }: {
  mission: Mission;
  task: Task;
  plan?: Task | null;
  sources?: readonly Task[];
  onSelectTask?: (task: Task) => void;
  onOpenQuestion?: (id: string) => void;
}): JSX.Element | null {
  const { t } = useI18n();
  const repair = useMissionStore(s => {
    if (plan !== undefined) return plan;
    if (!task.failure_repair_run_ids?.length && task.state !== "failed") return null;
    const owners = selectRepairOwners(s, task.mission_id);
    if (task.kind !== "plan") return owners.get(task.id);
    for (const plan of owners.values()) if (plan.id === task.id) return task;
    return null;
  });
  const review = useMissionStore(s => {
    if (!onOpenQuestion || !repair) return;
    const run = selectPrimaryRun(s, repair);
    // RunDetail already shows the question on the Lead itself. From a related
    // task only offer a shortcut to a request from this exact attempt.
    if (repair.state !== "succeeded") {
      if (task.id === repair.id || !run || run.mission_id !== mission.id || run.task_id !== repair.id ||
          run.attempt !== repair.attempt_count) return;
      const live = repair.active_run_id === run.id && (run.state === "running" || run.state === "awaiting_input");
      const returned = repair.state === "awaiting_input" && !repair.active_run_id && run.state === "succeeded";
      if (live || returned) return taskInputs(repair, selectOpenDecisions(s, mission.id), run.id)[0];
      return;
    }
    return selectOpenDecisions(s, mission.id).find(d => d.kind === "plan" && d.affected_task_ids.includes(repair.id)
      && (!d.requesting_run_id || (run?.id === d.requesting_run_id && run.task_id === repair.id &&
        run.mission_id === mission.id && run.state === "succeeded" && run.attempt === repair.attempt_count)));
  });
  if (!repair || repair.kind !== "plan" || repair.role !== "lead"
    || repair.mission_id !== mission.id || ["cancelled", "superseded"].includes(repair.state)
    || ["completed", "cancelled", "failed"].includes(mission.state)) return null;
  const params = { cycle: repair.repair_cycle, limit: mission.policy.max_repair_cycles };
  const stopped = repair.state === "failed";
  const pending = repair.state === "succeeded";
  return (
    <StatusNotice
      testId="required-repair-notice"
      line={review && review.kind !== "plan" ? t("missions.requiredRepair.needsInput")
        : pending ? t("missions.requiredRepair.applyPending")
        : t(stopped ? "missions.notice.requiredRepairStopped" : "missions.notice.requiredRepairWorking", params)}
      actions={review && onOpenQuestion ? <button type="button" className="primary" data-review-plan={repair.id}
        onClick={() => onOpenQuestion(review.id)}>{t(review.kind === "plan" ? "missions.requiredRepair.review"
          : review.kind === "approval" ? "missions.talk.reviewApproval" : "missions.talk.answer")} →</button>
        : onSelectTask && repair.id !== task.id ? <button type="button" data-view-plan={repair.id}
          onClick={() => onSelectTask(repair)}>{t("missions.requiredRepair.view")} →</button> : undefined}
      details={<>
        <p>{t(pending ? "missions.requiredRepair.pendingDetails"
          : stopped ? "missions.requiredRepair.stopped" : "missions.requiredRepair.working", params)}</p>
        {onSelectTask && sources?.map(source => <button type="button" key={source.id} data-view-failure={source.id}
          onClick={() => onSelectTask(source)}>{t("missions.requiredRepair.source")} · #{source.ordinal + 1} {source.title}</button>)}
      </>}
    />
  );
}
