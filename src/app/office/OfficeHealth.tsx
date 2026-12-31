import { useOfficeTool } from "./OfficeTools";
import { useShallow } from "zustand/react/shallow";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { closedProcessAt, STALLED_MS, useLivenessNow } from "../../features/missions/lastOutput";
import { ownedExec } from "../../features/missions/runReconciliation";
import { useMissionStore } from "../../features/missions/store";

const QUIET_MS = 5 * 60_000;

export function recoveryHint(task: Task, run: Run | null, closed: number, now: number) {
  if (!run || run.attempt !== task.attempt_count || run.task_id !== task.id) return;
  if (task.state === "blocked" && (run.state === "unknown" || run.state === "interrupted")) {
    return run.reconciliation_ref ? "missions.office.checkEffects" : "missions.office.checkExit";
  }
  if (task.state === "failed" && run.state === "failed" &&
    (run.failure_code === "PROVIDER_UNAVAILABLE" || run.failure_code === "RESULT_INVALID")) {
    return "missions.office.checkRetry";
  }
  if (task.state !== "running" || run.state !== "running" || task.active_run_id !== run.id) return;
  if (Number.isFinite(closed)) return now - closed >= STALLED_MS ? "missions.office.checkSave" : undefined;
  const at = Date.parse(run.last_activity_at ?? run.started_at ?? "");
  return now - at >= QUIET_MS ? "missions.office.checkQuiet" : undefined;
}

export function OfficeHealth({ tasks, runs, inspect, listed }: {
  listed: ReadonlySet<string>;
  tasks: readonly Task[]; runs: (Run | null)[]; inspect: (id: string) => void; missionId: string;
}) {
  const { t } = useI18n();
  const closed = useMissionStore(useShallow(s => runs.map(run => run ? closedProcessAt(run, ownedExec(s.execs, run)) : NaN)));
  const now = useLivenessNow(runs.some(run => run?.state === "running"));
  const tool = useOfficeTool();
  const warnings = tasks.flatMap((task, i) => {
    if (listed.has(task.id)) return [];
    const key = recoveryHint(task, runs[i], closed[i], now);
    if (!key) return [];
    const elapsed = key === "missions.office.checkSave"
      ? t("missions.team.elapsedMinutes", { minutes: Math.floor((now - closed[i]) / 60_000) })
      : "";
    return [{ task, key, elapsed }];
  });
  if (!warnings.length) return null;
  const count = t("missions.office.health", { count: warnings.length });
  if (warnings.length === 1) {
    const { task, key, elapsed } = warnings[0];
    const label = key === "missions.office.checkSave" ? "missions.process.resultStalled"
      : key === "missions.office.checkQuiet" ? "missions.office.noRecentOutput"
      : key === "missions.office.checkRetry" ? "missions.runState.failed"
      : key === "missions.office.checkEffects" ? "missions.process.exited" : "missions.runState.unknown";
    const hint = `#${task.ordinal + 1} · ${task.title} · ${t(key, { elapsed })}`;
    return <button type="button" className="office-health" title={hint} aria-description={hint}
      onClick={() => { tool.close(); inspect(task.id); }}>#{task.ordinal + 1} · {t(label)}{elapsed && " " + elapsed} →</button>;
  }
  return <>
    <button {...tool.trigger} className="office-tool-toggle office-health">{count}</button>
    <section {...tool.panel} aria-label={count}>
      <div className="office-view-results">{warnings.map(({ task, key, elapsed }) =>
        <button key={task.id} type="button" onClick={() => { tool.close(); inspect(task.id); }}>
          <strong>#{task.ordinal + 1} · <bdi>{task.title}</bdi></strong> {t(key, { elapsed })} →
        </button>)}
      </div>
    </section>
  </>;
}
