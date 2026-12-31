import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import type { Run } from "../../generated/Run";
import type { Decision } from "../../generated/Decision";
import { isReconciledDecision, matchesFailureDecision } from "../../features/missions/selectors";
import { runAwaitsExitAttestation } from "../../features/missions/runReconciliation";

// A recovery belongs to one attempt. Never carry a retry shortcut over to a replacement run.
export function officeRecovery(mission: Mission, task: Task, run: Run | null, decision?: Decision) {
  if (!run || run.task_id !== task.id || run.mission_id !== mission.id || task.mission_id !== mission.id ||
      run.attempt !== task.attempt_count || mission.archived_at ||
      !["running", "paused", "pausing"].includes(mission.state)) return;
  if (task.active_run_id && task.active_run_id !== run.id) return;
  if (runAwaitsExitAttestation(run) && (task.state === "blocked" || task.state === "running")) {
    return { kind: "exit", run, key: "exit:" + run.id } as const;
  }
  if (task.active_run_id) return;
  if (task.state === "failed" && run.state === "failed" &&
      (!decision || matchesFailureDecision(decision, mission, task, run.id))) {
    return { kind: "retry", run, key: "retry:" + run.id, decision } as const;
  }
  if (task.state !== "blocked" || !decision || decision.kind !== "recovery" || decision.state !== "open" ||
      decision.mission_id !== mission.id || decision.plan_revision !== mission.plan_revision ||
      (decision.candidate_id && decision.candidate_id !== mission.candidate_id) ||
      decision.requesting_run_id !== run.id || decision.affected_task_ids.length !== 1 ||
      decision.affected_task_ids[0] !== task.id) return;
  if (task.blocked_code?.startsWith("provider_blocked:") && run.state === "succeeded" &&
      decision.options.some(option => option.id === "retry_with_instruction")) {
    return { kind: "instruction", run, decision, key: "instruction:" + decision.id + ":" + run.id } as const;
  }
  if (task.blocked_code === "outcome_unknown_ended" && isReconciledDecision(decision) &&
      (run.state === "unknown" || run.state === "interrupted") && run.reconciliation_ref) {
    return { kind: "review", run, decision, key: "review:" + decision.id + ":" + run.reconciliation_ref.id } as const;
  }
}
