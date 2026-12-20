import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { missionError } from "./errors";
import { blockedReasonLabel, missionStateLabelKey, roleLabel, runStateLabel, runtimeNames, taskStatusDisplay, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { matchesQueuedDraft, useMissionBatch } from "./missionBatchStore";
import { RunningActivity } from "./TeamList";
import { BoardTaskActions } from "./RunDetail";
import { CliProcesses, ProcessStatus } from "./CliProcesses";
import { LIVE_RUN_STATES, selectLiveRunCount, selectPrimaryRun, selectTaskList, taskDecisions } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { MissionCrew, useCrewWork, type CrewTask } from "./MissionCrew";
import { MissionFlow } from "./MissionFlow";
import { TeamConversation, type AddressTeamTask } from "./TeamConversation";
import type { FlowResultTarget } from "./flowEvidence";
import { laneFor, lanes, waitsForDependency, type Lane } from "./orchestrationLanes";
import { fleetReturnsToSpaces, openBoardOffice, openMissionFleet } from "./entryPoints";
import { openNewMissionFrom } from "./followUp";
import { useMissionUiStore, type BoardFilter, type BoardJumpSource, type MissionUiState } from "./uiStore";
import { RunResult, taskActionLabel } from "./RunResult";
import "./orchestrationBoard.css";

type Props = {
  mission: Mission;
  decisions: readonly Decision[];
  disconnected: boolean;
  open: (id: string, instruct: boolean, crewRole?: string) => void;
  returnTo?: MissionUiState["boardOrigin"];
  openDecision: (id: string) => void;
  openLead: () => void;
  openResult?: (target: FlowResultTarget) => void;
  openTab: (task: Task) => void;
};

export function OrchestrationBoard({ mission, decisions, disconnected, open, returnTo, openDecision, openLead, openResult, openTab }: Props) {
  const { t } = useI18n();
  const id = useId();
  const board = useRef<HTMLElement>(null);
  const addressTask = useRef<AddressTeamTask | null>(null);
  const links = useRef(new Map<string, HTMLButtonElement>());
  const restoreTitle = useRef<string | null>(null);
  const registerTitle = useCallback((taskId: string, element: HTMLButtonElement | null) => {
    if (element) links.current.set(taskId, element);
    else {
      if (links.current.get(taskId) === document.activeElement) restoreTitle.current = taskId;
      links.current.delete(taskId);
    }
  }, []);
  const savedFilter = useMissionUiStore(s => s.getUi(mission.id).boardFilter);
  const backToSpaces = useWorkbenchStore(fleetReturnsToSpaces);
  const savedQuery = useMissionUiStore(s => s.getUi(mission.id).boardQuery);
  const jump = useMissionUiStore(s => s.perMission[mission.id]?.boardJump);
  const officeReturn = useMissionUiStore(s => s.perMission[mission.id]?.officeReturn);
  const filter = jump?.showAll ? "all" : savedFilter;
  const query = jump?.showAll ? "" : savedQuery;
  const pausedFilters = jump?.showAll && [
    savedQuery.trim() && `“${savedQuery.trim()}”`,
    savedFilter !== "all" && t(savedFilter),
  ].filter(Boolean).join(" · ");
  const patchUi = useMissionUiStore(s => s.patchUi);
  const search = useRef<HTMLInputElement>(null);
  const applyFilters = (boardFilter: BoardFilter, boardQuery: string) =>
    patchUi(mission.id, { boardFilter, boardQuery, boardJump: undefined });
  const returnFromJump = () => {
    flushSync(() => patchUi(mission.id, { boardJump: undefined }));
    const source = jump?.source;
    if (source?.kind === "flow") {
      const flow = board.current?.querySelector(".mission-flow");
      const buttons = flow?.querySelectorAll<HTMLButtonElement>("[data-flow-locate]");
      const link = buttons && [...buttons].find(button => button.dataset.flowLocate === source.anchor);
      // Keep the original row even after a second hop, or when a completed prerequisite disappears.
      const parents = source.parentId
        ? link?.closest(".mission-flow-task")?.querySelectorAll<HTMLButtonElement>("[data-flow-parent]") : undefined;
      const parent = parents && [...parents].find(button => button.dataset.flowParent === source.parentId);
      const overflow = parent?.closest("details");
      if (overflow) overflow.open = true;
      (parent ?? link ?? flow?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
        ?? flow?.querySelector<HTMLButtonElement>('[aria-current="step"]') ?? search.current)?.focus();
    } else if (source?.kind === "chat") {
      const chat = board.current?.querySelector(".team-talk");
      const link = [...chat?.querySelectorAll<HTMLButtonElement>("[data-chat-locate]") ?? []]
        .find(button => button.dataset.chatLocate === source.anchor);
      const overflow = link?.closest("details");
      if (overflow) overflow.open = true;
      const recipient = source.anchor.startsWith("parent:") ? chat?.querySelector("select") : undefined;
      (link ?? recipient ?? chat?.querySelector<HTMLButtonElement>("header button") ?? search.current)?.focus();
    } else {
      const title = source && links.current.get(source.taskId);
      (title ?? search.current)?.focus();
    }
  };
  const needle = query.trim().normalize("NFC").toLowerCase();
  const focusTask = (taskId: string, origin?: BoardJumpSource) => {
    const showAll = !!jump?.showAll || (!links.current.has(taskId) && (filter !== "all" || !!needle));
    const fromSection = origin?.kind === "flow" || origin?.kind === "chat";
    if (showAll || fromSection || jump) {
      // 여러 선행·후속 카드를 거쳐도 처음 출발한 위치로 돌아간다.
      const source = jump && !fromSection ? jump.source : origin;
      flushSync(() => patchUi(mission.id, { boardJump: { taskId, showAll, source } }));
    }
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
        return taskStatusDisplay(task, state && LIVE_RUN_STATES.includes(state) ? state : null).labelKey;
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
    const pending = taskDecisions(dependencies.byId, decisions);
    const work: CrewTask[] = [];
    const counts = { waiting: 0, done: 0, failed: 0, blocked: 0 };
    for (const [index, task] of tasks.entries()) {
      const decision = pending.get(task.id);
      const status = decision?.kind === "approval" && statuses[index] === "missions.taskStatus.running"
        ? "missions.taskStatus.awaitingInput" : statuses[index];
      const lane = status === "missions.taskStatus.awaitingInput" ? "attention"
        : status === "missions.runState.stopping" && !decision
          ? "running" : laneFor(task, pending.has(task.id));
      work.push({ task, lane, status, decision });
      if (lane === "waiting") counts.waiting++;
      if (task.state === "succeeded") counts.done++;
      if (task.state === "failed") counts.failed++;
      if (task.state === "blocked" && !waitsForDependency(task)) counts.blocked++;
    }
    return { pending, counts, work };
  }, [tasks, decisions, statuses, dependencies]);
  const crewWork = useCrewWork(mission.state, overview.work);
  const workById = useMemo(() => new Map(crewWork.map(item => [item.task.id, item])), [crewWork]);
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
  // 상세를 보는 사이 상태가 바뀌어 카드가 필터 밖으로 이동할 수 있다.
  const pendingReturn = useRef<string | undefined>(undefined);
  // The office can close over an already mounted board. Honor that selection
  // once, even if revealing its card requires temporarily lifting a filter.
  useLayoutEffect(() => {
    if (!returnTo || returnTo.crewRole) return;
    const chatting = returnTo.chatRunId && addressTask.current?.(returnTo.taskId, returnTo.chatRunId);
    pendingReturn.current = chatting ? undefined : returnTo.taskId;
  }, [returnTo]);
  useLayoutEffect(() => {
    const taskId = pendingReturn.current;
    // A live status change may hide the visited card and its return action.
    const target = taskId ?? jump?.taskId;
    if (target && graph.byId.has(target) && !links.current.has(target) && !jump?.showAll) {
      patchUi(mission.id, { boardJump: { ...jump, taskId: target, showAll: true } });
      return;
    }
    if (taskId) {
      pendingReturn.current = undefined;
      (links.current.get(taskId) ?? search.current)?.focus();
    } else if (restoreTitle.current && document.activeElement === document.body) {
      links.current.get(restoreTitle.current)?.focus();
    }
    restoreTitle.current = null;
    if (jump && !graph.byId.has(jump.taskId)) patchUi(mission.id, { boardJump: undefined });
  });
  const visibleLanes = lanes.filter(lane => (filter === "all" && !needle) || graph.groups[lane].length > 0);
  // 마지막 카드의 상태가 바뀌어도 선택한 필터와 빈 결과 안내를 유지한다.
  const options = [...new Set<BoardFilter>(["all", "missions.board.hideCompleted", ...statuses, filter])];
  // 상태 변경으로 카드가 다른 열로 이동해도 조작 중인 대상과 요청 상태를 유지한다.
  const managed = active && managedId ? graph.byId.get(managedId) : undefined;
  const officeTask = officeReturn?.taskId ? dependencies.byId.get(officeReturn.taskId) : undefined;
  const resumeChat = officeReturn?.chat && officeTask?.active_run_id === officeReturn.chat.runId;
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

  return <section ref={board} className="orchestration-board" aria-label={t("missions.workspace.board")}>
    <MissionFlow key={mission.id} mission={mission} work={crewWork} workById={workById} byId={dependencies.byId}
      decisions={decisions} disconnected={disconnected}
      focusTask={(taskId, anchor, parentId) => focusTask(taskId, { kind: "flow", anchor, parentId })}
      openResult={openResult} openDecision={openDecision} openChat={id => addressTask.current?.(id)} />
    <TeamConversation key={"team-" + mission.id} addressRef={addressTask} mission={mission} tasks={tasks} disconnected={disconnected}
      workById={workById} decisions={decisions} openDecision={openDecision} incomingNote={returnTo?.chatNote}
      focusTask={(taskId, anchor) => focusTask(taskId, { kind: "chat", anchor: anchor ?? "parent" })} />
    <MissionCrew mission={mission} work={crewWork} decisions={decisions} disconnected={disconnected}
      returnTo={returnTo?.crewRole ? { taskId: returnTo.taskId, role: returnTo.crewRole } : undefined}
      manage={active ? manage : undefined} done={graph.counts.done} focusTask={focusTask} openDecision={openDecision} open={open} successors={graph.children} />
    <div className="orchestration-summary" role="status" aria-atomic="true">
      <button type="button" onClick={openMissionFleet}>
        {backToSpaces ? <>← {t("missions.fleet.backToSpaces")}</> : t("missions.fleet.title")}
      </button>
      {!officeReturn?.source && <button type="button" data-testid="board-open-office"
        title={officeTask?.title}
        onClick={() => openBoardOffice(mission.id)}>
        {t(resumeChat ? "missions.office.continueInOffice" : officeTask ? "missions.office.showSeat" : "missions.office.title")}
      </button>}
      {mission.state === "failed" && (
        <button type="button" disabled={disconnected} onClick={() => void openNewMissionFrom(mission, "same-goal")}>
          {t("missions.outcome.sameGoal")}
        </button>
      )}
      <input ref={search} type="search" value={query} onChange={event => applyFilters(filter, event.currentTarget.value)}
        aria-label={t("missions.list.search")} placeholder={t("missions.list.search")} />
      <select aria-label={t("missions.list.filterAria")} value={filter} onChange={event => {
        const selected = options.find(key => key === event.currentTarget.value);
        if (selected !== undefined) applyFilters(selected, query);
      }}>
        {options.map(key => <option key={key} value={key}>{t(key === "all" ? "missions.team.filter.all" : key)}</option>)}
      </select>
      {jump?.showAll && <div className="orchestration-peek">
        <span>{t("missions.board.showingAll")} <strong>{pausedFilters}</strong></span>
        <button type="button" onClick={returnFromJump}>{t("missions.board.restoreFilters")}</button>
        <button type="button" onClick={() => {
          applyFilters("all", "");
          search.current?.focus();
        }}>{t("missions.board.keepAll")}</button>
      </div>}
      <span>{t("missions.board.waitingCount", { count: graph.counts.waiting })}</span>
      <strong>{t("missions.team.liveCount", { count: live })}</strong>
      <span>{t("missions.team.doneCount", { count: graph.counts.done })}</span>
      <span>{t("missions.board.failedCount", { count: graph.counts.failed })}</span>
      <span>{t("missions.taskStatus.blocked")} {graph.counts.blocked}</span>
      <span>{t("missions.create.parallel")} · {mission.policy.max_parallel_runs}</span>
      <span>{t("missions.team.decisionCount", { count: decisions.length })}</span>
    </div>
    <SequentialQueue key={mission.id} missionId={mission.id} search={search} />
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
      <Execution task={managed} disconnected={disconnected} approvalPending={graph.pending.get(managed.id)?.kind === "approval"} />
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
          applyFilters("all", "");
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
              <Execution task={task} open={open} registerTitle={registerTitle} disconnected={disconnected}
                waiting={lane === "waiting"} approvalPending={decision?.kind === "approval"} />
              {jump?.taskId === task.id && <button type="button" className="orchestration-restore" onClick={returnFromJump}>
                ← {t(jump.source?.kind === "flow" ? "missions.flow.title"
                  : jump.source?.kind === "chat" ? "missions.talk.team" : "missions.board.restoreFilters")}
              </button>}
              {task.depends_on.length > 0 && <div className="orchestration-deps">
                <span>{t("missions.board.requires")}</span>
                {task.depends_on.map(parentId => {
                  const parent = graph.byId.get(parentId);
                  if (!parent) return <span key={parentId}>{t("missions.board.missing")}</span>;
                  return <button type="button" key={parentId} onClick={() => focusTask(parentId, { kind: "card", taskId: task.id })}>
                    <DependencyLabel task={parent} />
                    {(parentTitles?.get(parent.title) ?? 0) > 1 &&
                      ` · ${t("missions.board.planOrder", { position: parent.ordinal + 1 })}`}
                  </button>;
                })}
              </div>}
              {children && <details>
                <summary>{t("missions.board.next")} · {children.tasks.length}</summary>
                {children.tasks.map(child => <button type="button" key={child.id}
                  onClick={() => focusTask(child.id, { kind: "card", taskId: task.id })}>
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
                  onClick={() => openDecision(decision.id)} {...taskActionLabel(task,
                    t(decision.kind === "approval" ? "missions.talk.reviewApproval" : "missions.board.decide"))} />}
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

const SequentialQueue = memo(function SequentialQueue({ missionId, search }: {
  missionId: string;
  search: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useI18n();
  const batch = useMissionBatch(s => s.batch);
  const recovery = useMissionBatch(s => s.recovery);
  const [removalError, setRemovalError] = useState<{ recovery: NonNullable<typeof recovery>; title: string } | null>(null);
  const notice = useId();
  const review = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const waiting = useMemo(() => {
    if (batch?.mode !== "sequential" || !batch.entries.some(entry => entry.mission.id === missionId)) return;
    return batch.entries.flatMap(({ mission, status, missing }, index) =>
      status === "waiting" ? [{ mission, missing, position: index + 1 }] : []);
  }, [batch, missionId]);
  const latest = useMissionStore(useShallow(s => waiting?.map(({ mission }) => s.missions[mission.id])));
  const failure = batch?.failure?.mission;
  const failedTitle = useMissionStore(s => failure && (s.missions[failure.id] ?? failure).title);
  useLayoutEffect(() => {
    // 제외 또는 자동 시작으로 행이 사라져도 다음 제외 버튼에 초점을 두지 않는다.
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    (review.current ?? summary.current ?? search.current)?.focus();
  });
  if (removalError && removalError.recovery === recovery) {
    return <div className="orchestration-queue">
      <p role="alert" id={notice}>{t("missions.board.removeUnconfirmed", { title: removalError.title })}</p>
      <button type="button" ref={review} aria-describedby={notice} onClick={openMissionFleet}>
        {t("missions.fleet.title")}
      </button>
    </div>;
  }
  if (!batch || !waiting?.length || !latest) return null;
  const title = t("missions.board.queue", { count: waiting.length });
  const titleCounts = new Map<string, number>();
  const rows = waiting.map(({ mission, missing, position }, index) => {
    const current = latest[index] ?? mission;
    const name = current.title || t("missions.tabTitle");
    titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1);
    return { current, name, position, changed: !matchesQueuedDraft(mission, latest[index], missing) };
  });
  return <section className="orchestration-queue" aria-label={title}
    onFocus={event => { focused.current = event.target; }}
    onBlur={event => { if (event.relatedTarget) focused.current = null; }}>
    <strong ref={summary} role="status" tabIndex={-1}>{title}</strong>
    {failure && <>
      <p id={notice} role="alert">
        {t(rows[0].changed ? "missions.batch.failedBlocked" : "missions.batch.failed", { title: failedTitle || t("missions.tabTitle") })}
      </p>
      <button type="button" aria-describedby={notice} onClick={openMissionFleet}>{t("missions.fleet.title")}</button>
    </>}
    <ol>{rows.map(({ current, name, position, changed }) => {
      const duplicate = titleCounts.get(name) !== 1;
      const label = duplicate ? [name, current.repository_path, current.id].join(" · ") : name;
      const warningId = changed ? `${notice}-queued-${position}` : undefined;
      return <li key={current.id} value={position} aria-current={current.id === missionId || undefined}>
        {label}{!duplicate && <> · {current.repository_path}</>}
        {" "}<button type="button" aria-describedby={warningId} onClick={event => {
          focused.current = event.currentTarget;
          batch.removeWaiting(current.id);
          const pending = useMissionBatch.getState().recovery;
          if (pending) setRemovalError({ recovery: pending, title: label });
        }}
          aria-label={t("missions.board.removeQueuedMission", { title: label, position })}>
          {t("missions.board.removeQueued")}
        </button>
        {changed && <div id={warningId} role="alert">
          {current.archived_at ? <>{t("missions.list.group.archived")} · </> :
            current.state !== "draft" && <>{t(missionStateLabelKey(current.state))} · </>}
          {t("missions.batch.queueChanged", { title: label })}
        </div>}
      </li>;
    })}</ol>
  </section>;
});

const DependencyLabel = memo(function DependencyLabel({ task }: { task: Task }) {
  const { t } = useI18n();
  const state = useMissionStore(s => selectPrimaryRun(s, task)?.state);
  const status = taskStatusDisplay(task, state && LIVE_RUN_STATES.includes(state) ? state : null);
  return <>{status.glyph} {task.title} · {t(status.labelKey)}</>;
});

const Execution = memo(function Execution({ task, registerTitle, open, disconnected, waiting, approvalPending }: {
  approvalPending?: boolean;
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
  const status = taskStatusDisplay(task, live ? run.state : null, approvalPending);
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
    {task.state === "running" && run && (run.state === "prepared" || run.state === "starting" || (run.state === "running" && !approvalPending)) &&
      <RunningActivity run={run} />}
    {failureCode && <small>{missionError(t, { code: failureCode, message: "" }).message}</small>}
    {!waitsForDependency(task) && task.state !== "cancelled" && !recovery?.reconciliation_ref && task.blocked_code && task.blocked_code !== failureCode &&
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
