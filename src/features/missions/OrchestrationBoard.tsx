import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { missionError } from "./errors";
import { sessionFailure, sessionResult } from "./codexSession";
import { useArtifactText } from "./viewUtils";
import { attemptInternalLabel, blockedReasonLabel, matchesTaskWords, missionStateLabelKey, modelText, normalizeDebugCode, roleLabel, runStateLabel, runtimeNames, taskStatusDisplay, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { matchesQueuedDraft, useMissionBatch } from "./missionBatchStore";
import { RunningActivity, useMissionModelIndex } from "./TeamList";
import { hasPendingAssignment, pendingModelLabel, runModelDisplay, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { BoardTaskActions } from "./RunDetail";
import { AutomaticWaitText } from "./RateLimitNotice";
import { CliProcesses, ProcessStatus } from "./CliProcesses";
import { displayRun, LIVE_RUN_STATES, matchesTaskInput, planningSetupFailureKey, runReportLabelKey, selectLiveRunCount, selectPreviousInternalFailure, selectPrimaryRun, selectTaskList, taskDecisions } from "./selectors";
import { useEditWaits } from "./useEditWaits";
import { repairDisplay, useRepairLinks } from "./useRepairLinks";
import { useMissionStore, type MissionStoreState } from "./store";
import { MissionCrew, useCrewAttention, useCrewWork, type CrewTask, type FocusCrewTask, type OpenCrewTask } from "./MissionCrew";
import { useBindingCatalog } from "./usePendingBinding";
import { MissionFlow } from "./MissionFlow";
import { BoardOverview } from "./BoardOverview";
import { ParallelWork } from "./ParallelWork";
import { BoardEditWaitLinks, type OpenBoardChat } from "./TaskPrerequisites";
import { TeamConversation, type AddressTeamTask } from "./TeamConversation";
import type { FlowResultTarget } from "./flowEvidence";
import { automaticWaitKey, canOpenModelChoice, laneFor, lanes, modelChoiceTarget, needsModelChoice, sameModelHold, waitsForDependency,
  type Lane, type ModelChoiceTarget } from "./orchestrationLanes";
import { fleetReturnsToSpaces, openBoardOffice, openMissionFleet } from "./entryPoints";
import { openNewMissionFrom } from "./followUp";
import { rememberBoardSeat, useMissionUiStore, type BoardFilter, type BoardJumpSource, type EditChatLink, type MissionUiState } from "./uiStore";
import { RunResult, taskActionLabel } from "./RunResult";
import "./orchestrationBoard.css";

type Props = {
  mission: Mission;
  decisions: readonly Decision[];
  disconnected: boolean;
  open: OpenCrewTask;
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
  const focusCrew = useRef<FocusCrewTask | null>(null);
  const links = useRef(new Map<string, HTMLButtonElement>());
  const restoreCardFocus = useRef<{ taskId: string; activity: boolean } | null>(null);
  const registerTitle = useCallback((taskId: string, element: HTMLButtonElement | null) => {
    if (element) links.current.set(taskId, element);
    else {
      const focused = document.activeElement;
      const title = links.current.get(taskId);
      const activity = focused?.hasAttribute("data-board-activity") === true &&
        focused.closest("[data-board-task]") === title?.closest("[data-board-task]");
      if (activity || title === focused) restoreCardFocus.current = { taskId, activity };
      links.current.delete(taskId);
    }
  }, []);
  const savedFilter = useMissionUiStore(s => s.getUi(mission.id).boardFilter);
  const backToSpaces = useWorkbenchStore(fleetReturnsToSpaces);
  const savedQuery = useMissionUiStore(s => s.getUi(mission.id).boardQuery);
  const jump = useMissionUiStore(s => s.perMission[mission.id]?.boardJump);
  const officeReturn = useMissionUiStore(s => s.perMission[mission.id]?.officeReturn);
  const overviewRequested = useMissionUiStore(s => s.perMission[mission.id]?.boardOverview) === true;
  const overviewSeat = useMissionUiStore(s => s.perMission[mission.id]?.boardOverviewSeat);
  const overviewMode = overviewRequested && !(returnTo?.crewRole || returnTo?.seatTab || returnTo?.modelChoice ||
    returnTo?.chatRunId || returnTo?.processRunId || returnTo?.replyMessageId);
  const filter = jump?.showAll ? "all" : savedFilter;
  const query = jump?.showAll ? "" : savedQuery;
  const pausedFilters = jump?.showAll && [
    savedQuery.trim() && `“${savedQuery.trim()}”`,
    savedFilter !== "all" && t(savedFilter),
  ].filter(Boolean).join(" · ");
  const patchUi = useMissionUiStore(s => s.patchUi);
  const search = useRef<HTMLInputElement>(null);
  const taskList = useRef<HTMLDetailsElement>(null);
  const listToggle = useRef<HTMLElement>(null);
  const listOpen = useMissionUiStore(s => s.perMission[mission.id]?.boardListOpen);
  const overviewToggle = useRef<HTMLButtonElement>(null);
  const listFallback = () => overviewMode ? overviewToggle.current : taskList.current?.open ? search.current : listToggle.current;
  const flowLink = (id: string) => {
    const buttons = board.current?.querySelectorAll<HTMLButtonElement>(".mission-flow [data-flow-locate]");
    return buttons && [...buttons].find(button => button.dataset.flowLocate === id);
  };
  const openBoardChat = (source: "flow" | "card" | "crew"): OpenBoardChat => (id, waitingId, runId) => {
    if (!waitingId) {
      addressTask.current?.(id);
      return;
    }
    addressTask.current?.(id, undefined, { waitingId, board: { source, taskId: id, runId } });
  };
  const restoreEditFocus = (waitingId: string, { source, taskId, runId }: NonNullable<EditChatLink["board"]>) => {
    if (source === "crew") {
      if (!focusCrew.current?.(taskId, { waitingId, action: "chat", runId })) listFallback()?.focus();
      return;
    }
    const title = source === "flow" ? flowLink(waitingId) : taskList.current?.open ? links.current.get(waitingId) : undefined;
    const row = title?.closest(source === "flow" ? ".mission-flow-task" : "[data-board-task]");
    const buttons = row?.querySelectorAll<HTMLButtonElement>("[data-instruct-run]");
    const contact = buttons && [...buttons].find(button =>
      button.dataset.instructRun === runId && button.dataset.contactOwner === taskId);
    const flow = source === "flow" ? board.current?.querySelector(".mission-flow") : null;
    (contact ?? title ?? flow?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
      ?? flow?.querySelector<HTMLButtonElement>('[aria-current="step"]') ?? listFallback())?.focus();
  };
  const revealTasks = () => {
    if (taskList.current) taskList.current.open = true;
  };
  const applyFilters = (boardFilter: BoardFilter, boardQuery: string) => {
    revealTasks();
    patchUi(mission.id, { boardFilter, boardQuery, boardJump: undefined });
  };
  const returnFromJump = () => {
    const source = jump?.source;
    const returnSeat = jump?.returnSeat;
    if (jump?.collapseOnReturn && taskList.current) taskList.current.open = false;
    flushSync(() => {
      patchUi(mission.id, { boardJump: undefined, ...(jump?.collapseOnReturn && { boardListOpen: false }) });
      if (source?.kind === "card") {
        if (dependencies.byId.has(source.taskId)) rememberBoardSeat(mission.id, source.taskId);
      } else if (returnSeat && officeReturn?.taskId === jump?.taskId &&
        !officeReturn?.source && !officeReturn?.chat && dependencies.byId.has(returnSeat.taskId)) {
        patchUi(mission.id, { officeReturn: returnSeat });
      }
    });
    if (source?.kind === "flow") {
      const flow = board.current?.querySelector(".mission-flow");
      const link = flowLink(source.anchor);
      // Keep the original row even after a second hop, or when a completed prerequisite disappears.
      const parents = source.parentId
        ? link?.closest(".mission-flow-task")?.querySelectorAll<HTMLButtonElement>("[data-flow-parent]") : undefined;
      const parent = parents && [...parents].find(button => button.dataset.flowParent === source.parentId);
      const overflow = parent?.closest("details");
      if (overflow) overflow.open = true;
      (parent ?? link ?? flow?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
        ?? flow?.querySelector<HTMLButtonElement>('[aria-current="step"]') ?? listFallback())?.focus();
    } else if (source?.kind === "crew") {
      const back = source.waitingId ? { waitingId: source.waitingId, action: "card" as const } : undefined;
      if (!focusCrew.current?.(source.taskId, back)) listFallback()?.focus();
    } else if (source?.kind === "chat") {
      const chat = board.current?.querySelector(".team-talk");
      const link = [...chat?.querySelectorAll<HTMLButtonElement>("[data-chat-locate]") ?? []]
        .find(button => button.dataset.chatLocate === source.anchor);
      const overflow = link?.closest("details");
      if (overflow) overflow.open = true;
      const peer = source.anchor.startsWith("parent:peer:") ? chat?.querySelector<HTMLButtonElement>("[data-edit-others]")
        ?? chat?.querySelector<HTMLButtonElement>("[data-chat-back-waiting]") : undefined;
      const recipient = source.anchor.startsWith("parent:") ? chat?.querySelector("select") : undefined;
      (link ?? peer ?? recipient ?? chat?.querySelector<HTMLButtonElement>("header button") ?? listFallback())?.focus();
    } else {
      const title = source && links.current.get(source.taskId);
      (title ?? listFallback())?.focus();
    }
  };
  const needle = overviewMode ? "" : query.trim().normalize("NFC").toLowerCase();
  const focusTask = (taskId: string, origin?: BoardJumpSource) => {
    const wasClosed = !taskList.current?.open;
    revealTasks();
    rememberBoardSeat(mission.id, taskId);
    const showAll = !!jump?.showAll || (!links.current.has(taskId) && (filter !== "all" || !!needle));
    const fromSection = !!origin && origin.kind !== "card";
    if (showAll || fromSection || jump) {
      // 여러 선행·후속 카드를 거쳐도 처음 출발한 위치로 돌아간다.
      const source = jump && !fromSection ? jump.source : origin;
      const recipient = origin?.kind === "chat" && useMissionUiStore.getState().getUi(mission.id).teamChat?.target;
      const returnSeat = recipient ? { taskId: recipient, chat: officeReturn?.taskId === recipient ? officeReturn.chat : undefined }
        : !fromSection ? jump?.returnSeat : undefined;
      const collapseOnReturn = fromSection ? wasClosed : jump?.collapseOnReturn;
      flushSync(() => patchUi(mission.id, { boardListOpen: true, boardJump: {
        taskId, showAll, source, returnSeat, ...(collapseOnReturn && { collapseOnReturn }),
      } }));
    }
    links.current.get(taskId)?.focus();
  };
  // Pin each shortcut to the assignment and attempt the user saw.
  const [panel, setPanel] = useState<{ id: string; picker: ModelChoiceTarget | "manual" | null } | null>(null);
  const managedId = panel?.id;
  const actions = useRef<HTMLFieldSetElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const processTrigger = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const active = ["running", "paused", "pausing"].includes(mission.state) && !mission.archived_at;
  const tasks = useMissionStore(s => selectTaskList(s, mission.id));
  // A lost connection can leave only the list summary. No tasks then means not read yet, not an empty mission.
  const unread = useMissionStore(s => {
    const sync = s.sync[mission.id];
    return sync && !sync.hasSnapshot ? (sync.error === null ? "loading" : "failed") : null;
  });
  // The roster and chat refer to the same assignments, even before the first run.
  const bindingIds = useMemo(() => disconnected ? [] : [
    ...mission.role_bindings.flatMap(entry => [entry.primary_binding_id, ...(entry.pool_binding_ids ?? [])]),
    ...tasks.flatMap(task => task.binding_id ? [task.binding_id] : []),
  ], [disconnected, mission.role_bindings, tasks]);
  const catalog = useBindingCatalog(bindingIds, 0, tasks);
  const { models, failed: catalogFailed, retry: retryCatalog } = catalog;
  const modelIndex = useMissionModelIndex(tasks, mission.role_bindings, models, !!needle, boardModelText);
  const assignmentFor = (task: Task) => models?.get(teamBindingId(task, mission.role_bindings) ?? "");
  const selectStatuses = useMemo(() => {
    // 동기화 알림만 바뀌면 작업 목록과 실행 정보가 같으므로 필터용 상태를 재사용한다.
    let cached: { runs: MissionStoreState["runs"]; labels: TaskStatusDisplay["labelKey"][] } | undefined;
    return (s: MissionStoreState) => {
      if (cached?.runs === s.runs) return cached.labels;
      const labels = tasks.map(task => {
        const state = task.state === "running" || task.state === "cancelled"
          ? displayRun(task, selectPrimaryRun(s, task))?.state : null;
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
  const pending = useMemo(() => taskDecisions(dependencies.byId, decisions), [dependencies, decisions]);
  const repairs = useRepairLinks(mission.id, pending);
  const editing = useEditWaits(disconnected ? undefined : mission, dependencies.byId, pending, repairs);
  // Search narrows the card lanes. Crew status and outstanding requests cover the whole mission.
  const overview = useMemo(() => {
    const { waitingForPlan, sources } = repairs;
    const work: CrewTask[] = [];
    const filters = new Set<BoardFilter>();
    const counts = { waiting: 0, done: 0, failed: 0, blocked: 0 };
    for (const [index, task] of tasks.entries()) {
      const decision = pending.get(task.id);
      const repairOwner = waitingForPlan.get(task.id);
      if (repairOwner) {
        const status = repairDisplay(task).labelKey;
        filters.add(status);
        work.push({ task, repairOwner, lane: "waiting", status });
        counts.waiting++;
        continue;
      }
      const applying = repairs.applying.has(task.id);
      const status = applying ? repairDisplay(task).labelKey
        : decision && matchesTaskInput(task, decision) && statuses[index] === "missions.taskStatus.running"
        ? "missions.taskStatus.awaitingInput" : statuses[index];
      const lane = applying && !decision ? "waiting"
        : status === "missions.taskStatus.awaitingInput" ? "attention"
        : status === "missions.runState.stopping" && !decision
          ? "running" : laneFor(task, pending.has(task.id));
      const repairSources = sources.get(task.id);
      const editWait = lane === "waiting" ? editing.get(task.id) : undefined;
      filters.add(editWait ? "missions.team.editWait" : status);
      work.push({ task, lane, status, decision, repairSources, editWait });
      if (lane === "waiting") counts.waiting++;
      if (task.state === "succeeded" && !applying) counts.done++;
      if (task.state === "failed") counts.failed++;
      if (task.state === "blocked" && lane === "attention") counts.blocked++;
    }
    return { pending, counts, work, filters };
  }, [tasks, statuses, pending, repairs, editing]);
  const crewWork = useCrewWork(mission.state, overview.work);
  const workById = useMemo(() => new Map(crewWork.map(item => [item.task.id, item])), [crewWork]);
  const crewAttention = useCrewAttention(mission.id, workById, decisions, dependencies.children);
  const graph = useMemo(() => {
    const words = needle.split(/\s+/);
    const missionText = [mission.title, mission.repository_path].join(" ").normalize("NFC").toLowerCase();
    const taskWords = words.filter(word => word.startsWith("#") || !missionText.includes(word));
    const groups: Record<Lane, Task[]> = { attention: [], running: [], waiting: [], finished: [] };
    let firstHiddenFailure: Task | undefined;
    let hiddenFailures = 0;
    for (const { task, lane, status, editWait } of overview.work) {
      const visible = filter === "missions.board.hideCompleted"
        ? task.state !== "succeeded" || status === "missions.requiredRepair.applyPending"
        : filter === "all" || (editWait ? "missions.team.editWait" : status) === filter;
      if (visible && (!taskWords.length || matchesTaskWords(task.ordinal, taskWords,
        [task.title, task.role, roleLabel(t, task.role), modelIndex[task.id]].join(" ").normalize("NFC").toLowerCase(),
        task.contract.allowed_paths, editWait))) {
        groups[lane].push(task);
      } else if (task.state === "failed") {
        firstHiddenFailure ??= task;
        hiddenFailures++;
      }
    }
    return { ...dependencies, ...overview, groups, firstHiddenFailure, hiddenFailures };
  }, [dependencies, overview, filter, needle, mission.title, mission.repository_path, modelIndex, t]);
  const { firstHiddenFailure } = graph;
  // 상세를 보는 사이 상태가 바뀌어 카드가 필터 밖으로 이동할 수 있다.
  const pendingReturn = useRef<string | undefined>(undefined);
  // The office can close over an already mounted board. Honor that selection
  // once, even if revealing its card requires temporarily lifting a filter.
  useLayoutEffect(() => {
    if (overviewRequested && !overviewMode) patchUi(mission.id, { boardOverview: false });
    if (overviewMode) {
      pendingReturn.current = undefined;
      restoreCardFocus.current = null;
      setPanel(null);
      if (returnTo) {
        board.current?.querySelector<HTMLButtonElement>("[data-overview-seat][aria-pressed=true]")?.focus();
      }
      return;
    }
    if (!returnTo || returnTo.crewRole || returnTo.processRunId) return;
    if (returnTo.seatTab && focusCrew.current?.(returnTo.taskId)) return;
    if (returnTo.replyMessageId && board.current?.querySelector(".reply-issues")) return;
    if (returnTo.modelChoice) {
      processTrigger.current = null;
      pendingReturn.current = undefined;
      const item = workById.get(returnTo.taskId);
      const current = canOpenModelChoice(mission, item) && sameModelHold(returnTo.modelChoice, item?.task);
      if (!current) useWorkbenchStore.getState().setToast(t("missions.board.choiceChanged"));
      setPanel(item ? { id: returnTo.taskId, picker: current && !disconnected ? returnTo.modelChoice : null } : null);
      if (!item) listFallback()?.focus();
      return;
    }
    const chatting = returnTo.chatRunId && addressTask.current?.(returnTo.taskId, returnTo.chatRunId);
    pendingReturn.current = chatting ? undefined : returnTo.taskId;
  }, [returnTo, overviewMode, overviewRequested, mission.id, patchUi]);
  useLayoutEffect(() => {
    if (overviewMode) return;
    const taskId = pendingReturn.current;
    // A live status change may hide the visited card and its return action.
    const target = taskId ?? jump?.taskId;
    if (target && graph.byId.has(target) && !links.current.has(target) && !jump?.showAll) {
      patchUi(mission.id, { boardJump: { ...jump, taskId: target, showAll: true } });
      return;
    }
    if (taskId) {
      pendingReturn.current = undefined;
      revealTasks();
      // 필터를 잠시 푼 뒤 다른 카드의 상세에서 돌아오면 복원 버튼도 그 카드로 옮긴다.
      if (jump?.showAll && (!jump.source || jump.source.kind === "card") &&
          jump.taskId !== taskId && links.current.has(taskId)) {
        patchUi(mission.id, { boardJump: { ...jump, taskId } });
      }
      (links.current.get(taskId) ?? search.current)?.focus();
    } else if (restoreCardFocus.current && document.activeElement === document.body) {
      // 열이 바뀌면 같은 동작으로, 필터 밖으로 사라지면 검색창으로 돌아간다.
      const { taskId, activity } = restoreCardFocus.current;
      const title = links.current.get(taskId);
      const record = activity ? title?.closest("[data-board-task]")?.querySelector<HTMLButtonElement>("[data-board-activity]") : null;
      (record ?? title ?? search.current)?.focus();
    }
    restoreCardFocus.current = null;
    if (jump && !graph.byId.has(jump.taskId)) patchUi(mission.id, { boardJump: undefined });
  });
  const visibleLanes = lanes.filter(lane => graph.groups[lane].length > 0);
  // 마지막 카드의 상태가 바뀌어도 선택한 필터와 빈 결과 안내를 유지한다.
  const options = [...new Set<BoardFilter>(["all", "missions.board.hideCompleted", ...overview.filters, filter])];
  // 상태 변경으로 카드가 다른 열로 이동해도 조작 중인 대상과 요청 상태를 유지한다.
  const managed = active && managedId ? graph.byId.get(managedId) : undefined;
  const officeTask = officeReturn?.taskId ? dependencies.byId.get(officeReturn.taskId) : undefined;
  const resumeChat = officeReturn?.chat && officeTask?.active_run_id === officeReturn.chat.runId;
  const managedRunState = useMissionStore(s => managed && displayRun(managed, selectPrimaryRun(s, managed))?.state);
  const currentId = managed?.id;
  const held = panel?.picker && panel.picker !== "manual" ? panel.picker : null;
  const chatTarget = useMissionUiStore(s => {
    const chat = s.perMission[mission.id]?.teamChat;
    return held?.queue && chat?.expanded ? chat.target : undefined;
  });
  const currentChoice = (choice: ModelChoiceTarget, item?: CrewTask) => !!item &&
    canOpenModelChoice(mission, item, !!choice.queue) &&
    sameModelHold(choice, item.task, teamBindingId(item.task, mission.role_bindings));
  const stalePicker = !!held && (!currentChoice(held, workById.get(held.id)) ||
    (!!held.queue && (disconnected || chatTarget !== held.id)));
  const returnToChat = () => {
    const trigger = processTrigger.current;
    processTrigger.current = null;
    setPanel(null);
    const focused = document.activeElement;
    if (focused !== document.body && focused !== heading.current && !actions.current?.contains(focused)) return;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus();
    else (board.current?.querySelector<HTMLElement>(".team-editor select") ??
      board.current?.querySelector<HTMLElement>(".team-talk > header button"))?.focus();
  };
  useLayoutEffect(() => {
    if (!panel) return;
    if (stalePicker && held?.queue) return returnToChat();
    if (!currentId) setPanel(null);
    else if (stalePicker) {
      // A different window may have already resolved this hold.
      setPanel({ id: currentId, picker: null });
      if (document.activeElement === document.body) heading.current?.focus();
    } else if (held) {
      (actions.current?.querySelector<HTMLElement>(".mission-reassign-picker") ?? heading.current)?.focus();
    }
  }, [panel, currentId, stalePicker, held]);
  useLayoutEffect(() => {
    if (currentId && !actions.current?.contains(document.activeElement)) heading.current?.focus();
  }, [currentId]);

  const manage = (taskId: string, trigger: HTMLButtonElement, choice?: ModelChoiceTarget) => {
    rememberBoardSeat(mission.id, taskId);
    processTrigger.current = trigger;
    const item = workById.get(taskId);
    if (choice && !disconnected && currentChoice(choice, item)) {
      if (held?.queue && !stalePicker && choice.queue && held.id === taskId) {
        (actions.current?.querySelector<HTMLElement>('[data-model-option][aria-pressed="true"]:not(:disabled)') ??
          actions.current?.querySelector<HTMLElement>(".mission-reassign-picker") ?? heading.current)?.focus();
        return;
      }
      setPanel({ id: taskId, picker: choice });
    } else if (!choice && !disconnected && item && needsModelChoice(mission, item)) {
      setPanel({ id: taskId, picker: modelChoiceTarget(item.task) });
    } else if (managedId === taskId) heading.current?.focus();
    else setPanel({ id: taskId, picker: null });
  };

  const changeView = (boardOverview: boolean) => {
    if (boardOverview === overviewMode) return;
    setPanel(null);
    processTrigger.current = null;
    patchUi(mission.id, { boardOverview, boardJump: undefined });
    if (board.current) board.current.scrollTop = 0;
  };

  return <section ref={board} className="orchestration-board" aria-label={t("missions.workspace.board")}>
    <div className="orchestration-summary">
      <div className="board-view-switch" role="group" aria-label={t("missions.workspace.board")}>
        <button ref={overviewToggle} type="button" data-testid="board-overview" aria-pressed={overviewMode} onClick={() => changeView(true)}>
          {t("missions.board.overview")}
        </button>
        <button type="button" data-testid="board-detailed" aria-pressed={!overviewMode} onClick={() => changeView(false)}>
          {t("missions.board.detailed")}
        </button>
      </div>
      <button type="button" onClick={openMissionFleet}>
        {backToSpaces ? <>← {t("missions.fleet.backToSpaces")}</> : t("missions.fleet.title")}
      </button>
      {!officeReturn?.source && <button type="button" data-testid="board-open-office"
        title={officeTask && `#${officeTask.ordinal + 1} · ${officeTask.title}`}
        onClick={() => openBoardOffice(mission.id)}>
        {t(resumeChat ? "missions.office.continueInOffice"
          : officeReturn?.taskId && (officeReturn.recordId || officeReturn.trackedRunId) ? "missions.office.backToRecord"
          : officeTask ? "missions.office.showSeat" : "missions.office.title")}
        {officeTask && ` · #${officeTask.ordinal + 1}`}
      </button>}
      {!overviewMode && mission.state === "failed" && firstHiddenFailure && (
        <button type="button" onClick={() => focusTask(firstHiddenFailure.id)}>
          {t("missions.board.showHiddenFailures", { count: graph.hiddenFailures })}
        </button>
      )}
      {mission.state === "failed" && (
        <button type="button" disabled={disconnected} onClick={() => void openNewMissionFrom(mission, "same-goal")}>
          {t("missions.outcome.sameGoal")}
        </button>
      )}
    </div>
    {/* The buttons above stay: they are the way back when the tasks cannot be read. */}
    {unread && !tasks.length ? <p role="status">
      {t(disconnected || unread === "failed" ? "missions.sync.failed" : "missions.sync.loading")}
    </p> : <>
    <ParallelWork key={"parallel-" + mission.id} mission={mission} models={models} usage={catalog.usage} disconnected={disconnected} open={open} />
    {!overviewMode && <MissionFlow key={mission.id} mission={mission} work={crewWork} byId={dependencies.byId} manage={manage}
      crewAttention={crewAttention} decisions={decisions} disconnected={disconnected}
      focusTask={(taskId, anchor, parentId) => focusTask(taskId, { kind: "flow", anchor, parentId })}
      openResult={openResult} openDecision={openDecision} openChat={openBoardChat("flow")} />}
    {managed && <section className="orchestration-card" aria-labelledby={id + "-task"}>
      <div className="orchestration-summary">
        <h3 ref={heading} id={id + "-task"} tabIndex={-1}>
          {held && !stalePicker ? t("missions.board.chooseModel") + " · #" + (managed.ordinal + 1) : t("missions.board.manage")} · {managed.title}
        </h3>
        <button type="button" onClick={() => {
          setPanel(null);
          const trigger = processTrigger.current;
          processTrigger.current = null;
          const source = trigger?.isConnected && !trigger.disabled ? trigger : manageButton.current;
          if (source && !source.disabled) {
            if (taskList.current?.contains(source)) revealTasks();
            source.focus();
          } else if (overviewMode) {
            board.current?.querySelector<HTMLButtonElement>("[data-overview-seat][aria-pressed=true]")?.focus();
          } else focusTask(managed.id);
        }}>{t("missions.common.close")}</button>
      </div>
      <Execution task={managed} bindingId={teamBindingId(managed, mission.role_bindings)} assigned={assignmentFor(managed)} path={mission.repository_path} base={mission.base_oid}
        editing={!!workById.get(managed.id)?.editWait}
        inRepair={!!workById.get(managed.id)?.repairOwner || workById.get(managed.id)?.status === "missions.requiredRepair.applyPending"}
        disconnected={disconnected} inputPending={workById.get(managed.id)?.status === "missions.taskStatus.awaitingInput"} />
      <fieldset ref={actions} className="mission-action-guard" disabled={disconnected}>
        <BoardTaskActions key={managed.id} task={managed} catalog={catalog} mission={mission} onOpenLead={openLead}
          pickerMode={held && !stalePicker ? (held.queue ? "queueChat" : "model") : panel?.picker === "manual" ? "manual" : null}
          onPickerOpenChange={open => {
            if (!open && held?.queue) return returnToChat();
            // The fleet dialog that opened this picker is no longer mounted.
            if (!open && held && !processTrigger.current?.isConnected && actions.current?.contains(document.activeElement)) {
              heading.current?.focus();
            }
            setPanel(current => current?.id === managed.id
              ? { id: managed.id, picker: open ? "manual" : null } : current);
          }}
          onFocusTask={() => heading.current?.focus()} />
      </fieldset>
      {managed.state === "failed" && managedRunState === "failed" &&
        <button type="button" onClick={() => open(managed.id, false)}
          {...taskActionLabel(managed, t("missions.detail.tab.activity"))} />}
      {managedRunState && LIVE_RUN_STATES.includes(managedRunState) &&
        <button type="button" onClick={() => open(managed.id, false)}
          {...taskActionLabel(managed, t("missions.board.openActivity"))} />}
    </section>}

    {catalogFailed && <div className="mission-catalog-error" role="alert">
      {t("missions.office.catalogError")}
      <button type="button" onClick={() => { listFallback()?.focus({ preventScroll: true }); retryCatalog(); }}>
        {t("missions.detail.refreshBindings")}
      </button>
    </div>}
    {overviewMode ? tasks.length > 0 && <BoardOverview key={mission.id} mission={mission} work={crewWork}
      attention={crewAttention} done={graph.counts.done} models={models}
      selectedId={officeReturn?.source ? overviewSeat ?? officeTask?.id : officeTask?.id}
      select={taskId => {
        setPanel(null);
        if (officeReturn?.source) patchUi(mission.id, { boardOverviewSeat: taskId });
        else rememberBoardSeat(mission.id, taskId);
      }}
      open={open} manage={active ? manage : undefined} openDecision={openDecision} disconnected={disconnected} />
    : <TeamConversation key={"team-" + mission.id} addressRef={addressTask} mission={mission} tasks={tasks} disconnected={disconnected}
      returnReplyId={returnTo?.replyMessageId}
      comparingTaskId={held?.queue && !stalePicker ? currentId : undefined} closeComparison={returnToChat}
      boardModels={models ?? null} refreshBoardModels={retryCatalog} manage={manage}
      showCrewTask={(id, back) => focusCrew.current?.(id, back) ?? false} restoreEditFocus={restoreEditFocus}
      workById={workById} decisions={decisions} openDecision={openDecision} incomingNote={returnTo?.chatNote}
      focusTask={(taskId, anchor) => focusTask(taskId, { kind: "chat", anchor: anchor ?? "parent" })}
      renderCrew={(speakers, rosterId) => <MissionCrew speakers={speakers} rosterId={rosterId} attention={crewAttention}
        mission={mission} work={crewWork} decisions={decisions} models={models} disconnected={disconnected}
        returnTo={returnTo?.crewRole ? { taskId: returnTo.taskId, role: returnTo.crewRole } : undefined}
        manage={active ? manage : undefined} done={graph.counts.done}
        focusRef={focusCrew} focusTask={(id, waitingId) => focusTask(id, { kind: "crew", taskId: id, waitingId })}
        openChat={openBoardChat("crew")}
        openDecision={openDecision} open={open} successors={graph.children} />} />}
    <SequentialQueue key={"queue-" + mission.id} missionId={mission.id} fallback={overviewMode ? overviewToggle : listToggle} />
    {!tasks.length && <p>{mission.state === "draft"
      ? t("missions.draft.empty", { start: t("missions.draft.start") })
      : t("missions.detail.noTasks", { lead: t("missions.workspace.lead") })}</p>}
    {!overviewMode && <details className="board-task-list" ref={taskList} key={"list-" + mission.id} open={listOpen}
      onToggle={event => {
        if (event.target === event.currentTarget && listOpen !== event.currentTarget.open)
          patchUi(mission.id, { boardListOpen: event.currentTarget.open });
      }}>
      <summary ref={listToggle}>{t("missions.board.taskList", {
        count: visibleLanes.reduce((count, lane) => count + graph.groups[lane].length, 0),
        total: tasks.length,
      })}<span>{t("missions.board.taskTools")}</span></summary>
      <div className="orchestration-summary">
        <input ref={search} type="search" value={query} onChange={event => applyFilters(filter, event.currentTarget.value)}
          aria-label={t("missions.board.search")} placeholder={t("missions.board.search")} />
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
        <div className="board-counts" role="status" aria-label={t("missions.board.summary")}>
          <span>{t("missions.board.waitingCount", { count: graph.counts.waiting })}</span>
          <strong>{t("missions.team.liveCount", { count: live })}</strong>
          <span>{t("missions.team.doneCount", { count: graph.counts.done })}</span>
          <span>{t("missions.board.failedCount", { count: graph.counts.failed })}</span>
          <span>{t("missions.taskStatus.blocked")} {graph.counts.blocked}</span>
          <span>{t("missions.create.parallel")} · {mission.policy.max_parallel_runs}</span>
          <span>{t("missions.team.decisionCount", { count: decisions.length })}</span>
        </div>
      </div>
      <CliProcesses missionId={mission.id} tasks={graph.byId} active={active} disconnected={disconnected}
        open={open} manage={manage} returnRunId={returnTo?.processRunId}
        openRecord={run => useMissionUiStore.getState().selectTask(mission.id, run.task_id,
          { from: "board", runId: run.id, process: true })} />
      {!tasks.length ? null : !visibleLanes.length ? <p>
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
              const chooseModel = needsModelChoice(mission, workById.get(task.id));
              const { repairOwner, repairSources, status, editWait: wait } = workById.get(task.id) ?? {};
              const children = graph.children.get(task.id);
              const parentTitles = task.depends_on.length > 1 ? new Map<string, number>() : null;
              if (parentTitles) {
                for (const parentId of task.depends_on) {
                  const parent = graph.byId.get(parentId);
                  if (parent) parentTitles.set(parent.title, (parentTitles.get(parent.title) ?? 0) + 1);
                }
              }
              return <article key={task.id} className="orchestration-card" data-board-task={task.id} aria-label={task.title}>
                <Execution task={task} bindingId={teamBindingId(task, mission.role_bindings)} assigned={assignmentFor(task)} path={mission.repository_path} base={mission.base_oid}
                  editing={!!wait}
                  managingFailure={managed?.id === task.id && task.state === "failed"} readDiagnostic={!!listOpen}
                  open={open} registerTitle={registerTitle} disconnected={disconnected}
                  inRepair={!!repairOwner || (!!repairSources && task.state === "succeeded")}
                  waiting={lane === "waiting" && !repairOwner && !repairSources && !wait} inputPending={status === "missions.taskStatus.awaitingInput"} />
                {wait && <BoardEditWaitLinks source="card" wait={wait} waitingId={task.id} search={needle}
                  disconnected={disconnected} decisions={decisions} openDecision={openDecision} openChat={openBoardChat("card")}
                  locate={id => focusTask(id, { kind: "card", taskId: task.id })} />}
                {jump?.taskId === task.id && <button type="button" className="orchestration-restore" onClick={returnFromJump}>
                  ← {t(jump.source?.kind === "flow" ? "missions.flow.title"
                    : jump.source?.kind === "crew" ? "missions.crew.title"
                    : jump.source?.kind === "chat" ? "missions.talk.team" : "missions.board.restoreFilters")}
                </button>}
                {task.depends_on.length > 0 && <div className="orchestration-deps">
                  <span>{t("missions.board.requires")}</span>
                  {task.depends_on.map(parentId => {
                    const parent = graph.byId.get(parentId);
                    if (!parent) return <span key={parentId}>{t("missions.board.missing")}</span>;
                    return <button type="button" key={parentId} onClick={() => focusTask(parentId, { kind: "card", taskId: task.id })}>
                      <DependencyLabel task={parent} repairOwner={workById.get(parent.id)?.repairOwner} />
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
                {repairSources && <details>
                  <summary>{t("missions.requiredRepair.source")} · {repairSources.length}</summary>
                  {repairSources.map(source => <button type="button" key={source.id} data-board-source={source.id}
                    onClick={() => focusTask(source.id, { kind: "card", taskId: task.id })}>
                    #{source.ordinal + 1} · {source.title}
                  </button>)}
                </details>}
                <div className="orchestration-controls">
                  {repairOwner && <button type="button" data-board-repair={repairOwner.id}
                    onClick={() => focusTask(repairOwner.id, { kind: "card", taskId: task.id })}
                    {...taskActionLabel(task, t("missions.requiredRepair.view"))} />}
                  {active && task.state !== "succeeded" && task.state !== "superseded" &&
                    <button type="button" disabled={disconnected} aria-expanded={managedId === task.id}
                      ref={managedId === task.id ? manageButton : null}
                      onClick={event => manage(task.id, event.currentTarget)}
                      {...taskActionLabel(task, t(chooseModel ? "missions.board.chooseModel"
                        : task.state === "failed" && !repairOwner ? "missions.board.recoveryOptions" : "missions.board.manage"))} />}
                  {decision && <button type="button" className="primary" disabled={disconnected}
                    onClick={() => openDecision(decision.id)} {...taskActionLabel(task,
                      t(decision.kind === "plan" && repairSources ? "missions.requiredRepair.review"
                        : decision.kind === "approval" ? "missions.talk.reviewApproval" : "missions.board.decide"))} />}
                  {!decision && !repairOwner && task.state === "blocked" && <button type="button"
                    onClick={() => open(task.id, false)} {...taskActionLabel(task, t("missions.board.blockedDetails"))} />}
                  {messageTargetAcceptsInput(mission, task) && <button type="button" disabled={disconnected}
                    onClick={() => open(task.id, true)} {...taskActionLabel(task, t("missions.detail.instruct"))} />}
                  <button type="button" onClick={() => openTab(task)} {...taskActionLabel(task, t("missions.workspace.openTab"))} />
                </div>
              </article>;
            })}
          </section>)}
        </div>}
    </details>}
    </>}
  </section>;
}

const SequentialQueue = memo(function SequentialQueue({ missionId, fallback }: {
  missionId: string;
  fallback: RefObject<HTMLElement | null>;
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
    (review.current ?? summary.current ?? fallback.current)?.focus();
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

const DependencyLabel = memo(function DependencyLabel({ task, repairOwner }: { task: Task; repairOwner?: Task }) {
  const { t } = useI18n();
  const state = useMissionStore(s => displayRun(task, selectPrimaryRun(s, task))?.state);
  const status = repairOwner ? repairDisplay(task) : taskStatusDisplay(task, state && LIVE_RUN_STATES.includes(state) ? state : null);
  return <>{status.glyph} {task.title} · {t(status.labelKey)}</>;
});

// 대기 배정과 실행 기록 모두 카드에 보이는 CLI·제공자·모델로 검색한다.
function boardModelText(binding?: OfficeBinding | null, model: string | null | undefined = binding?.model_id) {
  return [binding && runtimeNames[binding.runtime], binding?.provider_id, model,
    binding?.effort && "Effort " + binding.effort].filter(Boolean).join(" · ");
}

function CodexFailure({ artifact, effort, fallback }: {
  artifact: NonNullable<ReturnType<typeof sessionResult>>; effort?: string | null; fallback: string;
}) {
  const { t } = useI18n();
  const diagnostic = useArtifactText(artifact);
  return <small>{sessionFailure(t, diagnostic.text, effort) ?? fallback}</small>;
}

const Execution = memo(function Execution({ task, bindingId, assigned, path, base, registerTitle, open, disconnected, waiting, editing, inputPending, managingFailure, inRepair, readDiagnostic = true }: {
  editing?: boolean;
  readDiagnostic?: boolean;
  inRepair?: boolean;
  bindingId?: string;
  assigned?: OfficeBinding;
  managingFailure?: boolean;
  path: string;
  base: string;
  inputPending?: boolean;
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
  const run = useMissionStore(s => displayRun(task, selectPrimaryRun(s, task)));
  const binding = run?.binding_snapshot;
  const { model, labelKey } = runModelDisplay(run);
  const modelLabel = model && t(labelKey);
  const live = run && LIVE_RUN_STATES.includes(run.state);
  const pending = hasPendingAssignment(task, run, assigned);
  const process = !managingFailure && run && binding && binding.runtime !== "fake" && run.exec_id
    ? <ProcessStatus run={run} disconnected={disconnected} /> : null;
  const failed = task.state === "failed" && run?.state === "failed";
  const succeeded = task.state === "succeeded" && run?.state === "succeeded";
  const cancelled = task.state === "cancelled" && run?.state === "cancelled";
  const supersededWithHistory = task.state === "superseded" && !!run;
  // 충돌한 통합은 모델 없는 Git 실행이라, 함께 저장된 '모델 결과 오류' 코드는 원인이 아니다.
  const failureCode = failed && task.blocked_code !== "integration_conflict" ? run.failure_code : null;
  const diagnostic = readDiagnostic && failed && !disconnected ? sessionResult(run) : null;
  // The management panel already shows the CLI failure with its recovery actions.
  const hasCliNotice = !open && failureCode === "PROVIDER_UNAVAILABLE" && binding && binding.runtime !== "fake";
  const planSetupFailure = planningSetupFailureKey(task, run);
  // 실패한 행만 구독 안에서 작업 상태를 읽는다 — 동기화 알림마다 300개 행이 다시 읽지 않게.
  const previousFailure = useMissionStore(s => failed ? selectPreviousInternalFailure(s, task, run) : null);
  const showHistory = pending || (inRepair && failed);
  const report = useMissionStore(s => showHistory && run && runReportLabelKey(s.decisions, task, run));
  const status = inRepair ? repairDisplay(task)
    : taskStatusDisplay(task, live ? run.state : null, inputPending);
  const automatic = automaticWaitKey(task);
  const recovery = task.state === "blocked" && task.blocked_code === "outcome_unknown" &&
    (run?.state === "unknown" || run?.state === "interrupted") ? run : null;
  return <>
    {registerTitle && <button type="button" className="orchestration-title" aria-describedby={waiting ? `${statusId} ${statusId}-order` : statusId}
      ref={titleRef} onFocus={() => setTitleFocused(true)} onBlur={() => setTitleFocused(false)}
      title={`#${task.ordinal + 1} · ${task.title}`} onClick={onOpenActivity}>{task.title}</button>}
    <div>{status.glyph} <span id={statusId} aria-live={titleFocused ? "polite" : undefined}>
      {automatic && !disconnected ? <AutomaticWaitText task={task} /> : t(editing ? "missions.team.editWait" : status.labelKey)}
      {recovery && !recovery.reconciliation_ref && ` · ${runStateLabel(t, recovery.state)}`}
    </span> · {roleLabel(t, task.role)}</div>
    {pending && bindingId && <small className="board-assignment">
      {t(pendingModelLabel(task))} · {boardModelText(assigned) || t("missions.office.modelUnknown")}
    </small>}
    {!managingFailure && run && (showHistory ? <details className="board-previous-run" key={run.id}>
      <summary>{t("missions.board.lastRun")} · {t("missions.team.attempt", { n: run.attempt })}</summary>
      <small>{[modelLabel, modelText(binding, model), report ? t(report) : runStateLabel(t, run.state)].filter(Boolean).join(" · ")}</small>
      {inRepair && failed && <small>{failureCode === "INTERNAL" ? attemptInternalLabel(t, run)
        : failureCode ? missionError(t, { code: failureCode, message: "" }).message
        : t("missions.outcome.failedNoCode")}</small>}
      {process}
    </details> : <small className="muted">{[!live && t("missions.board.lastRun"), modelLabel,
      boardModelText(binding, model), t("missions.team.attempt", { n: run.attempt })].filter(Boolean).join(" · ")}</small>)}
    {!showHistory && process}
    {task.state === "running" && run && (run.state === "prepared" || run.state === "starting" || (run.state === "running" && !inputPending)) &&
      <RunningActivity run={run} />}
    {!inRepair && !managingFailure && !hasCliNotice && failureCode && (diagnostic && !planSetupFailure
      ? <CodexFailure artifact={diagnostic} effort={binding?.effort} fallback={missionError(t, { code: failureCode, message: "" }).message} />
      : <small>{planSetupFailure
      ? t(planSetupFailure, { missionId: task.mission_id, path, commit: base.slice(0, 12) })
      : previousFailure ? t("missions.detail.repeatedInternal")
      : failureCode === "INTERNAL" ? t("missions.detail.internalFailure")
      : missionError(t, { code: failureCode, message: "" }).message}</small>)}
    {!inRepair && !managingFailure && !planSetupFailure && !automatic && !waitsForDependency(task) && task.state !== "cancelled" && !recovery?.reconciliation_ref && task.blocked_code && normalizeDebugCode(task.blocked_code) !== failureCode &&
      <small>{blockedReasonLabel(t, task.blocked_code)}</small>}
    {!inRepair && !managingFailure && failed && !failureCode && !task.blocked_code && <small>{t("missions.outcome.failedNoCode")}</small>}
    {(live || failed || succeeded || cancelled || supersededWithHistory) && onOpenActivity && <button type="button" onClick={onOpenActivity}
      data-board-activity=""
      {...taskActionLabel(task, t(live ? "missions.board.openActivity" : "missions.detail.tab.activity"))} />}
    {onOpenActivity && (failed || succeeded) && run?.result_ref &&
      <RunResult key={run.id} task={task} artifact={run.result_ref} />}
    {/* 실행 관리에서 최신 시도가 직전 시도로 이동해도 열어 둔 원문과 초점은 해당 실행에 남긴다. */}
    {!open && failed && [run, previousFailure].map(item => {
      if (!item) return null;
      const previous = item.id !== run.id ? runModelDisplay(item) : null;
      if (!previous && !item.result_ref) return null;
      return <div key={item.id} className={previous ? "board-previous-run" : undefined}>
        {previous && <small>{[t("missions.talk.previousRun"), t("missions.team.attempt", { n: item.attempt }),
          previous.model && t(previous.labelKey), boardModelText(previous.binding, previous.model)].filter(Boolean).join(" · ")}</small>}
        {item.result_ref && <RunResult task={task} artifact={item.result_ref} attempt={previous ? item.attempt : undefined} />}
      </div>;
    })}
    {waiting && <small className="muted" id={statusId + "-order"} aria-live={titleFocused ? "polite" : undefined}>
      {t("missions.board.planOrder", { position: task.ordinal + 1 })}
    </small>}
  </>;
});
