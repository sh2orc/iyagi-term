import type { Task } from "../../generated/Task";
import type { Mission } from "../../generated/Mission";
import { writesWorkspace } from "./bindingSupport";
import type { MissionTranslate } from "./errors";
import { blockedByBinding, isDeterministicIntegration, taskRunsInPhase, waitingForQuota } from "./executionKind";
import type { CrewTask } from "./MissionCrew";

export const lanes = ["attention", "running", "waiting", "finished"] as const;
export type Lane = typeof lanes[number];

export type EditWait = readonly { owner: Task; paths: readonly string[] }[];

export function editWaitText(t: MissionTranslate, wait: EditWait) {
  return wait.length === 1 ? t("missions.board.editWait", { path: wait[0].paths[0] })
    : t("missions.board.editWaitMany", { count: wait.length });
}

// Mirror engine::writer_busy for display only. A trailing slash reserves a subtree.
function covers(scope: string, path: string) {
  return scope === path || (scope.endsWith("/") && (path === scope.slice(0, -1) || path.startsWith(scope)));
}

function writerScopes(owner: Task) {
  const scopes = owner.contract.allowed_paths;
  return { owner, scopes, exact: new Set(scopes), folders: scopes.filter(scope => scope.endsWith("/")) };
}

function sharedPaths(task: Task, writer: ReturnType<typeof writerScopes>) {
  const paths = new Set<string>();
  for (const ours of task.contract.allowed_paths) {
    // A file can only overlap itself or an enclosing folder. Reuse the
    // writer's lookup across the queue instead of scanning all its files.
    if (!ours.endsWith("/")) {
      if (writer.exact.has(ours) || writer.folders.some(folder => covers(folder, ours))) paths.add(ours);
      continue;
    }
    for (const theirs of writer.scopes) {
      if (covers(ours, theirs)) paths.add(theirs);
      else if (covers(theirs, ours)) paths.add(ours);
    }
  }
  return [...paths];
}

export function editWaits(mission: Mission, tasks: ReadonlyMap<string, Task>, held: readonly string[], target?: Task) {
  const waits = new Map<string, EditWait>();
  if (mission.state !== "running") return waits;
  const writers = [...new Set(held)].map(id => tasks.get(id))
    .filter((task): task is Task => !!task && writesWorkspace(task.kind))
    .sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id))
    .map(writerScopes);
  if (!writers.length) return waits;
  for (const task of target ? [target] : tasks.values()) {
    if (task.active_run_id || task.dispatch_after_unix_ms || !writesWorkspace(task.kind) || !taskRunsInPhase(task, mission) ||
        !(task.state === "ready" || task.state === "planned" || waitsForDependency(task)) ||
        !task.depends_on.every(id => tasks.get(id)?.state === "succeeded")) continue;
    // Count tasks, not paths. Keep contract order for the collapsed preview.
    const owners: EditWait[number][] = [];
    for (const writer of writers) {
      const { owner } = writer;
      if (owner.id === task.id) continue;
      const paths = sharedPaths(task, writer);
      if (paths.length) owners.push({ owner, paths });
    }
    if (owners.length) waits.set(task.id, owners);
  }
  return waits;
}

type ChoiceItem = Pick<CrewTask, "task" | "decision" | "repairOwner">;

// Queue shortcuts are optional. They never count as decisions or paused runs.
function queuedState(task: Task): "ready" | "planned" | undefined {
  return !task.active_run_id && !task.blocked_code && !task.dispatch_after_unix_ms &&
    (task.state === "ready" || task.state === "planned") ? task.state : undefined;
}

export function canOpenModelChoice(mission: Mission, item?: ChoiceItem, includeQueue = false): boolean {
  return !!item && !item.decision && !item.repairOwner && !mission.archived_at &&
    ["running", "paused", "pausing"].includes(mission.state) && item.task.mission_id === mission.id &&
    item.task.kind !== "verify" && !isDeterministicIntegration(item.task) &&
    (blockedByBinding(item.task) || waitingForQuota(item.task) || (includeQueue && !!queuedState(item.task)));
}

export function needsModelChoice(mission: Mission, item?: ChoiceItem): boolean {
  return !!item && blockedByBinding(item.task) && canOpenModelChoice(mission, item);
}

// Cross-view navigation carries only the assignment the user saw.
export type ModelChoiceTarget = Pick<Task, "mission_id" | "id" | "binding_id" | "attempt_count" | "blocked_code"> &
  { resetAt?: Task["dispatch_after_unix_ms"]; queue?: {
    state: "ready" | "planned"; role: Task["role"]; assignment: string | undefined;
  } };

export function modelChoiceTarget(task: Task, assignment?: string): ModelChoiceTarget {
  const { mission_id, id, binding_id, attempt_count, blocked_code } = task;
  const state = queuedState(task);
  return { mission_id, id, binding_id, attempt_count, blocked_code,
    ...(state && { queue: { state, role: task.role, assignment } }),
    ...(waitingForQuota(task) && { resetAt: task.dispatch_after_unix_ms }) };
}

export function sameModelHold(target: ModelChoiceTarget, task?: Task, assignment?: string): boolean {
  return !!task && task.mission_id === target.mission_id && task.id === target.id &&
    task.binding_id === target.binding_id && task.attempt_count === target.attempt_count &&
    task.blocked_code === target.blocked_code && (target.queue
      ? queuedState(task) === target.queue.state && task.role === target.queue.role && assignment === target.queue.assignment
      : blockedByBinding(task) || (waitingForQuota(task) && task.dispatch_after_unix_ms === target.resetAt));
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
    case "cli_exit_retry": return "missions.blocked.exitRetry" as const;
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
