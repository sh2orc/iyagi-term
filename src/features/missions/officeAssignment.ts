import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { MissionState } from "../../generated/MissionState";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { runHoldsTask } from "./selectors";
import { blockedByBinding, isDeterministicIntegration, waitingForQuota } from "./executionKind";

export type OfficeBinding = Pick<Binding, "id" | "model_id" | "runtime"> &
  Partial<Pick<Binding, "effort" | "provider_id" | "enabled">>;

// The task and run can arrive in different updates during a retry.
export function matchesRecipientRun(task: Task, run?: Pick<Run, "id" | "task_id" | "mission_id" | "attempt"> | null) {
  return !!run && run.mission_id === task.mission_id && run.task_id === task.id &&
    task.active_run_id === run.id && task.attempt_count === run.attempt;
}

export function awaitingDispatch(task: Task) {
  return !task.active_run_id && (task.state === "ready" || task.state === "planned")
    && task.kind !== "verify" && !isDeterministicIntegration(task);
}

export function teamBindingId(task: Task, roles: Mission["role_bindings"]) {
  return task.binding_id ?? (awaitingDispatch(task)
    ? roles.find(entry => entry.role === task.role)?.primary_binding_id : undefined);
}

function blockedBeforeDispatch(task: Task, latest: Run | null) {
  // A binding check can stop the next launch without changing the ID or attempt.
  return task.state === "blocked" && !task.active_run_id && !!task.binding_id &&
    (latest?.binding_snapshot?.id !== task.binding_id ||
      ((blockedByBinding(task) || waitingForQuota(task)) && !runHoldsTask(latest)));
}

// Editing a connection keeps its ID. Compare saved settings with the launch
// snapshot, never with an observed model name (which can be an alias).
export function assignmentKey(binding?: OfficeBinding | null) {
  return binding ? JSON.stringify([binding.id, binding.runtime, binding.provider_id, binding.model_id.trim(), binding.effort ?? null]) : null;
}

export function replyBindingId(task: Task, latest: Run | null) {
  return task.state === "awaiting_input" && !task.active_run_id && latest?.state === "succeeded" &&
    latest.mission_id === task.mission_id && latest.task_id === task.id && latest.attempt === task.attempt_count
    ? task.binding_id : null;
}

function replyAssignmentChanged(task: Task, latest: Run | null, assigned?: OfficeBinding) {
  const reply = replyBindingId(task, latest);
  if (!reply) return false;
  return latest?.binding_snapshot?.id !== reply ||
    (assigned?.id === reply && assignmentKey(assigned) !== assignmentKey(latest?.binding_snapshot));
}

export function hasPendingAssignment(task: Task, latest: Run | null, assigned?: OfficeBinding) {
  if (task.active_run_id || runHoldsTask(latest)) return false;
  return awaitingDispatch(task) || (!task.integration &&
    (blockedBeforeDispatch(task, latest) || replyAssignmentChanged(task, latest, assigned)));
}

export function pendingModelLabel(task: Task) {
  if (task.state === "awaiting_input") return "missions.office.afterReplyModel";
  return task.binding_id ? "missions.office.assignedModel" : "missions.crew.default";
}

// selectPrimaryRun also supplies history for the log. It may predate a retry or a reassignment.
export function officeAssignment(task: Task, primary: Run | null, assigned?: OfficeBinding) {
  const changedReply = replyAssignmentChanged(task, primary, assigned);
  const pending = awaitingDispatch(task) || blockedBeforeDispatch(task, primary) || changedReply;
  // A returned question ends its run and clears active_run_id. Keep the author
  // visible only for that attempt and assignment, never a prior failed CLI.
  const returned = task.state === "awaiting_input" && primary?.state === "succeeded" &&
    (!task.binding_id || primary.binding_snapshot?.id === task.binding_id);
  const current = !pending && (task.active_run_id ? matchesRecipientRun(task, primary) :
    primary && primary.mission_id === task.mission_id && primary.task_id === task.id &&
      task.state !== "running" && (task.state !== "awaiting_input" || returned) && primary.attempt === task.attempt_count);
  const run = current ? primary : null;
  const display = runModelDisplay(run, assigned?.id === task.binding_id ? assigned : undefined);
  return changedReply ? { ...display, labelKey: pendingModelLabel(task) } : display;
}

// A live catalog entry is not evidence about the CLI of a past run.
export function runModelDisplay(run: Run | null, assigned?: OfficeBinding) {
  const binding = run ? run.binding_snapshot : assigned;
  const observed = run?.observed_model?.trim();
  const requested = run?.requested_model?.trim();
  const model = observed || requested || binding?.model_id.trim() || null;
  const labelKey = observed ? "missions.office.observedModel" : requested ? "missions.office.requestedModel"
    : model ? "missions.office.assignedModel" : "missions.detail.model";
  const differentRequest = observed && requested && observed !== requested ? requested : null;
  return { run, binding, model, labelKey, differentRequest };
}

// A role default is a preview for an unassigned seat, never evidence of which model ran.
export function teamAssignment(task: Task | undefined, primary: Run | null, assigned?: OfficeBinding) {
  if (!task || (!task.binding_id && awaitingDispatch(task))) {
    return { run: null, binding: assigned, model: assigned?.model_id, labelKey: "missions.crew.default", differentRequest: null } as const;
  }
  return officeAssignment(task, primary, assigned);
}

// A task can stay "running" while its run starts, waits for input or loses contact.
export function officeExecution(state: MissionState, task: Task, run: Run | null, saving?: import("./lastOutput").ResultSaveStatus) {
  if (task.state !== "running") return null;
  if (!run) return { lane: "attention", labelKey: "missions.office.runUnconfirmed" } as const;
  switch (run.state) {
    case "starting":
    case "prepared":
      return { lane: "waiting", labelKey: "missions.taskStatus.starting" } as const;
    case "awaiting_input":
      return { lane: "attention", labelKey: "missions.taskStatus.awaitingInput" } as const;
    case "stopping":
      return { lane: "waiting", labelKey: "missions.runState.stopping" } as const;
    case "unknown":
      return { lane: "attention", labelKey: "missions.runState.unknown" } as const;
    case "interrupted":
      return { lane: "attention", labelKey: "missions.runState.interrupted" } as const;
    case "running":
      if (saving) return { lane: "waiting", labelKey: saving } as const;
      if (state === "running") return { lane: "running", labelKey: "missions.taskStatus.running" } as const;
      if (state === "paused" || state === "pausing" || state === "stopping") {
        return { lane: "waiting", labelKey: `missions.missionState.${state}` } as const;
      }
  }
  return { lane: "attention", labelKey: "missions.office.runUnconfirmed" } as const;
}
