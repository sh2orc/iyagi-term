import { type ReactNode, type Ref, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { compactBlockedReason, failureAttemptLabel, modelText, roleLabel, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { BoardEditWaitLinks, TaskContact, TaskModelAction, WaitingDecision, type ManageTask, type OpenBoardChat } from "./TaskPrerequisites";
import { useResultSaveStates } from "./lastOutput";
import { officeAssignment, officeExecution, teamAssignment, type OfficeBinding } from "./officeAssignment";
import { editWaitText, lanes, needsModelChoice, type EditWait, type Lane } from "./orchestrationLanes";
import { MoreEditPaths } from "./MoreEditPaths";
import { taskStage, waitingForQuota } from "./executionKind";
import { automaticWaitText } from "./RateLimitNotice";
import { currentFailedRun, decisionOrder, firstBlockingDecision, isTaskFailureDecision, matchesTaskInput, selectPrimaryRun, taskInputs } from "./selectors";
import { useMissionStore } from "./store";
import { rememberBoardSeat, useMissionUiStore, type SeatTab } from "./uiStore";

export type CrewTask = {
  task: Task;
  lane: Lane;
  status: TaskStatusDisplay["labelKey"] | NonNullable<ReturnType<typeof officeExecution>>["labelKey"];
  decision?: Decision;
  repairOwner?: Task;
  repairSources?: readonly Task[];
  editWait?: EditWait;
};
type Station = {
  role: Task["role"];
  bindingId?: string;
  /** CLIs that share this role's new tasks. A seat without a task names them all. */
  pool?: string[];
  current?: CrewTask;
  tasks: CrewTask[];
  succeeded: number;
};

export type OpenCrewTask = (id: string, instruct: boolean, crewRole?: string, seatTab?: SeatTab) => void;

type EditPeer = { task: Task; paths: readonly string[] };

type CrewActions = {
  mission: Mission;
  decisions: readonly Decision[];
  disconnected: boolean;
  successors: ReadonlyMap<string, { tasks: Task[] }>;
  open: OpenCrewTask;
  openChat: OpenBoardChat;
  openDecision: (id: string) => void;
  manage?: ManageTask;
};

// Keep the workflow and the team stations on the same live status, even while card filters are active.
export function useCrewWork(state: Mission["state"], work: CrewTask[]) {
  const running = useMemo(() => work.filter(item => item.task.state === "running"), [work]);
  const runs = useMissionStore(useShallow(store => running.map(item => selectPrimaryRun(store, item.task))));
  const saving = useResultSaveStates(runs);
  return useMemo(() => {
    if (!running.length) return work;
    let runIndex = 0;
    return work.map((source): CrewTask => {
      const { task } = source;
      if (task.state !== "running") return source;
      const index = runIndex++;
      const execution = officeExecution(state, task, officeAssignment(task, runs[index]).run, saving[index]);
      if (source.status === "missions.taskStatus.awaitingInput" && execution?.lane === "running") {
        return { ...source, status: "missions.taskStatus.awaitingInput", lane: "attention" };
      }
      return execution ? { ...source, status: execution.labelKey,
        lane: source.decision ? "attention" : execution.lane } : source;
    });
  }, [state, running, runs, saving, work]);
}

type EditReturn = { waitingId: string; action: "chat" | "card"; runId?: string };
export type FocusCrewTask = (taskId: string, back?: EditReturn) => boolean;

function decisionAction(decision: Decision, task?: Task) {
  if (isTaskFailureDecision(decision)) return "missions.board.recoveryOptions";
  if (decision.kind === "approval") return "missions.talk.reviewApproval";
  return task && matchesTaskInput(task, decision) ? "missions.talk.answer" : "missions.board.decide";
}

export function MissionCrew({ attention, speakers, rosterId, mission, work, decisions, models, done, focusTask, focusRef, openDecision, open, openChat, manage, disconnected, successors, returnTo }: CrewActions & {
  attention: CrewAttentionState;
  speakers?: ReadonlyMap<string, ReactNode>;
  rosterId?: string;
  work: CrewTask[];
  focusRef: Ref<FocusCrewTask>;
  models?: ReadonlyMap<string, OfficeBinding>;
  done: number;
  focusTask: (id: string, waitingId?: string) => void;
  returnTo?: { taskId: string; role: string };
}) {
  const { t } = useI18n();
  const prefix = useId() + "-crew-";
  const [selectedId, select] = useState<string | null>(returnTo?.taskId ?? null);
  const explore = (taskId: string) => {
    rememberBoardSeat(mission.id, taskId);
    select(taskId);
  };
  const compact = useMissionUiStore(state => state.getUi(mission.id).boardCompact);
  const candidate = mission.candidate_id;
  const hasChanges = useMissionStore(s => !!candidate && !!s.candidates[candidate]);
  const hasChecks = useMissionStore(s => !!candidate &&
    Object.values(s.verifications).some(check => check.candidate_id === candidate));
  const heading = useRef<HTMLHeadingElement>(null);
  const teamTitle = useRef<HTMLElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const editQueue = useRef<HTMLDetailsElement>(null);
  const focusedSeat = useRef<{ element: HTMLElement; card: HTMLElement; role: string } | null>(null);
  const origin = useRef<string | null>(returnTo?.role ?? null);
  const originTask = useRef(returnTo?.taskId);
  const { byId, editWaits, waiters, queue, priorities } = attention;
  const stations = useMemo(() => {
    const byRole = new Map<Task["role"], Station>();
    for (const entry of mission.role_bindings) {
      byRole.set(entry.role, { role: entry.role, bindingId: entry.primary_binding_id, pool: entry.pool_binding_ids, tasks: [], succeeded: 0 });
    }
    for (const item of work) {
      const { task } = item;
      const role = task.role;
      const seat: Station = byRole.get(role) ?? { role, tasks: [], succeeded: 0 };
      seat.tasks.push(item);
      if (item.task.state === "succeeded" && item.status !== "missions.requiredRepair.applyPending") seat.succeeded++;
      if (!seat.current || lanes.indexOf(item.lane) < lanes.indexOf(seat.current.lane)
        || (item.lane === "attention" && seat.current.lane === "attention" &&
          (priorities.get(task.id) ?? Infinity) < (priorities.get(seat.current.task.id) ?? Infinity))
        || (item.lane === "finished" && seat.current.lane === "finished" && item.task.updated_at > seat.current.task.updated_at)) {
        seat.current = item;
      }
      byRole.set(role, seat);
    }
    return [...byRole.values()];
  }, [mission.role_bindings, work, priorities]);
  const selected = selectedId ? byId.get(selectedId) : undefined;
  const station = selected && stations.find(seat => seat.role === selected.task.role);
  const currentId = selected?.task.id;
  useImperativeHandle(focusRef, () => (id: string, back?: EditReturn) => {
    // One owner can be linked from several rows. Return to the exact row
    // even when another owner has finished or the task list was filtered.
    if (back) {
      const { waitingId, action } = back;
      const queue = editQueue.current;
      const row = queue && [...queue.querySelectorAll<HTMLElement>("[data-edit-waiter]")]
        .find(item => item.dataset.editWaiter === waitingId);
      if (queue && row) {
        const selector = action === "chat" ? "[data-edit-chat]" : "[data-crew-owner]";
        const trigger = [...row.querySelectorAll<HTMLButtonElement>(selector)]
          .find(button => (button.dataset.editChat ?? button.dataset.crewOwner) === id &&
            (!back.runId || button.dataset.instructRun === back.runId));
        queue.open = true;
        if (action === "card") rememberBoardSeat(mission.id, waitingId);
        (trigger ?? row.querySelector<HTMLButtonElement>("[data-edit-task]"))?.focus();
        return true;
      }
      // Once released, follow the task that was waiting, even if it started.
      if (byId.has(waitingId)) id = waitingId;
    }
    const item = byId.get(id);
    if (!item) return false;
    rememberBoardSeat(mission.id, id);
    if (id === currentId) {
      heading.current?.focus();
      return true;
    }
    const seats = grid.current?.querySelectorAll<HTMLButtonElement>("[data-crew-task]");
    const visible = seats && [...seats].find(button => button.dataset.crewTask === id);
    if (visible) visible.focus();
    else {
      // Queued and completed tasks may only be visible inside their role's flow.
      origin.current = item.task.role ?? "auto";
      originTask.current = id;
      select(id);
    }
    return true;
  });
  useLayoutEffect(() => {
    if (currentId) heading.current?.focus();
    else if (origin.current) {
      const buttons = grid.current?.querySelectorAll<HTMLButtonElement>(`[data-flow-role="${origin.current}"]`);
      const seat = buttons && [...buttons].find(button => button.dataset.crewExplore === originTask.current);
      (seat ?? buttons?.[0] ?? grid.current)?.focus();
      origin.current = null;
      originTask.current = undefined;
      select(null);
    }
  }, [currentId]);
  useLayoutEffect(() => {
    // A request can close or a parallel worker can finish while its button has focus.
    const last = focusedSeat.current;
    if (!last || last.element.isConnected) return;
    focusedSeat.current = null;
    if (!grid.current || document.activeElement !== document.body) return;
    const sameTask = last.card.isConnected && last.card.querySelector<HTMLButtonElement>("[data-crew-task]");
    const sameRole = grid.current.querySelector<HTMLButtonElement>(`[data-flow-role="${last.role}"]`);
    (sameTask || sameRole || grid.current).focus({ preventScroll: true });
  });
  const currentDecision = selected?.decision;
  // A plan or budget gate can share a task with a live agent's question.
  const otherInput = selected && currentDecision && !matchesTaskInput(selected.task, currentDecision)
    ? taskInputs(selected.task, decisions)[0] : undefined;
  const repairOwner = selected?.repairOwner;
  const editGate = editWaits.length ? firstBlockingDecision(mission.id, decisions, id => byId.get(id)?.task) : undefined;
  const previewPaths = editWaits.length === 1 && editWaits[0].wait.length === 1
    ? editWaits[0].wait[0].paths : undefined;
  const editPeers = selected?.editWait?.map(({ owner, paths }) => ({ task: owner, paths }))
    ?? (currentId ? waiters.get(currentId) : undefined) ?? [];
  const view = { models, mission, focusTask, disconnected, prefix };
  const taskLink = (item: CrewTask, showRole = false) => <button type="button" key={item.task.id} className="crew-link"
    data-state={item.lane} data-flow-task={item.task.id} aria-pressed={selectedId === item.task.id}
    onClick={() => explore(item.task.id)}>
    <span>{item.task.ordinal + 1} · {item.decision ? t(`missions.banner.kind.${item.decision.kind}`)
      : item.editWait ? editWaitText(t, item.editWait) : t(item.status)}</span>
    <strong>{item.task.title}</strong>
    {showRole && <small>{roleLabel(t, item.task.role)}</small>}
  </button>;
  const related = (ids: string[], incoming: boolean) => <div className="crew-relations">
    <strong>{t(incoming ? "missions.board.requires" : "missions.board.next")} · {ids.length}</strong>
    {ids.length === 0 && <span aria-hidden="true">—</span>}
    {ids.map(id => {
      const item = byId.get(id);
      return item ? taskLink(item, true) : <span key={id}>{t("missions.board.missing")}</span>;
    })}
  </div>;
  return <section id={rosterId} className="mission-crew" aria-label={t("missions.crew.title")}>
    {stations.length > 0 && <DeskSymbols prefix={prefix} />}
    <div className="mission-crew-header">
      <strong ref={teamTitle} tabIndex={-1}>{t("missions.crew.title")}</strong>
      {disconnected && <span>{t("missions.office.unconfirmed")}</span>}
      {work.length > 0 && <span>{t("missions.office.progress", { done, total: work.length })}</span>}
      {!selected && stations.length > 0 && <button type="button" className="crew-density" aria-pressed={compact}
        onClick={() => useMissionUiStore.getState().patchUi(mission.id, { boardCompact: !compact })}>{t("missions.crew.compact")}</button>}
    </div>
    {work.length > 0 && <progress aria-label={t("missions.office.success")} max={work.length} value={done} />}
    {!!editWaits.length && <details ref={editQueue} className="crew-edit-waits">
      <summary>{t("missions.crew.editQueue", { count: editWaits.length })}
        {previewPaths && <> · <bdi>{previewPaths[0]}</bdi>
          {previewPaths.length > 1 && <> (+{previewPaths.length - 1})</>}</>}
      </summary>
      {editGate ? <p className="muted">{t("missions.board.editDecision")}{" "}
        <WaitingDecision source="crew" missionId={mission.id} decisions={decisions} open={openDecision}
          disabled={disconnected} owners={editWaits.flatMap(({ wait }) => wait.map(entry => entry.owner))} />
      </p> : <p className="muted">{t("missions.board.editResume")}</p>}
      {editWaits.map(({ task, wait }) => <div key={task.id} data-edit-waiter={task.id}>
        <button type="button" className="link" data-edit-task={task.id}
          aria-label={t("missions.crew.locate") + " · #" + (task.ordinal + 1) + " " + task.title}
          onClick={() => focusTask(task.id, task.id)}>#{task.ordinal + 1} {task.title} →</button>
        {messageTargetAcceptsInput(mission, task) && <button type="button" data-edit-chat={task.id}
          aria-label={t("missions.talk.direct") + " · #" + (task.ordinal + 1) + " " + task.title}
          onClick={() => openChat(task.id, task.id)}>{t("missions.talk.direct")} →</button>}
        <BoardEditWaitLinks source="crew" wait={wait} waitingId={task.id} locate={id => focusTask(id, task.id)}
          disconnected={disconnected} decisions={decisions} openDecision={openDecision} openChat={openChat} />
      </div>)}
    </details>}
    <CrewAttention key={mission.id} mission={mission} queue={queue} disconnected={disconnected} showingSeats={!selected} teamTitle={teamTitle}
      byId={byId} openDecision={openDecision} open={open} openChat={openChat} manage={manage} />
    {selected && station ? <div className="crew-flow" onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      select(null);
    }}>
      <div className="crew-flow-heading">
        <button type="button" onClick={() => select(null)}>← {t("missions.crew.back")}</button>
        <h3 ref={heading} tabIndex={-1}>{roleLabel(t, station.role)} · {t("missions.crew.flow")} · {station.tasks.length}
          <span className="mission-sr-only"> · #{selected.task.ordinal + 1} · {selected.task.title}</span>
        </h3>
      </div>
      {station.tasks.length > 1 && <div className="crew-parallel">{station.tasks.map(task => taskLink(task))}</div>}
      {!!editPeers.length && <div className="crew-edit-peers">
        <strong>{t(selected.editWait ? "missions.crew.waitingOnEdits" : "missions.crew.waitingOnMe")} · {editPeers.length}</strong>
        {editPeers.map(({ task, paths }) => <div key={task.id} className="edit-wait-scopes">
          <button type="button" className="link" data-edit-peer={task.id}
            onClick={() => explore(task.id)}>#{task.ordinal + 1} {task.title} · <bdi>{paths[0]}</bdi> →</button>
          {paths.length > 1 && <MoreEditPaths paths={paths} task={`#${task.ordinal + 1} ${task.title}`} />}
        </div>)}
      </div>}
      <div className="crew-path">
        {related(selected.task.depends_on, true)}
        <FlowArrow connected={selected.task.depends_on.length > 0} />
        <CrewStation {...view} seat={{ ...station, current: selected }} />
        <FlowArrow connected={successors.has(selected.task.id)} />
        {related(successors.get(selected.task.id)?.tasks.map(task => task.id) ?? [], false)}
      </div>
      <div className="crew-flow-actions">
        {repairOwner && <button type="button" data-crew-repair={repairOwner.id}
          onClick={() => explore(repairOwner.id)}>{t("missions.requiredRepair.view")} →</button>}
        {selected.repairSources?.map(source => <button type="button" key={source.id} data-crew-source={source.id}
          onClick={() => explore(source.id)}>{t("missions.requiredRepair.source")} · #{source.ordinal + 1} {source.title}</button>)}
        {currentDecision && <button key={currentDecision.id} type="button" className="primary" disabled={disconnected}
          onClick={() => openDecision(currentDecision.id)}>
          {t(currentDecision.kind === "plan" && selected.repairSources ? "missions.requiredRepair.review"
            : decisionAction(currentDecision, selected.task))}</button>}
        {otherInput && <button key={otherInput.id} type="button" disabled={disconnected}
          onClick={() => openDecision(otherInput.id)}>{t(decisionAction(otherInput, selected.task))}</button>}
        <TaskModelAction mission={mission} item={selected} disconnected={disconnected} manage={manage} />
        <button type="button" onClick={() => open(selected.task.id, false, origin.current ?? undefined)}>{t("missions.office.showDetail")}</button>
        {!speakers?.has(selected.task.id) && mission.state !== "draft" && messageTargetAcceptsInput(mission, selected.task) && <button type="button"
          onClick={() => openChat(selected.task.id)}>{t("missions.detail.instruct")}</button>}
      </div>
      {!!speakers?.size && <div className="team-speakers">{[...speakers.values()]}</div>}
    </div> : <div className="mission-crew-grid" ref={grid} tabIndex={-1} data-compact={compact || undefined}>
      {stations.flatMap(seat => {
        const key = seat.role ?? "auto";
        // Keep one place for the role's backlog, but never hide another live worker
        // behind a higher-priority question or failed task in the same role.
        const visible = [seat.current];
        let hiddenAlerts = 0;
        for (const item of seat.tasks) {
          if (item === seat.current) continue;
          if (item.task.state === "running" || item.task.state === "awaiting_input") visible.push(item);
          else if (item.lane === "attention" && (item.decision || priorities.has(item.task.id))) hiddenAlerts++;
        }
        return visible.map(current => <div key={current?.task.id ?? key} className="crew-seat"
          onFocusCapture={event => { focusedSeat.current = { element: event.target, card: event.currentTarget, role: key }; }}
          onBlurCapture={event => { if (event.relatedTarget) focusedSeat.current = null; }}>
          <CrewStation {...view} seat={{ ...seat, current }} compact={compact} parallel={visible.length > 1} open={open} />
          {current && speakers?.get(current.task.id)}
          {current && <div className="crew-seat-actions">
            <button type="button" data-flow-role={key} data-crew-explore={current.task.id} className="crew-explore"
              onClick={() => { origin.current = key; originTask.current = current.task.id; explore(current.task.id); }}>
              <span className="mission-sr-only">{roleLabel(t, seat.role)} · #{current.task.ordinal + 1} · {current.task.title}</span>
              {current === seat.current && hiddenAlerts > 0 && <span>{t("missions.board.attention")} {hiddenAlerts}</span>}
              {waiters.has(current.task.id) && <span>{t("missions.crew.editImpact", { count: waiters.get(current.task.id)!.length })}</span>}
              {t("missions.crew.flow")} {seat.tasks.length} ›
            </button>
            <TaskModelAction mission={mission} item={current} disconnected={disconnected} manage={manage} />
            {!speakers?.has(current.task.id) && <TaskContact source="crew" item={current} mission={mission} decisions={decisions} disconnected={disconnected}
              openDecision={openDecision} openChat={openChat} />}
            {current.task.state === "succeeded" && <>
              {hasChanges && <button type="button" data-seat-changes={current.task.id}
                aria-label={t("missions.detail.tab.changesAll") + " · #" + (current.task.ordinal + 1) + " " + current.task.title}
                onClick={() => open(current.task.id, false, undefined, "changes")}>{t("missions.detail.tab.changesAll")}</button>}
              {hasChecks && <button type="button" data-seat-checks={current.task.id}
                aria-label={t("missions.detail.tab.verificationAll") + " · #" + (current.task.ordinal + 1) + " " + current.task.title}
                onClick={() => open(current.task.id, false, undefined, "verification")}>{t("missions.detail.tab.verificationAll")}</button>}
            </>}
          </div>}
        </div>);
      })}
    </div>}
  </section>;
}

type CrewAttentionItem = {
  key: string;
  task?: Task;
  decision?: Decision;
  priority: number;
  impact: number;
  edits: number;
  status: string;
};

// The workflow and Check first share one queue, independent of card filters.
export function useCrewAttention(missionId: string, byId: ReadonlyMap<string, CrewTask>,
  decisions: readonly Decision[], successors: CrewActions["successors"]) {
  const { editWaits, waiters } = useMemo(() => {
    const editWaits: { task: Task; wait: EditWait }[] = [];
    const waiters = new Map<string, EditPeer[]>();
    for (const item of byId.values()) {
      const { task } = item;
      if (item.editWait) {
        editWaits.push({ task, wait: item.editWait });
        for (const { owner, paths } of item.editWait) {
          const peers = waiters.get(owner.id) ?? [];
          peers.push({ task, paths });
          waiters.set(owner.id, peers);
        }
      }
    }
    return { editWaits, waiters };
  }, [byId]);
  const queue = useMemo(() => {
    const entries: CrewAttentionItem[] = [];
    const covered = new Set<string>();
    const downstream = new Set<string>();
    const impact = (tasks: Task[]) => {
      const waiting = new Set<string>();
      const edits = new Set<string>();
      const chain = new Set<string>();
      for (const task of tasks) {
        if (task.state === "succeeded") continue;
        for (const peer of waiters.get(task.id) ?? []) edits.add(peer.task.id);
        const failed = task.state === "failed" && byId.get(task.id)?.lane === "attention";
        for (const next of successors.get(task.id)?.tasks ?? []) {
          if (next.state === "planned" || next.state === "blocked") waiting.add(next.id);
          if (failed && next.state === "blocked" && next.blocked_code === "dependency_failed") chain.add(next.id);
        }
      }
      // Set iteration visits newly added descendants once, including shared successors.
      for (const id of chain) {
        downstream.add(id);
        waiting.add(id);
        for (const next of successors.get(id)?.tasks ?? []) {
          if (next.state === "blocked" && next.blocked_code === "dependency_failed") chain.add(next.id);
        }
      }
      // A single decision may cover several writers holding the same follow-up.
      for (const id of edits) waiting.delete(id);
      return { impact: waiting.size + edits.size, edits: edits.size };
    };
    // Each request gets one entry, including decisions that apply to the entire mission.
    for (const decision of decisions) {
      if (decision.state !== "open" || decision.mission_id !== missionId) continue;
      const affected = decision.affected_task_ids.flatMap(id => byId.get(id)?.task ?? []);
      const asking = affected.filter(task => matchesTaskInput(task, decision));
      if (decision.kind === "approval" && decision.affected_task_ids.length && !asking.length) continue;
      const failure = isTaskFailureDecision(decision) && affected.find(task => task.state === "failed");
      if (failure) {
        covered.add(failure.id);
        entries.push({ key: "decision-" + decision.id, decision, task: failure,
          priority: decision.blocking ? 0 : 2, ...impact([failure]), status: "missions.taskStatus.failed" });
        continue;
      }
      // An approval only covers the run that requested it, even if the plan lists other tasks.
      const coveredTasks = decision.blocking && decision.kind !== "approval" ? affected : asking;
      for (const task of coveredTasks) covered.add(task.id);
      entries.push({ key: "decision-" + decision.id, decision, task: asking[0] ?? affected[0],
        priority: decision.blocking ? 0 : asking.length ? 1 : 3, ...impact(coveredTasks),
        status: asking.length ? "missions.taskStatus.awaitingInput"
          : decision.blocking ? "missions.decision.title" : "missions.office.nonBlocking" });
    }
    for (const { task, lane, status, decision } of byId.values()) {
      if (lane !== "attention" || covered.has(task.id)) continue;
      const input = status === "missions.taskStatus.awaitingInput";
      if (decision && !input && task.state !== "failed" && task.state !== "blocked") continue;
      entries.push({ key: `task-${task.id}-${task.active_run_id ?? task.attempt_count}-${status}`,
        task, priority: input ? 1 : 2, ...impact([task]), status });
    }
    // Children can arrive before their parent. Keep independent requests on them.
    return entries.filter(item => item.decision || !item.task || !downstream.has(item.task.id))
      .sort((a, b) => a.priority - b.priority || (a.priority ? b.impact - a.impact : 0) ||
        (a.decision && b.decision ? decisionOrder(a.decision, b.decision) : Number(!!b.decision) - Number(!!a.decision)));
  }, [byId, decisions, successors, waiters, missionId]);
  const priorities = useMemo(() => {
    const order = new Map<string, number>();
    queue.forEach(({ task, decision }, index) => {
      if (!task || order.has(task.id)) return;
      // An unrelated note on a task should not promote it above a recovery.
      if (decision && !decision.blocking && !isTaskFailureDecision(decision) && !matchesTaskInput(task, decision)) return;
      order.set(task.id, index);
    });
    return order;
  }, [queue]);
  return { byId, queue, priorities, editWaits, waiters };
}

export type CrewAttentionState = ReturnType<typeof useCrewAttention>;

const attentionPreview = 3;

// Only visible rows subscribe to runs. The full diagnostic stays in the task details.
function FailureSummary({ task }: { task: Task }) {
  const { t } = useI18n();
  const run = useMissionStore(s => currentFailedRun(task, selectPrimaryRun(s, task)));
  return <>{run ? failureAttemptLabel(t, run) : t("missions.taskStatus.failed")}</>;
}

function CrewAttention({ mission, queue, byId, disconnected, open, openChat, openDecision, manage, showingSeats, teamTitle }:
  Omit<CrewActions, "decisions" | "successors"> & { byId: ReadonlyMap<string, CrewTask>; queue: readonly CrewAttentionItem[];
    showingSeats: boolean; teamTitle: { current: HTMLElement | null } }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const group = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (expanded && queue.length <= attentionPreview) setExpanded(false);
    // An answer from another window must never put focus on a different action.
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) (group.current ?? teamTitle.current)?.focus({ preventScroll: true });
  });
  if (!queue.length) return null;
  const first = queue[0];
  // Single recovery and model actions already have a direct shortcut in the workflow or seat.
  if (queue.length === 1 && !first.impact && first.task &&
      ((mission.state === "running" && first.task.required && first.task.state === "failed" && taskStage(first.task) === mission.phase &&
        isTaskFailureDecision(first.decision)) ||
       (showingSeats && manage && needsModelChoice(mission, byId.get(first.task.id))))) return null;
  const visible = expanded ? queue : queue.slice(0, attentionPreview);
  return <div className="crew-attention" aria-label={t("missions.crew.attention")} role="group" tabIndex={-1} ref={group}
    onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}>
    <div className="crew-attention-nav">
      <strong role="status" aria-atomic="true">{t("missions.crew.attention")} · {queue.length}</strong>
      {queue.length > attentionPreview && <button type="button" aria-controls={listId} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {expanded ? t("missions.crew.collapse") : t("missions.crew.more", { count: queue.length - attentionPreview })}
      </button>}
    </div>
    <div id={listId} className="crew-attention-list" data-expanded={expanded || undefined}>
      {visible.map(({ key, decision, task, status, impact, edits }) => {
        const instruct = status === "missions.taskStatus.awaitingInput" && task && mission.state !== "draft"
          && messageTargetAcceptsInput(mission, task);
        const recover = task && (task.state === "failed" || task.state === "blocked") && manage;
        const label = task?.state === "failed" && (!decision || isTaskFailureDecision(decision)) ? <FailureSummary task={task} />
          : decision ? t(`missions.banner.kind.${decision.kind}`)
          : task?.state === "blocked" ? compactBlockedReason(t, task.blocked_code) : t(status);
        const action = decision ? decisionAction(decision, task)
          : recover && task && needsModelChoice(mission, byId.get(task.id)) ? "missions.board.chooseModel"
          : recover ? "missions.board.recoveryOptions" : instruct ? "missions.talk.direct" : "missions.office.showDetail";
        return <button key={key} type="button" title={task?.title ?? mission.title}
          data-attention-task={task?.id} data-attention-decision={decision?.id}
          className={decision ? "mission-crew-decision" : undefined} disabled={disconnected && !!(decision || recover)}
          onClick={event => {
            if (decision) openDecision(decision.id);
            else if (task && recover) recover(task.id, event.currentTarget);
            else if (task && instruct) openChat(task.id);
            else if (task) open(task.id, false);
          }}>
          <span className="crew-attention-item">
            <strong>{task ? <><span>#{task.ordinal + 1}</span> <bdi>{task.title}</bdi></> : mission.title}</strong>
            <span>{task ? roleLabel(t, task.role) : t("missions.office.whole")} · {label}
              {status === "missions.office.nonBlocking" && " · " + t(status)}
              {impact > edits && " · " + t("missions.office.impact", { count: impact - edits })}
              {edits > 0 && " · " + t("missions.crew.editImpact", { count: edits })}</span>
          </span>
          <span className="crew-attention-action">{t(action)} →</span>
        </button>;
      })}
    </div>
  </div>;
}

function FlowArrow({ connected }: { connected: boolean }) {
  return <svg className="crew-arrow" viewBox="0 0 32 18" aria-hidden="true">
    {connected && <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M2 9H28" strokeDasharray="4 5" />
      <path d="M22 3L29 9L22 15" />
    </g>}
  </svg>;
}

function CrewStation({ seat, prefix, mission, models, focusTask, disconnected, compact, parallel, open }: {
  open?: OpenCrewTask;
  compact?: boolean;
  parallel?: boolean;
  seat: Station; prefix: string; mission: Mission; models?: ReadonlyMap<string, OfficeBinding>;
  focusTask: (id: string) => void; disconnected: boolean;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const task = seat.current?.task;
  const primary = useMissionStore(state => task ? selectPrimaryRun(state, task) : null);
  const assigned = models?.get(task?.binding_id ?? seat.bindingId ?? "");
  const { run, binding, model, labelKey } = teamAssignment(task, primary, assigned);
  const execution = task && officeExecution(mission.state, task, run);
  const lane = seat.current?.lane ?? "idle";
  const request = seat.current?.decision;
  const status = !seat.current ? t("missions.crew.idle")
    : request && !isTaskFailureDecision(request) && (request.blocking || (task && matchesTaskInput(task, request)))
      ? t(`missions.banner.kind.${request.kind}`)
    : seat.current.editWait ? editWaitText(t, seat.current.editWait)
    : task && waitingForQuota(task) && !disconnected && lane === "waiting" && !seat.current.repairOwner
      ? automaticWaitText(task, i18n)
    : task?.state === "blocked" && !seat.current.repairOwner
    ? compactBlockedReason(t, task.blocked_code) : t(seat.current.status);
  const shared = task ? [] : (seat.pool ?? []).map(id => modelText(models?.get(id)));
  const cli = [modelText(binding, model), ...shared].filter(Boolean).join(" + ");
  const source = t(labelKey);
  // A queued task can still have a previous attempt. Don't present that log as the new worker.
  const inspect = open && run && task && (task.state === "running" || task.state === "awaiting_input" ||
    task.state === "succeeded" || task.state === "failed") ? open : undefined;
  const content = <>
    <DeskFigure prefix={prefix} role={seat.role ?? undefined} compact={compact} />
    <strong>{roleLabel(t, seat.role)}{task && (parallel || seat.tasks.length > 1) && ` · #${task.ordinal + 1}`}</strong>
    <span className="crew-model" title={cli ? source + " · " + cli : undefined}>
      {cli && <small>{source}</small>}
      {cli || (seat.role ? t("missions.office.modelUnknown") : "—")}
    </span>
    <span className="crew-status">{lane === "attention" ? "! " : lane === "finished" && task?.state === "succeeded" ? "✓ " : "● "}
      {status}{!parallel && seat.tasks.length > 1 && ` · ${seat.succeeded}/${seat.tasks.length}`}</span>
    {task && <span className="crew-task">{inspect && <span className="crew-record">{t("missions.detail.tab.activity")} ›</span>}{task.title}</span>}
  </>;
  return task ? <button type="button" className="crew-station" data-state={lane} data-role={seat.role} data-crew-task={task.id}
    data-success={lane === "finished" && task.state === "succeeded" || undefined}
    data-live={!disconnected && execution?.lane === "running" && lane === "running" || undefined}
    title={[t(inspect ? "missions.detail.tab.activity" : "missions.crew.locate"), task.title, cli, status].filter(Boolean).join(" · ")}
    onClick={() => inspect ? inspect(task.id, false, undefined, "activity") : focusTask(task.id)}>{content}</button>
    : <div className="crew-station" data-state="idle" data-role={seat.role}>{content}</div>;
}
