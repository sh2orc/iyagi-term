import { useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { roleLabel, runStateLabel, runtimeNames } from "./labels";
import { runHoldsExecutionSlot, runUserAttested } from "./runReconciliation";
import { selectMissionRuns, selectPrimaryRun } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";

// A PID can be reused. Only display evidence attached to this exact attempt.
function ownedExec(execs: MissionStoreState["execs"], run: Run) {
  if (runUserAttested(run)) return undefined;
  const exec = run.exec_id ? execs[run.exec_id] : undefined;
  return exec && exec.id === run.exec_id && exec.mission_id === run.mission_id && exec.run_id === run.id
    ? exec : undefined;
}

export function ProcessStatus({ run, disconnected }: { run: Run; disconnected: boolean }) {
  const { t } = useI18n();
  const exec = useMissionStore(s => ownedExec(s.execs, run));
  if (runUserAttested(run)) return <span>{t("missions.attest.label")}</span>;
  if (disconnected && exec?.state !== "exited") return <span>{t("missions.disconnected")}</span>;
  return <span className="mission-process-status">
    {t(exec ? `missions.process.${exec.state}` : "missions.process.untracked")}
    {exec?.identity && ` · PID ${exec.identity.pid}`}
    {exec?.state === "exited" && exec.exit_code != null && ` · ${t("missions.process.exitCode", { code: exec.exit_code })}`}
  </span>;
}

export function CliProcesses({ missionId, tasks, active, disconnected, manage, open }: {
  missionId: string;
  tasks: ReadonlyMap<string, Task>;
  active: boolean;
  disconnected: boolean;
  manage: (taskId: string, trigger: HTMLButtonElement) => void;
  open: (taskId: string, instruct: boolean) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const runs = useMissionStore(s => selectMissionRuns(s, missionId));
  const execs = useMissionStore(s => s.execs);
  const rows = useMemo(() => {
    const attempts = runs.flatMap(run => {
      const binding = run.binding_snapshot;
      if (!binding || binding.runtime === "fake") return [];
      return [{ run, binding, exec: ownedExec(execs, run), task: tasks.get(run.task_id) }];
    });
    // Most recent first within each group, keeping active and unresolved runs above history.
    return attempts.reverse().sort((a, b) => Number(runHoldsExecutionSlot(b.run)) - Number(runHoldsExecutionSlot(a.run)));
  }, [runs, execs, tasks]);
  const primary = useMissionStore(useShallow(s => {
    const ids = new Set<string>();
    if (!expanded) return ids;
    for (const task of tasks.values()) {
      const selected = selectPrimaryRun(s, task);
      if (selected) ids.add(selected.id);
    }
    return ids;
  }));
  if (!rows.length) return null;
  const spawned = rows.filter(row => row.exec?.state === "spawned").length;
  const stopping = rows.filter(row => row.exec?.state === "stopping").length;
  const unknown = rows.filter(row => row.exec?.state === "unknown").length;
  return <section className="mission-processes">
    <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      {t("missions.process.title")} · {disconnected ? t("missions.disconnected")
        : t("missions.process.summary", { spawned, stopping, total: rows.length })}
      {!disconnected && unknown > 0 && ` · ${t("missions.process.unknown")} ${unknown}`}
    </button>
    <ul id={id} hidden={!expanded}>
      {expanded && rows.map(({ run, binding, task }) => {
        const current = primary.has(run.id);
        const cli = runtimeNames[binding.runtime];
        const title = task?.title || run.task_id;
        const attempt = t("missions.team.attempt", { n: run.attempt });
        return <li key={run.id} data-process-run={run.id}>
          <div>
            <strong>{title}</strong> · {cli} · {run.observed_model ?? run.requested_model ?? binding.model_id}
            <div>{task && `${roleLabel(t, task.role)} · `}{attempt} · {runStateLabel(t, run.state)}</div>
            <ProcessStatus run={run} disconnected={disconnected} />
            <div className="muted">{binding.program}</div>
          </div>
          {current && task && <div className="orchestration-controls">
            {active && task.state !== "succeeded" && task.state !== "superseded" &&
              <button type="button" disabled={disconnected}
                aria-label={[t("missions.board.manage"), title, cli, attempt].join(" · ")}
                onClick={event => manage(task.id, event.currentTarget)}>{t("missions.board.manage")}</button>}
            <button type="button" onClick={() => open(task.id, false)}
              aria-label={[t("missions.detail.tab.activity"), title, cli, attempt].join(" · ")}>
              {t("missions.detail.tab.activity")}
            </button>
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}
