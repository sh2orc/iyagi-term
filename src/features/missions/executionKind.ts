import type { Task } from "../../generated/Task";
import type { Mission } from "../../generated/Mission";
import { bindingBlocked, capabilityBlocked } from "./bindingSupport";

export const flowStages = ["planning", "implementing", "integrating", "validating", "reviewing", "awaiting_acceptance"] as const;
export type FlowStage = typeof flowStages[number];

// Match engine::phase_allows. A change awaiting approval still belongs to implementation.
export function taskStage(task: Task): FlowStage {
  switch (task.kind) {
    case "plan": return "planning";
    case "verify": return "validating";
    case "review": return "reviewing";
    case "integrate": return isInternalIntegration(task) ? "integrating" : "implementing";
    default: return "implementing";
  }
}

export function taskRunsInPhase(task: Task, mission: Mission): boolean {
  if (isInternalIntegration(task)) return mission.phase === "integrating";
  if (task.kind === "verify") return mission.phase === "validating" && mission.candidate_id !== null;
  if (task.kind === "review") return mission.phase === "reviewing" && mission.candidate_id !== null;
  if (task.kind === "plan") return ["planning", "implementing"].includes(mission.phase);
  return mission.phase === "implementing";
}

export function isInternalIntegration(task: Task): boolean {
  return task.kind === "integrate" && (task.integration != null || (task.role === null && task.binding_id === null));
}

export function isDeterministicIntegration(task: Task): boolean {
  return isInternalIntegration(task) && !(task.integration && typeof task.integration.step === "object" && "resolving" in task.integration.step);
}

export function blockedByBinding(task: Task) {
  return task.state === "blocked" && !task.active_run_id &&
    (bindingBlocked(task.blocked_code) || capabilityBlocked(task.blocked_code));
}

export function waitingForQuota(task: Task) {
  return task.state === "blocked" && !task.active_run_id && task.blocked_code === "provider_rate_limited";
}

// These tasks can switch models without authorizing another attempt. The
// scheduler still decides when the task can start with its new connection.
export function canAssignBeforeDispatch(task: Task) {
  return task.state === "planned" || task.state === "ready" || waitingForQuota(task) ||
    (task.state === "blocked" && ["cost_limit", "cost_unknown",
      "transient_retry", "cli_exit_retry", "plan_format_repair"].includes(task.blocked_code ?? ""));
}

// Match controls::unstarted_assignments. The caller also checks run history
// and open decisions, which can arrive separately from the task.
export function unstartedForTeamChange(task: Task) {
  return !!task.role && !!task.binding_id && task.attempt_count === 0 && !task.active_run_id &&
    task.kind !== "verify" && !isDeterministicIntegration(task) &&
    (task.state === "ready" || task.state === "planned" || blockedByBinding(task) ||
      (task.state === "blocked" && ["awaiting_dependency", "provider_rate_limited"].includes(task.blocked_code ?? "")));
}
