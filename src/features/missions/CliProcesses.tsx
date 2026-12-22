import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { roleLabel, runModelText, runStateLabel, runtimeNames } from "./labels";
import { STALLED_MS, closedProcessAt, useLivenessNow } from "./lastOutput";
import { officeAssignment } from "./officeAssignment";
import { ownedExec, runHoldsExecutionSlot, runUserAttested } from "./runReconciliation";
import { LIVE_RUN_STATES, runReportLabelKey, selectMissionRuns, selectPrimaryRun } from "./selectors";
import { useMissionStore } from "./store";

export function ProcessStatus({ run, disconnected }: { run: Run; disconnected: boolean }) {
  const { t } = useI18n();
  const exec = useMissionStore(s => ownedExec(s.execs, run));
  // 프로세스는 끝났는데 실행이 아직 "실행 중"인 구간: 1분이 넘으면 저장이 걸린 것이므로 달리 말한다.
  const closing = exec?.state === "exited" && run.state === "running";
  const now = useLivenessNow(closing);
  const stalled = now - closedProcessAt(run, exec) >= STALLED_MS;
  if (runUserAttested(run)) return <span>{t("missions.attest.label")}</span>;
  if (disconnected && exec?.state !== "exited") return <span>{t("missions.disconnected")}</span>;
  return <span className="mission-process-status">
    {t(exec ? `missions.process.${exec.state}` : "missions.process.untracked")}
    {exec?.identity && ` · PID ${exec.identity.pid}`}
    {exec?.state === "exited" && exec.exit_code != null && ` · ${t("missions.process.exitCode", { code: exec.exit_code })}`}
    {closing && ` · ${t(stalled ? "missions.process.resultStalled" : "missions.process.savingResult")}`}
  </span>;
}

export function CliProcesses({ missionId, tasks, active, disconnected, manage, open, openRecord, returnRunId }: {
  missionId: string;
  tasks: ReadonlyMap<string, Task>;
  active: boolean;
  disconnected: boolean;
  manage: (taskId: string, trigger: HTMLButtonElement) => void;
  open: (taskId: string, instruct: boolean) => void;
  openRecord: (run: Run) => void;
  returnRunId?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(!!returnRunId);
  const toggle = useRef<HTMLButtonElement>(null);
  const returnLink = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!returnRunId) return;
    const list = toggle.current?.closest<HTMLDetailsElement>(".board-task-list");
    if (list) list.open = true;
    if (!expanded) setExpanded(true);
    else (returnLink.current ?? toggle.current)?.focus();
  }, [returnRunId, expanded]);
  const decisions = useMissionStore(s => expanded ? s.decisions : null);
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
      const selected = officeAssignment(task, selectPrimaryRun(s, task)).run;
      if (selected) ids.add(selected.id);
    }
    return ids;
  }));
  // 접힌 요약에서도 저장이 걸린 실행 수가 보이게 한다(행의 표시와 같은 기준).
  const closedAt = rows.map(row => closedProcessAt(row.run, row.exec)).filter(at => !Number.isNaN(at));
  const now = useLivenessNow(closedAt.length > 0);
  const stalled = closedAt.filter(at => now - at >= STALLED_MS).length;
  if (!rows.length) return null;
  const spawned = rows.filter(row => row.exec?.state === "spawned").length;
  const stopping = rows.filter(row => row.exec?.state === "stopping").length;
  const unknown = rows.filter(row => row.exec?.state === "unknown").length;
  return <section className="mission-processes">
    <button type="button" ref={toggle} aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      {t("missions.process.title")} · {disconnected ? t("missions.disconnected")
        : t("missions.process.summary", { spawned, stopping, total: rows.length })}
      {!disconnected && unknown > 0 && ` · ${t("missions.process.unknown")} ${unknown}`}
      {!disconnected && stalled > 0 && ` · ${t("missions.process.resultStalled")} ${stalled}`}
    </button>
    <ul id={id} hidden={!expanded}>
      {expanded && rows.map(({ run, binding, task }) => {
        const current = primary.has(run.id);
        const cli = runtimeNames[binding.runtime];
        const title = task?.title || run.task_id;
        const attempt = t("missions.team.attempt", { n: run.attempt });
        const report = task && decisions && runReportLabelKey(decisions, task, run);
        return <li key={run.id} data-process-run={run.id}>
          <div>
            <strong>{title}</strong> · {runModelText(run)}
            <div>{task && `${roleLabel(t, task.role)} · `}{attempt} · {report ? t(report) : runStateLabel(t, run.state)}</div>
            <ProcessStatus run={run} disconnected={disconnected} />
            <div className="muted">{binding.program}</div>
          </div>
          {task && task.mission_id === missionId && <div className="orchestration-controls">
            {current && active && task.state !== "succeeded" && task.state !== "superseded" &&
              <button type="button" disabled={disconnected}
                aria-label={[t("missions.board.manage"), title, cli, attempt].join(" · ")}
                onClick={event => manage(task.id, event.currentTarget)}>{t("missions.board.manage")}</button>}
            <button type="button" ref={returnRunId === run.id ? returnLink : undefined} onClick={() => {
              const state = useMissionStore.getState();
              const latest = state.tasks[task.id], selected = state.runs[run.id];
              if (latest?.mission_id !== missionId || selected?.mission_id !== missionId || selected.task_id !== task.id) return;
              if (latest.active_run_id === run.id && LIVE_RUN_STATES.includes(selected.state)) open(task.id, false);
              else openRecord(selected);
            }}
              aria-label={[t("missions.detail.tab.activity"), title, cli, attempt].join(" · ")}>
              {t("missions.detail.tab.activity")}
            </button>
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}
