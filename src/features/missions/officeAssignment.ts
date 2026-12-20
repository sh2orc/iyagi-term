import type { Binding } from "../../generated/Binding";
import type { MissionState } from "../../generated/MissionState";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { runHoldsTask } from "./selectors";

export type OfficeBinding = Pick<Binding, "id" | "model_id" | "runtime">;

export function pendingBindingId(task: Task, latest: Run | null) {
  return !task.active_run_id && !task.integration && task.binding_id && !runHoldsTask(latest)
    && (task.state === "ready" || task.state === "planned" || task.state === "blocked"
      || (task.state === "awaiting_input" && latest?.state === "succeeded"))
    && latest?.binding_snapshot?.id !== task.binding_id ? task.binding_id : null;
}

// selectPrimaryRun also supplies history for the log. It may predate a retry or a reassignment.
export function officeAssignment(task: Task, primary: Run | null, assigned?: OfficeBinding) {
  const pending = task.state === "planned" || task.state === "ready" ||
    (task.state === "blocked" && !task.active_run_id && !!task.binding_id &&
      primary?.binding_snapshot?.id !== task.binding_id);
  // A returned question ends its run and clears active_run_id. Keep the author
  // visible only for that attempt and assignment, never a prior failed CLI.
  const returned = task.state === "awaiting_input" && primary?.state === "succeeded" &&
    (!task.binding_id || primary.binding_snapshot?.id === task.binding_id);
  const current = primary && primary.mission_id === task.mission_id && primary.task_id === task.id &&
    !pending && (task.active_run_id ? primary.id === task.active_run_id :
      task.state !== "running" && (task.state !== "awaiting_input" || returned) && primary.attempt === task.attempt_count);
  const run = current ? primary : null;
  // A live catalog entry is not evidence about the CLI of a past run.
  const binding = run ? run.binding_snapshot : assigned?.id === task.binding_id ? assigned : undefined;
  const observed = run?.observed_model?.trim();
  const requested = run?.requested_model?.trim();
  const model = observed || requested || binding?.model_id.trim() || null;
  const labelKey = observed ? "missions.office.observedModel" : requested ? "missions.office.requestedModel"
    : model ? "missions.office.assignedModel" : "missions.detail.model";
  const differentRequest = observed && requested && observed !== requested ? requested : null;
  return { run, binding, model, labelKey, differentRequest };
}

// A task can stay "running" while its run starts, waits for input or loses contact.
export function officeExecution(state: MissionState, task: Task, run: Run | null) {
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
      if (state === "running") return { lane: "running", labelKey: "missions.taskStatus.running" } as const;
      if (state === "paused" || state === "pausing" || state === "stopping") {
        return { lane: "waiting", labelKey: `missions.missionState.${state}` } as const;
      }
  }
  return { lane: "attention", labelKey: "missions.office.runUnconfirmed" } as const;
}
