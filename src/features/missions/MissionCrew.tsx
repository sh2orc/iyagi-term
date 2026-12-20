import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { blockedReasonLabel, roleLabel, runtimeNames, type TaskStatusDisplay } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import { officeAssignment, officeExecution, type OfficeBinding } from "./officeAssignment";
import { lanes, type Lane } from "./orchestrationLanes";
import { matchesTaskInput, selectPrimaryRun } from "./selectors";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";

export type CrewTask = {
  task: Task;
  lane: Lane;
  status: TaskStatusDisplay["labelKey"] | NonNullable<ReturnType<typeof officeExecution>>["labelKey"];
  decision?: Decision;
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
  openDecision: (id: string) => void;
  manage?: (id: string, trigger: HTMLButtonElement) => void;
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
      if (source.decision?.kind === "approval" && execution?.lane === "running") {
        return { ...source, status: "missions.taskStatus.awaitingInput", lane: "attention" };
      }
      return execution ? { ...source, status: execution.labelKey,
        lane: source.decision ? "attention" : execution.lane } : source;
    });
  }, [state, running, runs, work]);
}

export function MissionCrew({ mission, work, decisions, done, focusTask, openDecision, open, manage, disconnected, successors, returnTo }: CrewActions & {
  work: CrewTask[];
  done: number;
  focusTask: (id: string) => void;
  returnTo?: { taskId: string; role: string };
}) {
  const { t } = useI18n();
  const prefix = useId() + "-crew-";
  const [selectedId, select] = useState<string | null>(returnTo?.taskId ?? null);
  const compact = useMissionUiStore(state => state.getUi(mission.id).boardCompact);
  const heading = useRef<HTMLHeadingElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const origin = useRef<string | null>(returnTo?.role ?? null);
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
      if (item.task.state === "succeeded") seat.succeeded++;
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
  useLayoutEffect(() => {
    if (currentId) heading.current?.focus();
    else if (origin.current) {
      const seat = grid.current?.querySelector<HTMLButtonElement>(`[data-flow-role="${origin.current}"]`);
      (seat ?? grid.current)?.focus();
      origin.current = null;
      select(null);
    }
  }, [currentId]);
  const [models, setModels] = useState<Map<string, OfficeBinding>>();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  // Switching the focused task shouldn't cause a new catalog fetch.
  const catalogKey = useMemo(() => [...new Set([
    ...mission.role_bindings.map(entry => entry.primary_binding_id),
    ...work.map(item => item.task.binding_id),
  ].filter(Boolean))].sort().join(","), [mission.role_bindings, work]);
  useEffect(() => {
    let active = true;
    setModels(undefined);
    if (!client || disconnected || !catalogKey) return;
    void client.bindingList().then(({ bindings }) => {
      if (active && client === getMissionClient()) setModels(new Map(bindings.map(b => [b.id, b])));
    }, () => { /* Run snapshots remain authoritative even without the live catalog. */ });
    return () => { active = false; };
  }, [client, mission.id, catalogKey, disconnected]);
  const currentDecision = selected?.decision;
  const view = { models, mission, focusTask, disconnected, prefix };
  const taskLink = (item: CrewTask, showRole = false) => <button type="button" key={item.task.id} className="crew-link"
    data-state={item.lane} data-flow-task={item.task.id} aria-pressed={selectedId === item.task.id}
    onClick={() => select(item.task.id)}>
    <span>{item.task.ordinal + 1} · {item.decision ? t("missions.decision.title") : t(item.status)}</span>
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
      <strong>{t("missions.crew.title")}</strong>
      {disconnected && <span>{t("missions.office.unconfirmed")}</span>}
      {work.length > 0 && <span>{t("missions.office.progress", { done, total: work.length })}</span>}
      {!selected && stations.length > 0 && <button type="button" className="crew-density" aria-pressed={compact}
        onClick={() => useMissionUiStore.getState().patchUi(mission.id, { boardCompact: !compact })}>{t("missions.crew.compact")}</button>}
    </div>
    {work.length > 0 && <progress aria-label={t("missions.office.success")} max={work.length} value={done} />}
    <CrewAttention mission={mission} decisions={decisions} disconnected={disconnected}
      byId={byId} successors={successors} openDecision={openDecision} open={open} manage={manage} />
    {selected && station ? <div className="crew-flow" onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      select(null);
    }}>
      <div className="crew-flow-heading">
        <button type="button" onClick={() => select(null)}>← {t("missions.crew.back")}</button>
        <h3 ref={heading} tabIndex={-1}>{roleLabel(t, station.role)} · {t("missions.crew.flow")} · {station.tasks.length}</h3>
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
        {currentDecision && <button type="button" className="primary" disabled={disconnected}
          onClick={() => openDecision(currentDecision.id)}>
          {t(currentDecision.kind === "approval" ? "missions.talk.reviewApproval" : "missions.board.decide")}</button>}
        <button type="button" onClick={() => open(selected.task.id, false, origin.current ?? undefined)}>{t("missions.office.showDetail")}</button>
        {messageTargetAcceptsInput(mission, selected.task) && <button type="button" disabled={disconnected}
          onClick={() => open(selected.task.id, true, origin.current ?? undefined)}>{t("missions.detail.instruct")}</button>}
      </div>
    </div> : <div className="mission-crew-grid" ref={grid} tabIndex={-1} data-compact={compact || undefined}>
      {stations.map(seat => {
        const key = seat.role ?? "auto";
        const current = seat.current;
        const alerts = seat.tasks.filter(item => item.lane === "attention").length;
        const active = seat.tasks.filter(item => item.lane === "running").length;
        return <div key={key} className="crew-seat">
          <CrewStation {...view} seat={seat} compact={compact} />
          {current && <button type="button" data-flow-role={key} className="crew-explore"
            onClick={() => { origin.current = key; select(current.task.id); }}>
            <span className="mission-sr-only">{roleLabel(t, seat.role)}</span>
            {alerts > 0 && <span>{t("missions.board.attention")} {alerts}</span>}
            {active > 0 && <b>{t("missions.board.running")} {active}</b>}
            {t("missions.crew.flow")} {seat.tasks.length} ›
          </button>}
        </div>;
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

function CrewAttention({ mission, decisions, byId, successors, disconnected, open, openDecision, manage }:
  CrewActions & { byId: ReadonlyMap<string, CrewTask> }) {
  const { t } = useI18n();
  const [picked, setPicked] = useState<string | null>(null);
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
      if (decision.kind === "approval" && !asking.length) continue;
      for (const task of decision.blocking ? affected : asking) covered.add(task.id);
      entries.push({ key: "decision-" + decision.id, decision, task: asking[0] ?? affected[0],
        priority: decision.blocking ? 0 : asking.length ? 1 : 3, impact: impact(decision.blocking ? affected : asking),
        status: asking.length ? "missions.taskStatus.awaitingInput"
          : decision.blocking ? "missions.decision.title" : "missions.office.nonBlocking" });
    }
    for (const { task, lane, status, decision } of byId.values()) {
      if (lane !== "attention" || covered.has(task.id)) continue;
      const input = status === "missions.taskStatus.awaitingInput";
      if (decision && !input && task.state !== "failed" && task.state !== "blocked") continue;
      entries.push({ key: "task-" + task.id, task, priority: input ? 1 : 2, impact: impact([task]), status });
    }
    return entries.sort((a, b) => a.priority - b.priority || b.impact - a.impact);
  }, [byId, decisions, successors, mission.id]);
  const index = Math.max(0, queue.findIndex(entry => entry.key === picked));
  const current = queue[index];
  if (!current) return null;
  const { task, decision, status } = current;
  const instruct = status === "missions.taskStatus.awaitingInput" && !!task && messageTargetAcceptsInput(mission, task);
  const recover = task && (task.state === "failed" || task.state === "blocked") && manage;
  const move = (step: number) => setPicked(queue[(index + step + queue.length) % queue.length].key);
  return <div className="crew-attention" aria-label={t("missions.crew.attention")} role="group">
    <div className="crew-attention-nav">
      <strong>{t("missions.crew.attention")}</strong>
      {queue.length > 1 && <>
        <button type="button" aria-label={t("missions.crew.prev")} onClick={() => move(-1)}>‹</button>
        <span>{index + 1}/{queue.length}</span>
        <button type="button" aria-label={t("missions.crew.next")} onClick={() => move(1)}>›</button>
      </>}
    </div>
    <div className="crew-attention-item" role="status" aria-atomic="true">
      <strong>{task?.title ?? mission.title}</strong>
      <span>{task ? roleLabel(t, task.role) : t("missions.office.whole")} · {
        !decision && task?.state === "blocked" ? blockedReasonLabel(t, task.blocked_code) : t(status)}
        {current.impact > 0 && " · " + t("missions.office.impact", { count: current.impact })}</span>
    </div>
    {decision ? <button key={current.key} type="button" className="mission-crew-decision" disabled={disconnected}
      onClick={() => openDecision(decision.id)}>{t(decision.kind === "approval" ? "missions.talk.reviewApproval"
        : status === "missions.taskStatus.awaitingInput" ? "missions.talk.answer" : "missions.board.decide")}</button>
      : task && <button key={current.key} type="button" disabled={disconnected && !!(recover || instruct)}
        onClick={event => recover ? recover(task.id, event.currentTarget) : open(task.id, instruct)}>
        {t(recover ? "missions.board.recoveryOptions" : instruct ? "missions.detail.instruct" : "missions.office.showDetail")}
      </button>}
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

function CrewStation({ seat, prefix, mission, models, focusTask, disconnected, compact }: {
  compact?: boolean;
  seat: Station; prefix: string; mission: Mission; models?: Map<string, OfficeBinding>;
  focusTask: (id: string) => void; disconnected: boolean;
}) {
  const { t } = useI18n();
  const task = seat.current?.task;
  const primary = useMissionStore(state => task ? selectPrimaryRun(state, task) : null);
  const assigned = models?.get(task?.binding_id ?? seat.bindingId ?? "");
  const assignment = task ? officeAssignment(task, primary, assigned) : null;
  const teamDefault = !task || (!task.binding_id && (task.state === "planned" || task.state === "ready"));
  const binding = teamDefault ? assigned : assignment?.binding;
  const model = teamDefault ? assigned?.model_id : assignment?.model;
  const execution = task && officeExecution(mission.state, task, assignment?.run ?? null);
  const lane = seat.current?.lane === "attention" ? "attention" : execution?.lane ?? seat.current?.lane ?? "idle";
  const status = !seat.current ? t("missions.crew.idle") : task?.state === "blocked"
    ? blockedReasonLabel(t, task.blocked_code) : t(execution?.labelKey ?? seat.current.status);
  const cli = [binding && runtimeNames[binding.runtime], model].filter(Boolean).join(" · ");
  const source = t(teamDefault ? "missions.crew.default" : assignment?.labelKey ?? "missions.office.assignedModel");
  const content = <>
    <DeskFigure prefix={prefix} role={seat.role ?? undefined} compact={compact} />
    <strong>{roleLabel(t, seat.role)}</strong>
    <span className="crew-model" title={cli ? source + " · " + cli : undefined}>
      {cli && <small>{source}</small>}
      {cli || (seat.role ? t("missions.office.modelUnknown") : "—")}
    </span>
    <span className="crew-status">{lane === "attention" ? "! " : task?.state === "succeeded" ? "✓ " : "● "}
      {status}{seat.tasks.length > 1 && ` · ${seat.succeeded}/${seat.tasks.length}`}</span>
    {task && <span className="crew-task">{task.title}</span>}
  </>;
  return task ? <button type="button" className="crew-station" data-state={lane} data-role={seat.role}
    data-success={lane === "finished" && task.state === "succeeded" || undefined}
    data-live={!disconnected && execution?.lane === "running" || undefined}
    title={[t("missions.crew.locate"), task.title, cli, status].filter(Boolean).join(" · ")}
    onClick={() => focusTask(task.id)}>{content}</button>
    : <div className="crew-station" data-state="idle" data-role={seat.role}>{content}</div>;
}
