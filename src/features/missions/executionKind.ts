import type { Task } from "../../generated/Task";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";

/** 호스트가 시작시키지 않은 결정적 실행을 시도에서 빼 주는 횟수(작업당). */
export const FREE_UNSTARTED_ATTEMPTS = 3;

/** 시도 한도와 비교할 값. 데몬의 `attempts_spent`(term-core `mission/retry.rs`)와 같은 계산이다. */
export function attemptsSpent(task: Task, runs: readonly Run[]): number {
  const unstarted = runs.filter((run) => run.task_id === task.id && run.binding_snapshot === null
    && run.retry_evidence?.basis === "request_not_submitted").length;
  return Math.max(0, task.attempt_count - Math.min(unstarted, FREE_UNSTARTED_ATTEMPTS));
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
