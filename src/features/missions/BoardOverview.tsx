import { useId, useRef } from "react";
import { flushSync } from "react-dom";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { activePhaseLabelKey, compactBlockedReason, failureAttemptLabel, missionStateLabelKey, modelText, roleLabel } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import type { CrewAttentionState, CrewTask, OpenCrewTask } from "./MissionCrew";
import { teamAssignment, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { automaticWaitKey, canOpenModelChoice, lanes, modelChoiceTarget, type Lane } from "./orchestrationLanes";
import { AutomaticWaitText } from "./RateLimitNotice";
import { currentFailedRun, isTaskFailureDecision, selectPrimaryRun } from "./selectors";
import { useMissionStore } from "./store";
import { unfinishedParents, type ManageTask } from "./TaskPrerequisites";
import "./boardOverview.css";

type Props = {
  mission: Mission;
  work: readonly CrewTask[];
  attention: CrewAttentionState;
  done: number;
  selectedId?: string;
  models?: ReadonlyMap<string, OfficeBinding>;
  disconnected: boolean;
  select: (taskId: string) => void;
  open: OpenCrewTask;
  openDecision: (id: string) => void;
  manage?: ManageTask;
};

const pageSize = 12;
const laneLabels = {
  attention: "missions.board.attention", running: "missions.board.running",
  waiting: "missions.board.waiting", finished: "missions.board.finished",
} as const;

// An upstream failure has one recovery action. Its dependents only need to wait.
function seatLane({ task, lane, decision }: CrewTask): Lane {
  return !decision && task.state === "blocked" && task.blocked_code === "dependency_failed" ? "waiting" : lane;
}

// A decision on a healthy task must not read as plain "running" or "ready".
function seatStatus({ task, status, decision }: CrewTask, lane: Lane) {
  if (lane === "waiting" && task.state !== "running") return laneLabels.waiting;
  if (lane !== "attention" || !decision || task.state === "failed") return status;
  switch (status) {
    case "missions.taskStatus.awaitingInput": case "missions.taskStatus.blocked":
    case "missions.process.resultStalled": case "missions.process.savingResult": return status;
    default: return laneLabels.attention;
  }
}

// Keep the same seat numbers and positions as the office, even when a task changes lanes.
export function BoardOverview(props: Props) {
  const { mission, work, attention, done, selectedId, select, disconnected } = props;
  const { t } = useI18n();
  const prefix = "board-" + useId().replace(/[^a-zA-Z0-9_-]/g, "") + "-";
  const selected = useRef<HTMLButtonElement>(null);
  const groups: Record<Lane, CrewTask[]> = { attention: [], running: [], waiting: [], finished: [] };
  for (const item of work) groups[seatLane(item)].push(item);
  const priority = attention.priorities.keys().next().value;
  const current = attention.byId.get(selectedId ?? "") ?? attention.byId.get(priority ?? "")
    ?? groups.attention[0] ?? groups.running[0] ?? groups.waiting[0] ?? work[0];
  if (!current) return null;
  const page = Math.floor(work.indexOf(current) / pageSize);
  const start = page * pageSize;
  const phase = !disconnected && activePhaseLabelKey(mission);
  const locate = (id: string) => {
    flushSync(() => select(id));
    selected.current?.focus();
  };
  const changePage = (offset: number) => {
    const item = work[start + offset * pageSize];
    if (item) locate(item.task.id);
  };

  return <section className="board-overview" aria-label={t("missions.board.overview")}>
    <div className="board-overview-bar">
      <div className="board-overview-progress">
        <strong>{t(phase || missionStateLabelKey(mission.state))}</strong>
        <span>{t("missions.office.progress", { done, total: work.length })}</span>
        <progress aria-hidden="true" value={done} max={work.length} />
      </div>
      {lanes.map(lane => {
        const items = groups[lane];
        const status = t(laneLabels[lane]);
        const next = items[items.indexOf(current) + 1] ?? items[0];
        return <button type="button" key={lane} data-tone={lane} disabled={!next}
          title={t("missions.office.next", { status })} onClick={() => next && locate(next.task.id)}>
          {status} <b>{items.length}</b>
        </button>;
      })}
    </div>
    <div className="board-overview-floor">
      <DeskSymbols prefix={prefix} />
      <div className="board-overview-seats">
        {work.slice(start, start + pageSize).map(item => {
          const { task } = item;
          const lane = seatLane(item);
          const succeeded = task.state === "succeeded" && lane === "finished";
          return <button key={task.id} type="button" data-overview-seat={task.id} data-role={task.role}
            data-tone={lane} aria-pressed={item === current} ref={item === current ? selected : null}
            aria-controls={prefix + "selection"} title={task.title} onClick={() => {
              flushSync(() => select(task.id));
              // On narrow boards the selection sits above the seats and may have scrolled away.
              document.getElementById(prefix + "selection")?.scrollIntoView?.({ block: "nearest" });
            }}>
            <span>{lane === "attention" ? "! " : succeeded ? "✓ " : "● "}{t(seatStatus(item, lane))}</span>
            <DeskFigure prefix={prefix} role={task.role ?? undefined} />
            <strong>#{task.ordinal + 1} · <bdi>{task.title}</bdi></strong>
            <SeatAgent mission={mission} task={task} models={props.models} />
          </button>;
        })}
      </div>
      {work.length > pageSize && <div className="board-overview-pages">
        <button type="button" disabled={!page} onClick={() => changePage(-1)}>← {t("missions.board.previousSeats")}</button>
        <span>{page + 1} / {Math.ceil(work.length / pageSize)}</span>
        <button type="button" disabled={start + pageSize >= work.length} onClick={() => changePage(1)}>{t("missions.board.nextSeats")} →</button>
      </div>}
    </div>
    <section id={prefix + "selection"} className="board-overview-selection" data-tone={seatLane(current)}
      aria-label={current.task.title}>
      <SelectedTask key={current.task.id} {...props} select={locate} item={current} />
    </section>
  </section>;
}

function SeatAgent({ mission, task, models }: Pick<Props, "mission" | "models"> & { task: CrewTask["task"] }) {
  const { t } = useI18n();
  const primary = useMissionStore(s => selectPrimaryRun(s, task));
  const { binding, model, labelKey } = teamAssignment(task, primary, models?.get(teamBindingId(task, mission.role_bindings) ?? ""));
  const cli = modelText(binding, model);
  return <small>
    {/* A task without a role runs no AI, so there is no model to be missing. */}
    {(cli || task.role) && <>{cli || t("missions.office.modelUnknown")} <br /></>}
    {roleLabel(t, task.role)}{cli && labelKey === "missions.crew.default" && <> · {t(labelKey)}</>}
  </small>;
}

function SelectedTask({ item, mission, attention, models, disconnected, select, open, openDecision, manage }:
  Props & { item: CrewTask }) {
  const { t } = useI18n();
  const { task, decision, editWait, repairOwner } = item;
  const primary = useMissionStore(s => selectPrimaryRun(s, task));
  const assigned = models?.get(teamBindingId(task, mission.role_bindings) ?? "");
  const { binding, model, labelKey } = teamAssignment(task, primary, assigned);
  const cli = modelText(binding, model);
  const failure = currentFailedRun(task, primary);
  const reason = editWait ? t("missions.team.editWait") : repairOwner ? t(item.status)
    : failure ? failureAttemptLabel(t, failure)
    : !disconnected && !decision && automaticWaitKey(task) ? <AutomaticWaitText task={task} />
    : task.state === "blocked" ? compactBlockedReason(t, task.blocked_code) : t(item.status);
  const blocker = repairOwner ?? editWait?.[0]?.owner ??
    ((item.lane === "waiting" || task.blocked_code === "dependency_failed")
      ? unfinishedParents(task, attention.byId)[0]?.parent?.task : undefined);
  const impact = attention.queue.find(entry => entry.task?.id === task.id)?.impact;
  const choose = canOpenModelChoice(mission, item);
  const retry = task.state === "failed" && item.lane === "attention";
  const primaryManages = !decision && !blocker && choose;
  return <>
    <div aria-live="polite" aria-atomic="true">
      <strong>#{task.ordinal + 1} · {roleLabel(t, task.role)}</strong>
      <h3><bdi>{task.title}</bdi></h3>
      {cli && <small>{t(labelKey)} · {cli}</small>}
      <p>{reason}{!!impact && <> · {t("missions.office.impact", { count: impact })}</>}</p>
    </div>
    {decision ? <button type="button" className="primary" disabled={disconnected}
      onClick={() => openDecision(decision.id)}>
      {isTaskFailureDecision(decision) ? <>↻ {t("missions.office.retryOptions")}</> : t("missions.office.openDecision")}
    </button> : blocker ? <button type="button" className="primary" title={blocker.title}
      onClick={() => select(blocker.id)}>
      {t("missions.board.goToBlocker", { n: blocker.ordinal + 1 })} →
    </button> : manage && (choose || retry) ? <button type="button" className="primary" disabled={disconnected}
      onClick={event => manage(task.id, event.currentTarget, choose ? modelChoiceTarget(task) : undefined)}>
      {choose ? t("missions.board.chooseModel") : <>↻ {t("missions.office.retryOptions")}</>}
    </button> : item.status !== "missions.process.resultStalled" && item.status !== "missions.process.savingResult" &&
      messageTargetAcceptsInput(mission, task) && <button type="button" className="primary"
      disabled={disconnected} onClick={() => open(task.id, true)}>{t("missions.detail.instruct")}</button>}
    {manage && !primaryManages && task.state !== "failed" && task.state !== "succeeded" && task.state !== "superseded" &&
      <button type="button" disabled={disconnected} onClick={event => manage(task.id, event.currentTarget)}>{t("missions.board.manage")}</button>}
    <button type="button" onClick={() => open(task.id, false)}>{t("missions.office.seeDetails")} →</button>
  </>;
}
