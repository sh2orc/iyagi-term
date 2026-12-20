import type { Task } from "../../generated/Task";

export const lanes = ["attention", "running", "waiting", "finished"] as const;
export type Lane = typeof lanes[number];

export function waitsForDependency(task: Task): boolean {
  return task.state === "blocked" && !task.active_run_id && task.blocked_code === "awaiting_dependency";
}

export function laneFor(task: Task, decision: boolean): Lane {
  if (decision) return "attention";
  if (waitsForDependency(task)) return "waiting";
  switch (task.state) {
    case "blocked":
      // The scheduler resumes these tasks without a decision.
      return !task.active_run_id && (task.blocked_code === "provider_rate_limited" ||
        task.blocked_code === "transient_retry" || task.blocked_code === "plan_format_repair")
        ? "waiting" : "attention";
    case "failed": case "awaiting_input": case "awaiting_review": return "attention";
    case "running": return "running";
    case "ready": case "planned": return "waiting";
    default: return "finished";
  }
}
