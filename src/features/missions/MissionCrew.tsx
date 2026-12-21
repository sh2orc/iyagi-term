import { type Ref, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { compactBlockedReason, modelText, roleLabel, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { TaskContact, TaskModelAction, type ManageTask } from "./TaskPrerequisites";
import { officeAssignment, officeExecution, teamAssignment, type OfficeBinding } from "./officeAssignment";
import { lanes, needsModelChoice, type Lane } from "./orchestrationLanes";
import { taskStage, waitingForQuota } from "./executionKind";
import { automaticWaitText } from "./RateLimitNotice";
import { decisionOrder, isTaskFailureDecision, matchesTaskInput, selectPrimaryRun, taskInputs } from "./selectors";
import { useMissionStore } from "./store";
import { rememberBoardSeat, useMissionUiStore } from "./uiStore";

export type CrewTask = {
  task: Task;
  lane: Lane;
  status: TaskStatusDisplay["labelKey"] | NonNullable<ReturnType<typeof officeExecution>>["labelKey"];
  decision?: Decision;
  repairOwner?: Task;
  repairSources?: readonly Task[];
};
type Station = {
  role: Task["role"];
  bindingId?: string;
  current?: CrewTask;
  tasks: CrewTask[];
  succeeded: number;
};

type CrewActions = {
  mission: Mission;
  decisions: readonly Decision[];
  disconnected: boolean;
  successors: ReadonlyMap<string, { tasks: Task[] }>;
  open: (id: string, instruct: boolean, crewRole?: string) => void;
  openChat: (id: string) => void;
  openDecision: (id: string) => void;
  manage?: ManageTask;
};

// Keep the workflow and the team stations on the same live status, even while card filters are active.
export function useCrewWork(state: Mission["state"], work: CrewTask[]) {
  const running = useMemo(() => work.filter(item => item.task.state === "running"), [work]);
  const runs = useMissionStore(useShallow(store => running.map(item => selectPrimaryRun(store, item.task))));
  return useMemo(() => {
    if (!running.length) return work;
    let runIndex = 0;
    return work.map((source): CrewTask => {
      const { task } = source;
      if (task.state !== "running") return source;
      const execution = officeExecution(state, task, officeAssignment(task, runs[runIndex++]).run);
      if (source.status === "missions.taskStatus.awaitingInput" && execution?.lane === "running") {
        return { ...source, status: "missions.taskStatus.awaitingInput", lane: "attention" };
      }
      return execution ? { ...source, status: execution.labelKey,
        lane: source.decision ? "attention" : execution.lane } : source;
    });
  }, [state, running, runs, work]);
}

export type FocusCrewTask = (taskId: string) => boolean;

function decisionAction(decision: Decision, task?: Task) {
  if (isTaskFailureDecision(decision)) return "missions.board.recoveryOptions";
  if (decision.kind === "approval") return "missions.talk.reviewApproval";
  return task && matchesTaskInput(task, decision) ? "missions.talk.answer" : "missions.board.decide";
}

export function MissionCrew({ mission, work, decisions, models, done, focusTask, focusRef, openDecision, open, openChat, manage, disconnected, successors, returnTo }: CrewActions & {
  work: CrewTask[];
  focusRef: Ref<FocusCrewTask>;
  models?: ReadonlyMap<string, OfficeBinding>;
  done: number;
  focusTask: (id: string) => void;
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
  const heading = useRef<HTMLHeadingElement>(null);
  const teamTitle = useRef<HTMLElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const focusedSeat = useRef<{ element: HTMLElement; card: HTMLElement; role: string } | null>(null);
  const origin = useRef<string | null>(returnTo?.role ?? null);
  const originTask = useRef(returnTo?.taskId);
  const { stations, byId } = useMemo(() => {
    const byId = new Map<string, CrewTask>();
    const byRole = new Map<Task["role"], Station>();
    for (const entry of mission.role_bindings) {
      byRole.set(entry.role, { role: entry.role, bindingId: entry.primary_binding_id, tasks: [], succeeded: 0 });
    }
    for (const item of work) {
      const { task } = item;
      byId.set(task.id, item);
      const role = task.role;
      const seat: Station = byRole.get(role) ?? { role, tasks: [], succeeded: 0 };
      seat.tasks.push(item);
      if (item.task.state === "succeeded" && item.status !== "missions.requiredRepair.applyPending") seat.succeeded++;
      if (!seat.current || lanes.indexOf(item.lane) < lanes.indexOf(seat.current.lane)
        || (item.lane === "finished" && seat.current.lane === "finished" && item.task.updated_at > seat.current.task.updated_at)) {
        seat.current = item;
      }
      byRole.set(role, seat);
    }
    return { stations: [...byRole.values()], byId };
  }, [mission.role_bindings, work]);
  const selected = selectedId ? byId.get(selectedId) : undefined;
  const station = selected && stations.find(seat => seat.role === selected.task.role);
  const currentId = selected?.task.id;
  useImperativeHandle(focusRef, () => (id: string) => {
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
  const view = { models, mission, focusTask, disconnected, prefix };
  const taskLink = (item: CrewTask, showRole = false) => <button type="button" key={item.task.id} className="crew-link"
    data-state={item.lane} data-flow-task={item.task.id} aria-pressed={selectedId === item.task.id}
    onClick={() => explore(item.task.id)}>
    <span>{item.task.ordinal + 1} · {item.decision ? t(`missions.banner.kind.${item.decision.kind}`) : t(item.status)}</span>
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
  return <section className="mission-crew" aria-label={t("missions.crew.title")}>
    {stations.length > 0 && <DeskSymbols prefix={prefix} />}
    <div className="mission-crew-header">
      <strong ref={teamTitle} tabIndex={-1}>{t("missions.crew.title")}</strong>
      {disconnected && <span>{t("missions.office.unconfirmed")}</span>}
      {work.length > 0 && <span>{t("missions.office.progress", { done, total: work.length })}</span>}
      {!selected && stations.length > 0 && <button type="button" className="crew-density" aria-pressed={compact}
        onClick={() => useMissionUiStore.getState().patchUi(mission.id, { boardCompact: !compact })}>{t("missions.crew.compact")}</button>}
    </div>
    {work.length > 0 && <progress aria-label={t("missions.office.success")} max={work.length} value={done} />}
    <CrewAttention key={mission.id} mission={mission} decisions={decisions} disconnected={disconnected} showingSeats={!selected} teamTitle={teamTitle}
      byId={byId} successors={successors} openDecision={openDecision} open={open} openChat={openChat} manage={manage} />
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
        {mission.state !== "draft" && messageTargetAcceptsInput(mission, selected.task) && <button type="button"
          onClick={() => openChat(selected.task.id)}>{t("missions.detail.instruct")}</button>}
      </div>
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
          else if (item.lane === "attention") hiddenAlerts++;
        }
        return visible.map(current => <div key={current?.task.id ?? key} className="crew-seat"
          onFocusCapture={event => { focusedSeat.current = { element: event.target, card: event.currentTarget, role: key }; }}
          onBlurCapture={event => { if (event.relatedTarget) focusedSeat.current = null; }}>
          <CrewStation {...view} seat={{ ...seat, current }} compact={compact} parallel={visible.length > 1} />
          {current && <div className="crew-seat-actions">
            <button type="button" data-flow-role={key} data-crew-explore={current.task.id} className="crew-explore"
              onClick={() => { origin.current = key; originTask.current = current.task.id; explore(current.task.id); }}>
              <span className="mission-sr-only">{roleLabel(t, seat.role)} · #{current.task.ordinal + 1} · {current.task.title}</span>
              {current === seat.current && hiddenAlerts > 0 && <span>{t("missions.board.attention")} {hiddenAlerts}</span>}
              {t("missions.crew.flow")} {seat.tasks.length} ›
            </button>
            <TaskModelAction mission={mission} item={current} disconnected={disconnected} manage={manage} />
            <TaskContact source="crew" item={current} mission={mission} decisions={decisions} disconnected={disconnected}
              openDecision={openDecision} openChat={openChat} />
          </div>}
        </div>);
      })}
    </div>}
  </section>;
}

type Attention = {
  key: string;
  task?: Task;
  decision?: Decision;
  priority: number;
  impact: number;
  status: string;
};

const attentionPreview = 3;

function CrewAttention({ mission, decisions, byId, successors, disconnected, open, openChat, openDecision, manage, showingSeats, teamTitle }:
  CrewActions & { byId: ReadonlyMap<string, CrewTask>; showingSeats: boolean; teamTitle: { current: HTMLElement | null } }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const group = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const queue = useMemo(() => {
    const entries: Attention[] = [];
    const covered = new Set<string>();
    const impact = (tasks: Task[]) => {
      const waiting = new Set<string>();
      for (const task of tasks) {
        if (task.state === "succeeded") continue;
        for (const next of successors.get(task.id)?.tasks ?? []) {
          if (next.state === "planned" || next.state === "blocked") waiting.add(next.id);
        }
      }
      return waiting.size;
    };
    // Each request gets one entry, including decisions that apply to the entire mission.
    for (const decision of decisions) {
      if (decision.state !== "open" || decision.mission_id !== mission.id) continue;
      const affected = decision.affected_task_ids.flatMap(id => byId.get(id)?.task ?? []);
      const asking = affected.filter(task => matchesTaskInput(task, decision));
      if (decision.kind === "approval" && decision.affected_task_ids.length && !asking.length) continue;
      const failure = isTaskFailureDecision(decision) && affected.find(task => task.state === "failed");
      if (failure) {
        covered.add(failure.id);
        entries.push({ key: "decision-" + decision.id, decision, task: failure,
          priority: decision.blocking ? 0 : 2, impact: impact([failure]), status: "missions.taskStatus.failed" });
        continue;
      }
      // An approval only covers the run that requested it, even if the plan lists other tasks.
      const coveredTasks = decision.blocking && decision.kind !== "approval" ? affected : asking;
      for (const task of coveredTasks) covered.add(task.id);
      entries.push({ key: "decision-" + decision.id, decision, task: asking[0] ?? affected[0],
        priority: decision.blocking ? 0 : asking.length ? 1 : 3, impact: impact(coveredTasks),
        status: asking.length ? "missions.taskStatus.awaitingInput"
          : decision.blocking ? "missions.decision.title" : "missions.office.nonBlocking" });
    }
    for (const { task, lane, status, decision } of byId.values()) {
      if (lane !== "attention" || covered.has(task.id)) continue;
      // A downstream dependency error is already counted on the failed task.
      // Any independent request on that downstream task was added above.
      if (task.state === "blocked" && task.blocked_code === "dependency_failed" && task.depends_on.some(id => {
        const parent = byId.get(id);
        return parent?.lane === "attention" && parent.task.state === "failed";
      })) continue;
      const input = status === "missions.taskStatus.awaitingInput";
      if (decision && !input && task.state !== "failed" && task.state !== "blocked") continue;
      entries.push({ key: `task-${task.id}-${task.active_run_id ?? task.attempt_count}-${status}`,
        task, priority: input ? 1 : 2, impact: impact([task]), status });
    }
    return entries.sort((a, b) => a.priority - b.priority || b.impact - a.impact ||
      (a.decision && b.decision ? decisionOrder(a.decision, b.decision) : Number(!!b.decision) - Number(!!a.decision)));
  }, [byId, decisions, successors, mission.id]);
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
      ((mission.state === "running" && first.task.state === "failed" && taskStage(first.task) === mission.phase &&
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
      {visible.map(({ key, decision, task, status, impact }) => {
        const instruct = status === "missions.taskStatus.awaitingInput" && task && mission.state !== "draft"
          && messageTargetAcceptsInput(mission, task);
        const recover = task && (task.state === "failed" || task.state === "blocked") && manage;
        const label = decision ? t(`missions.banner.kind.${decision.kind}`)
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
              {impact > 0 && " · " + t("missions.office.impact", { count: impact })}</span>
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

function CrewStation({ seat, prefix, mission, models, focusTask, disconnected, compact, parallel }: {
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
  const lane = seat.current?.lane === "attention" ? "attention" : execution?.lane ?? seat.current?.lane ?? "idle";
  const request = seat.current?.decision;
  const status = !seat.current ? t("missions.crew.idle")
    : request && !isTaskFailureDecision(request) && (request.blocking || (task && matchesTaskInput(task, request)))
      ? t(`missions.banner.kind.${request.kind}`)
    : task && waitingForQuota(task) && !disconnected && lane === "waiting" && !seat.current.repairOwner
      ? automaticWaitText(task, i18n)
    : task?.state === "blocked" && !seat.current.repairOwner
    ? compactBlockedReason(t, task.blocked_code) : t(seat.current.status);
  const cli = modelText(binding, model);
  const source = t(labelKey);
  const content = <>
    <DeskFigure prefix={prefix} role={seat.role ?? undefined} compact={compact} />
    <strong>{roleLabel(t, seat.role)}{parallel && task && ` · #${task.ordinal + 1}`}</strong>
    <span className="crew-model" title={cli ? source + " · " + cli : undefined}>
      {cli && <small>{source}</small>}
      {cli || (seat.role ? t("missions.office.modelUnknown") : "—")}
    </span>
    <span className="crew-status">{lane === "attention" ? "! " : lane === "finished" && task?.state === "succeeded" ? "✓ " : "● "}
      {status}{!parallel && seat.tasks.length > 1 && ` · ${seat.succeeded}/${seat.tasks.length}`}</span>
    {task && <span className="crew-task">{task.title}</span>}
  </>;
  return task ? <button type="button" className="crew-station" data-state={lane} data-role={seat.role} data-crew-task={task.id}
    data-success={lane === "finished" && task.state === "succeeded" || undefined}
    data-live={!disconnected && execution?.lane === "running" && lane === "running" || undefined}
    title={[t("missions.crew.locate"), task.title, cli, status].filter(Boolean).join(" · ")}
    onClick={() => focusTask(task.id)}>{content}</button>
    : <div className="crew-station" data-state="idle" data-role={seat.role}>{content}</div>;
}
