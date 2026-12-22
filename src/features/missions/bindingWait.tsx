/**
 * 준비된 할 일이 시작되지 않는 이유 하나: 같은 연결(모델)의 실행이 이미 한도만큼 돌고 있다.
 * 데몬 스케줄러의 `CapLimits::default().per_binding_runs`(crates/term-core/src/mission/scheduler.rs)를
 * 표시용으로만 따라 한다 — 데몬은 이 건너뜀(`SkipReason::BindingCapFull`)을 기록하지 않는다.
 */

import defaults from "../../../docs/orchestration/defaults.json";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useShallow } from "zustand/react/shallow";
import { useI18n } from "../../i18n";
import { isDeterministicIntegration, taskRunsInPhase } from "./executionKind";
import { STALLED_MS, closedProcessAt, useLivenessNow } from "./lastOutput";
import { ownedExec, runHoldsExecutionSlot } from "./runReconciliation";
import { useMissionStore } from "./store";

const NONE: number[] = [];
// configuration.ts와 같은 기본값 파일에서 읽는다(연결당 동시 실행 한도).
export const PER_BINDING_RUNS: number = defaults.max_parallel_runs_per_binding;

/** 이 할 일의 연결을 쓰며 실행 자리를 잡은 실행 수. 한도에 못 미치면 0. 읽어 온 작업의 실행만 센다. */
export function bindingBusyCount(task: Task, runs: Record<string, Run>): number {
  if (!task.binding_id || isDeterministicIntegration(task)) return 0;
  let live = 0;
  for (const run of Object.values(runs)) {
    if (run.binding_snapshot?.id === task.binding_id && runHoldsExecutionSlot(run)) live += 1;
  }
  return live >= PER_BINDING_RUNS ? live : 0;
}

/** 대기 중인 할 일의 상세에 보이는 한 줄. 다른 이유(선행 작업·결정·차단)로 기다리는 할 일에는 나오지 않는다. */
export function BindingWait({ mission, task }: { mission: Mission; task: Task }): JSX.Element | null {
  const { t } = useI18n();
  const queued = mission.state === "running" && !mission.open_decision_count && !task.active_run_id && !task.blocked_code &&
    !task.dispatch_after_unix_ms && (task.state === "ready" || task.state === "planned") && taskRunsInPhase(task, mission);
  const live = useMissionStore(s => queued && task.depends_on.every(id => s.tasks[id]?.state === "succeeded")
    ? bindingBusyCount(task, s.runs) : 0);
  // 자리를 잡은 실행의 프로세스가 이미 끝나 있으면 기다려도 차례가 오지 않을 수 있다 — 그 수를 덧붙인다.
  const closedAt = useMissionStore(useShallow(s => !live ? NONE : Object.values(s.runs)
    .filter(run => run.binding_snapshot?.id === task.binding_id && runHoldsExecutionSlot(run))
    .map(run => closedProcessAt(run, ownedExec(s.execs, run))).filter(at => !Number.isNaN(at))));
  const now = useLivenessNow(closedAt.length > 0);
  const stalled = closedAt.filter(at => now - at >= STALLED_MS).length;
  if (!live) return null;
  return <div role="status" data-testid="detail-binding-wait">
    {t("missions.detail.bindingWait", { n: live, max: PER_BINDING_RUNS })}
    {stalled > 0 && ` ${t("missions.detail.bindingWaitStalled", { n: stalled })}`}
  </div>;
}
