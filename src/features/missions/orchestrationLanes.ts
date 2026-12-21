import type { Task } from "../../generated/Task";
import type { Mission } from "../../generated/Mission";
import { blockedByBinding, isDeterministicIntegration, taskRunsInPhase, waitingForQuota } from "./executionKind";
import type { CrewTask } from "./MissionCrew";

export const lanes = ["attention", "running", "waiting", "finished"] as const;
export type Lane = typeof lanes[number];

type ChoiceItem = Pick<CrewTask, "task" | "decision" | "repairOwner">;

// Quota holds can also be left to the scheduler. Never count them as user decisions.
export function canOpenModelChoice(mission: Mission, item?: ChoiceItem): boolean {
  return !!item && !item.decision && !item.repairOwner && !mission.archived_at &&
    ["running", "paused", "pausing"].includes(mission.state) && item.task.mission_id === mission.id &&
    item.task.kind !== "verify" && !isDeterministicIntegration(item.task) &&
    (blockedByBinding(item.task) || waitingForQuota(item.task));
}

export function needsModelChoice(mission: Mission, item?: ChoiceItem): boolean {
  return !!item && blockedByBinding(item.task) && canOpenModelChoice(mission, item);
}

// Cross-view navigation carries only the assignment the user saw.
export type ModelChoiceTarget = Pick<Task, "mission_id" | "id" | "binding_id" | "attempt_count" | "blocked_code"> &
  { resetAt?: Task["dispatch_after_unix_ms"] };

export function modelChoiceTarget(task: Task): ModelChoiceTarget {
  const { mission_id, id, binding_id, attempt_count, blocked_code } = task;
  return { mission_id, id, binding_id, attempt_count, blocked_code,
    ...(waitingForQuota(task) && { resetAt: task.dispatch_after_unix_ms }) };
}

export function sameModelHold(target: ModelChoiceTarget, task?: Task): boolean {
  return !!task && task.mission_id === target.mission_id && task.id === target.id &&
    task.binding_id === target.binding_id && task.attempt_count === target.attempt_count &&
    task.blocked_code === target.blocked_code && (blockedByBinding(task) ||
      (waitingForQuota(task) && task.dispatch_after_unix_ms === target.resetAt));
}

export function waitsForDependency(task: Task): boolean {
  return task.state === "blocked" && !task.active_run_id && task.blocked_code === "awaiting_dependency";
}

// These holds are released by the scheduler. A live run or a decision still
// takes priority over a scheduled time left over from a previous attempt.
export function automaticWaitKey(task: Task) {
  if (task.state !== "blocked" || task.active_run_id) return null;
  switch (task.blocked_code) {
    case "provider_rate_limited": return "missions.blocked.providerRateLimited" as const;
    case "transient_retry": return "missions.blocked.transientRetry" as const;
    case "plan_format_repair": return "missions.blocked.planFormatRepair" as const;
    default: return null;
  }
}

export function waitTime(task: Task) {
  const value = Number(task.dispatch_after_unix_ms ?? NaN);
  return Number.isFinite(new Date(value).getTime()) ? value : null;
}

export function earlierWait(previous: Task | undefined, task: Task): Task {
  return previous && (waitTime(previous) ?? Infinity) <= (waitTime(task) ?? Infinity) ? previous : task;
}

// A single waiting worker should not make an active team look idle.
export function missionWaitKey(mission: Mission, tasks: readonly Task[], waitingForPlan?: ReadonlyMap<string, Task>) {
  let first: Task | undefined;
  let failed = false, chooseModel = false, otherHold = false;
  for (const task of tasks) {
    if (!taskRunsInPhase(task, mission) || waitingForPlan?.has(task.id)) continue;
    if (task.state === "running" || task.state === "ready") return null;
    if (task.required && task.state === "failed") failed = true;
    else if (task.required && needsModelChoice(mission, { task })) chooseModel = true;
    else if (automaticWaitKey(task)) first = earlierWait(first, task);
    else if (task.state === "awaiting_input" || task.state === "awaiting_review" ||
      (task.state === "blocked" && !waitsForDependency(task)) ||
      (task.required && task.state === "cancelled")) otherHold = true;
  }
  if (failed) return "missions.taskStatus.recovery" as const;
  if (chooseModel) return "missions.taskStatus.needsModel" as const;
  return first && !otherHold ? automaticWaitKey(first) : null;
}

export function laneFor(task: Task, decision: boolean): Lane {
  if (decision) return "attention";
  if (waitsForDependency(task)) return "waiting";
  switch (task.state) {
    case "blocked":
      return automaticWaitKey(task) ? "waiting" : "attention";
    case "failed": case "awaiting_input": case "awaiting_review": return "attention";
    case "running": return "running";
    case "ready": case "planned": return "waiting";
    default: return "finished";
  }
}
