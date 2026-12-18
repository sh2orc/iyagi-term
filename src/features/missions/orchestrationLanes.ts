import type { Task } from "../../generated/Task";

export const lanes = ["attention", "running", "waiting", "finished"] as const;
export type Lane = typeof lanes[number];

export function laneFor(task: Task, decision: boolean): Lane {
  if (decision) return "attention";
  switch (task.state) {
    case "failed": case "blocked": case "awaiting_input": case "awaiting_review": return "attention";
    case "running": return "running";
    case "ready": case "planned": return "waiting";
    default: return "finished";
  }
}
