import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { missionError } from "./errors";
import { blockedReasonLabel, roleLabel, runStateLabel, runtimeNames, taskStatusDisplay, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { useMissionBatch } from "./missionBatchStore";
import { RunningActivity } from "./TeamList";
import { BoardTaskActions } from "./RunDetail";
import { CliProcesses, ProcessStatus } from "./CliProcesses";
import { LIVE_RUN_STATES, selectLiveRunCount, selectPrimaryRun, selectTaskList } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { MissionCrew, type CrewTask } from "./MissionCrew";
import { laneFor, lanes, type Lane } from "./orchestrationLanes";
import { openMissionFleet } from "./entryPoints";
import { openNewMissionFrom } from "./followUp";
import { useMissionUiStore, type BoardFilter } from "./uiStore";
import { RunResult, taskActionLabel } from "./RunResult";
import "./orchestrationBoard.css";

type Props = {
  mission: Mission;
  decisions: readonly Decision[];
  disconnected: boolean;
  open: (id: string, instruct: boolean) => void;
  openDecision: (id: string) => void;
  openLead: () => void;
  openTab: (task: Task) => void;
};

export function OrchestrationBoard({ mission, decisions, disconnected, open, openDecision, openLead, openTab }: Props) {
  const { t } = useI18n();
  const id = useId();
  const links = useRef(new Map<string, HTMLButtonElement>());
  const restoreTitle = useRef<string | null>(null);
  const registerTitle = useCallback((taskId: string, element: HTMLButtonElement | null) => {
    if (element) links.current.set(taskId, element);
    else {
      if (links.current.get(taskId) === document.activeElement) restoreTitle.current = taskId;
      links.current.delete(taskId);
    }
  }, []);
  useLayoutEffect(() => {
    // 열 이동으로 제목이 교체된 경우에만 새 제목으로 초점을 잇는다.
    const taskId = restoreTitle.current;
    restoreTitle.current = null;
    if (taskId && document.activeElement === document.body) links.current.get(taskId)?.focus();
  });
  const filter = useMissionUiStore(s => s.getUi(mission.id).boardFilter);
  const query = useMissionUiStore(s => s.getUi(mission.id).boardQuery);
  const patchUi = useMissionUiStore(s => s.patchUi);
  const search = useRef<HTMLInputElement>(null);
  const resetFilters = () => patchUi(mission.id, { boardFilter: "all", boardQuery: "" });
  const needle = query.trim().normalize("NFC").toLowerCase();
  const focusTask = (taskId: string) => {
    if (!links.current.has(taskId) && (filter !== "all" || needle)) flushSync(resetFilters);
    links.current.get(taskId)?.focus();
  };
  const [managedId, setManagedId] = useState<string | null>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const processTrigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const active = ["running", "paused", "pausing"].includes(mission.state) && !mission.archived_at;
  const tasks = useMissionStore(s => selectTaskList(s, mission.id));
  const selectStatuses = useMemo(() => {
    // 동기화 알림만 바뀌면 작업 목록과 실행 정보가 같으므로 필터용 상태를 재사용한다.
    let cached: { runs: MissionStoreState["runs"]; labels: TaskStatusDisplay["labelKey"][] } | undefined;
    return (s: MissionStoreState) => {
      if (cached?.runs === s.runs) return cached.labels;
      const labels = tasks.map(task => {
        const state = task.state === "running" || task.state === "cancelled" ? selectPrimaryRun(s, task)?.state : null;
        return taskStatusDisplay(task.state, state && LIVE_RUN_STATES.includes(state) ? state : null).labelKey;
      });
      cached = { runs: s.runs, labels };
      return labels;
    };
  }, [tasks]);
  const statuses = useMissionStore(useShallow(selectStatuses));
  const live = useMissionStore(s => selectLiveRunCount(s, mission.id));
  // 검색과 필터는 표시할 카드만 바꾸므로 작업 목록이 바뀔 때만 의존 관계를 구성한다.
  const dependencies = useMemo(() => {
    const byId = new Map(tasks.map(task => [task.id, task]));
    const children = new Map<string, { tasks: Task[]; titleCounts: Map<string, number> }>();
    for (const task of tasks) {
      for (const parent of task.depends_on) {
        let list = children.get(parent);
        if (!list) {
          list = { tasks: [], titleCounts: new Map() };
          children.set(parent, list);
        }
        list.tasks.push(task);
        list.titleCounts.set(task.title, (list.titleCounts.get(task.title) ?? 0) + 1);
      }
    }
    return { byId, children };
  }, [tasks]);
  // Search narrows the card lanes. Crew status and outstanding requests cover the whole mission.
  const overview = useMemo(() => {
    const pending = new Map<string, string>();
    // A blocking request takes priority when multiple decisions concern the same task.
    for (const blocking of [true, false]) {
      for (const decision of decisions) {
        if (decision.blocking !== blocking) continue;
        for (const key of decision.affected_task_ids) if (!pending.has(key)) pending.set(key, decision.id);
      }
    }
    const work: CrewTask[] = [];
    const counts = { waiting: 0, done: 0, failed: 0, blocked: 0 };
    for (const [index, task] of tasks.entries()) {
      const lane = statuses[index] === "missions.runState.stopping" && !pending.has(task.id)
        ? "running" : laneFor(task, pending.has(task.id));
      work.push({ task, lane, status: statuses[index], decision: pending.get(task.id) });
      if (lane === "waiting") counts.waiting++;
      if (task.state === "succeeded") counts.done++;
      if (task.state === "failed") counts.failed++;
      if (task.state === "blocked") counts.blocked++;
    }
    return { pending, counts, work };
  }, [tasks, decisions, statuses]);
  const graph = useMemo(() => {
    const matches = (text: string) => text.normalize("NFC").toLowerCase().includes(needle);
    const missionMatches = !needle || matches(mission.title) || matches(mission.repository_path);
    const groups: Record<Lane, Task[]> = { attention: [], running: [], waiting: [], finished: [] };
    for (const { task, lane, status } of overview.work) {
      const visible = filter === "missions.board.hideCompleted"
        ? task.state !== "succeeded"
        : filter === "all" || status === filter;
      if (visible && (missionMatches || matches(task.title))) {
        groups[lane].push(task);
      }
    }
    return { ...dependencies, ...overview, groups };
  }, [dependencies, overview, filter, needle, mission.title, mission.repository_path]);
  const visibleLanes = lanes.filter(lane => (filter === "all" && !needle) || graph.groups[lane].length > 0);
  // 마지막 카드의 상태가 바뀌어도 선택한 필터와 빈 결과 안내를 유지한다.
  const options = [...new Set<BoardFilter>(["all", "missions.board.hideCompleted", ...statuses, filter])];
  // 상태 변경으로 카드가 다른 열로 이동해도 조작 중인 대상과 요청 상태를 유지한다.
  const managed = active && managedId ? graph.byId.get(managedId) : undefined;
  const managedRunState = useMissionStore(s => managed && selectPrimaryRun(s, managed)?.state);
  const currentId = managed?.id;
  useLayoutEffect(() => {
    if (managedId && !currentId) setManagedId(null);
    else if (managedId) heading.current?.focus();
  }, [managedId, currentId]);

  const manage = (taskId: string, trigger: HTMLButtonElement) => {
    processTrigger.current = trigger;
    if (managedId === taskId) heading.current?.focus();
    else setManagedId(taskId);
  };

  return <section className="orchestration-board" aria-label={t("missions.workspace.board")}>
    <MissionCrew mission={mission} work={graph.work} decisions={decisions} disconnected={disconnected}
      manage={active ? manage : undefined} done={graph.counts.done} focusTask={focusTask} openDecision={openDecision} open={open} successors={graph.children} />
    <div className="orchestration-summary" role="status" aria-atomic="true">
      <button type="button" onClick={openMissionFleet}>{t("missions.fleet.title")}</button>
      <button type="button" onClick={() => useWorkbenchStore.getState().openModal({ kind: "ai-office", missionId: mission.id })}>
        {t("missions.office.title")}
      </button>
      {mission.state === "failed" && (
        <button type="button" disabled={disconnected} onClick={() => void openNewMissionFrom(mission, "same-goal")}>
          {t("missions.outcome.sameGoal")}
        </button>
      )}
      <input ref={search} type="search" value={query} onChange={event => patchUi(mission.id, { boardQuery: event.currentTarget.value })}
        aria-label={t("missions.list.search")} placeholder={t("missions.list.search")} />
      <select aria-label={t("missions.list.filterAria")} value={filter} onChange={event => {
        const selected = options.find(key => key === event.currentTarget.value);
        if (selected !== undefined) patchUi(mission.id, { boardFilter: selected });
      }}>
        {options.map(key => <option key={key} value={key}>{t(key === "all" ? "missions.team.filter.all" : key)}</option>)}
      </select>
      <span>{t("missions.board.waitingCount", { count: graph.counts.waiting })}</span>
      <strong>{t("missions.team.liveCount", { count: live })}</strong>
      <span>{t("missions.team.doneCount", { count: graph.counts.done })}</span>
      <span>{t("missions.board.failedCount", { count: graph.counts.failed })}</span>
      <span>{t("missions.taskStatus.blocked")} {graph.counts.blocked}</span>
      <span>{t("missions.create.parallel")} · {mission.policy.max_parallel_runs}</span>
      <span>{t("missions.team.decisionCount", { count: decisions.length })}</span>
    </div>
    <SequentialQueue missionId={mission.id} />
    <CliProcesses missionId={mission.id} tasks={graph.byId} active={active} disconnected={disconnected}
      open={open} manage={manage} />
    {managed && <section className="orchestration-card" aria-labelledby={id + "-task"}>
      <div className="orchestration-summary">
        <h3 ref={heading} id={id + "-task"} tabIndex={-1}>{t("missions.board.manage")} · {managed.title}</h3>
        <button type="button" onClick={() => {
          setManagedId(null);
          const trigger = processTrigger.current;
          processTrigger.current = null;
          if (trigger?.isConnected && !trigger.disabled) trigger.focus();
          else if (manageButton.current && !manageButton.current.disabled) manageButton.current.focus();
          else focusTask(managed.id);
        }}>{t("missions.common.close")}</button>
      </div>
      <Execution task={managed} disconnected={disconnected} />
      <fieldset className="mission-action-guard" disabled={disconnected}>
        <BoardTaskActions key={managed.id} task={managed} mission={mission} onOpenLead={openLead}
          onFocusTask={() => heading.current?.focus()} />
      </fieldset>
      {managedRunState && LIVE_RUN_STATES.includes(managedRunState) &&
        <button type="button" onClick={() => open(managed.id, false)}
          {...taskActionLabel(managed, t("missions.board.openActivity"))} />}
    </section>}
    {!tasks.length ? <p>{mission.state === "draft"
      ? t("missions.draft.empty", { start: t("missions.draft.start") })
      : t("missions.detail.noTasks", { lead: t("missions.workspace.lead") })}</p> :
      !visibleLanes.length ? <p>
        <span role="status">{t("missions.team.noMatch")}</span>{" "}
        <button type="button" onClick={() => {
          resetFilters();
          search.current?.focus();
        }}>{t("missions.team.resetFilters")}</button>
      </p> :
      <div className="orchestration-lanes">
        {visibleLanes.map(lane => <section key={lane} data-lane={lane} aria-labelledby={id + lane}>
          <h3 id={id + lane}>{t("missions.board." + lane)} · {graph.groups[lane].length}</h3>
          {graph.groups[lane].map(task => {
            const decision = graph.pending.get(task.id);
            const children = graph.children.get(task.id);
            const parentTitles = task.depends_on.length > 1 ? new Map<string, number>() : null;
            if (parentTitles) {
              for (const parentId of task.depends_on) {
                const parent = graph.byId.get(parentId);
                if (parent) parentTitles.set(parent.title, (parentTitles.get(parent.title) ?? 0) + 1);
              }
            }
            return <article key={task.id} className="orchestration-card" data-board-task={task.id} aria-label={task.title}>
              <Execution task={task} open={open} registerTitle={registerTitle} disconnected={disconnected} waiting={lane === "waiting"} />
              {task.depends_on.length > 0 && <div className="orchestration-deps">
                <span>{t("missions.board.requires")}</span>
                {task.depends_on.map(parentId => {
                  const parent = graph.byId.get(parentId);
                  if (!parent) return <span key={parentId}>{t("missions.board.missing")}</span>;
                  return <button type="button" key={parentId} onClick={() => focusTask(parentId)}>
                    <DependencyLabel task={parent} />
                    {(parentTitles?.get(parent.title) ?? 0) > 1 &&
                      ` · ${t("missions.board.planOrder", { position: parent.ordinal + 1 })}`}
                  </button>;
                })}
              </div>}
              {children && <details>
                <summary>{t("missions.board.next")} · {children.tasks.length}</summary>
                {children.tasks.map(child => <button type="button" key={child.id}
                  onClick={() => focusTask(child.id)}>
                  {child.title}
                  {(children.titleCounts.get(child.title) ?? 0) > 1 &&
                    ` · ${t("missions.board.planOrder", { position: child.ordinal + 1 })}`}
                </button>)}
              </details>}
              <div className="orchestration-controls">
                {active && task.state !== "succeeded" && task.state !== "superseded" &&
                  <button type="button" disabled={disconnected} aria-expanded={managedId === task.id}
                    ref={managedId === task.id ? manageButton : null}
                    onClick={() => {
                      processTrigger.current = null;
                      if (managedId === task.id) heading.current?.focus();
                      else setManagedId(task.id);
                    }}
                    {...taskActionLabel(task, t(task.state === "failed" ? "missions.board.recoveryOptions" : "missions.board.manage"))} />}
                {decision && <button type="button" className="primary" disabled={disconnected}
                  onClick={() => openDecision(decision)} {...taskActionLabel(task, t("missions.board.decide"))} />}
                {!decision && task.state === "blocked" && <button type="button"
                  onClick={() => open(task.id, false)} {...taskActionLabel(task, t("missions.board.blockedDetails"))} />}
                {messageTargetAcceptsInput(mission, task) && <button type="button" disabled={disconnected}
                  onClick={() => open(task.id, true)} {...taskActionLabel(task, t("missions.detail.instruct"))} />}
                <button type="button" onClick={() => openTab(task)} {...taskActionLabel(task, t("missions.workspace.openTab"))} />
              </div>
            </article>;
          })}
        </section>)}
      </div>}
  </section>;
}

function SequentialQueue({ missionId }: { missionId: string }) {
  const { t } = useI18n();
  const batch = useMissionBatch(s => s.batch);
  if (batch?.mode !== "sequential" || !batch.entries.some(entry => entry.mission.id === missionId)) return null;
  const waiting = batch.entries.flatMap(({ mission, status }, index) =>
    status === "waiting" ? [{ mission, position: index + 1 }] : []);
  if (!waiting.length) return null;
  const title = t("missions.board.queue", { count: waiting.length });
  return <section className="orchestration-queue" aria-label={title}>
    <strong role="status">{title}</strong>
    {batch.failure && <p>{t("missions.batch.failed", { title: batch.failure.mission.title || t("missions.tabTitle") })}</p>}
    <ol>{waiting.map(({ mission, position }) =>
      <li key={mission.id} value={position} aria-current={mission.id === missionId || undefined}>
        {mission.title || t("missions.tabTitle")} · {mission.repository_path}
        {" "}<button type="button" onClick={() => batch.removeWaiting(mission.id)}
          aria-label={t("missions.board.removeQueuedMission", { title: mission.title || t("missions.tabTitle"), position })}>
          {t("missions.board.removeQueued")}
        </button>
      </li>)}</ol>
  </section>;
}

const DependencyLabel = memo(function DependencyLabel({ task }: { task: Task }) {
  const { t } = useI18n();
  const state = useMissionStore(s => selectPrimaryRun(s, task)?.state);
  const status = taskStatusDisplay(task.state, state && LIVE_RUN_STATES.includes(state) ? state : null);
  return <>{status.glyph} {task.title} · {t(status.labelKey)}</>;
});

const Execution = memo(function Execution({ task, registerTitle, open, disconnected, waiting }: {
  task: Task;
  waiting?: boolean;
  disconnected: boolean;
  registerTitle?: (taskId: string, element: HTMLButtonElement | null) => void;
  open?: Props["open"];
}) {
  const titleRef = useCallback((element: HTMLButtonElement | null) => registerTitle?.(task.id, element), [registerTitle, task.id]);
  const onOpenActivity = open && (() => open(task.id, false));
  const { t } = useI18n();
  const statusId = useId();
  const [titleFocused, setTitleFocused] = useState(false);
  const run = useMissionStore(s => selectPrimaryRun(s, task));
  const binding = run?.binding_snapshot;
  const model = run?.observed_model ?? run?.requested_model ?? binding?.model_id;
  const live = run && LIVE_RUN_STATES.includes(run.state);
  const failed = task.state === "failed" && run?.state === "failed";
  const succeeded = task.state === "succeeded" && run?.state === "succeeded";
  const cancelled = task.state === "cancelled" && run?.state === "cancelled";
  const supersededWithHistory = task.state === "superseded" && !!run;
  const failureCode = failed ? run.failure_code : null;
  const status = taskStatusDisplay(task.state, live ? run.state : null);
  const recovery = task.state === "blocked" && task.blocked_code === "outcome_unknown" &&
    (run?.state === "unknown" || run?.state === "interrupted") ? run : null;
  return <>
    {registerTitle && <button type="button" className="orchestration-title" aria-describedby={waiting ? `${statusId} ${statusId}-order` : statusId}
      ref={titleRef} onFocus={() => setTitleFocused(true)} onBlur={() => setTitleFocused(false)}
      onClick={onOpenActivity}>{task.title}</button>}
    <div>{status.glyph} <span id={statusId} aria-live={titleFocused ? "polite" : undefined}>
      {t(status.labelKey)}{recovery && !recovery.reconciliation_ref && ` · ${runStateLabel(t, recovery.state)}`}
    </span> · {roleLabel(t, task.role)}</div>
    {run && <small className="muted">{[!live && t("missions.board.lastRun"),
      binding && runtimeNames[binding.runtime], binding?.provider_id, model,
      t("missions.team.attempt", { n: run.attempt })].filter(Boolean).join(" · ")}</small>}
    {run && binding && binding.runtime !== "fake" && run.exec_id && <ProcessStatus run={run} disconnected={disconnected} />}
    {task.state === "running" && run && (run.state === "prepared" || run.state === "starting" || run.state === "running") &&
      <RunningActivity run={run} />}
    {failureCode && <small>{missionError(t, { code: failureCode, message: "" }).message}</small>}
    {task.state !== "cancelled" && !recovery?.reconciliation_ref && task.blocked_code && task.blocked_code !== failureCode &&
      <small>{blockedReasonLabel(t, task.blocked_code)}</small>}
    {failed && !failureCode && !task.blocked_code && <small>{t("missions.outcome.failedNoCode")}</small>}
    {(live || failed || succeeded || cancelled || supersededWithHistory) && onOpenActivity && <button type="button" onClick={onOpenActivity}
      {...taskActionLabel(task, t(live ? "missions.board.openActivity" : "missions.detail.tab.activity"))} />}
    {onOpenActivity && (failed || succeeded) && run?.result_ref &&
      <RunResult key={run.id} task={task} artifact={run.result_ref} />}
    {waiting && <small className="muted" id={statusId + "-order"} aria-live={titleFocused ? "polite" : undefined}>
      {t("missions.board.planOrder", { position: task.ordinal + 1 })}
    </small>}
  </>;
});
