import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { compactBlockedReason } from "./labels";
import { messageTargetAcceptsInput } from "./messageSubmission";
import type { CrewTask } from "./MissionCrew";
import { isFinishedMissionState } from "./missionStatus";
import { canOpenModelChoice, modelChoiceTarget, type ModelChoiceTarget } from "./orchestrationLanes";
import { waitingForQuota } from "./executionKind";
import { matchesTaskInput, taskInputs } from "./selectors";

export const parentPreviewCount = 2;

export function prerequisiteOrder(item: CrewTask | undefined) {
  if (!item) return 4;
  if (item.status === "missions.taskStatus.awaitingInput") return 0;
  if (item.lane === "attention" || item.task.state === "cancelled") return 1;
  return item.lane === "running" ? 2 : 3;
}

export function unfinishedParents(task: Task, work: ReadonlyMap<string, CrewTask>) {
  return task.depends_on.map(id => ({ id, parent: work.get(id) }))
    .filter(({ parent }) => parent?.task.state !== "succeeded")
    .sort((a, b) => prerequisiteOrder(a.parent) - prerequisiteOrder(b.parent));
}

export type ManageTask = (id: string, trigger: HTMLButtonElement, choice?: ModelChoiceTarget) => void;

type Actions = {
  mission: Mission;
  decisions?: readonly Decision[];
  disconnected: boolean;
  openDecision?: (id: string) => void;
  openChat: (id: string) => void;
  manage?: ManageTask;
};

export function TaskModelAction({ mission, item, disconnected, manage }: Pick<Actions, "mission" | "disconnected" | "manage"> & {
  item?: CrewTask;
}) {
  const { t } = useI18n();
  if (!manage || !item || !canOpenModelChoice(mission, item)) return null;
  const { task } = item;
  const optional = waitingForQuota(task);
  const action = t(optional ? "missions.cost.changeModel" : "missions.board.chooseModel");
  return <button type="button" className={optional ? "task-model-change" : "task-contact-request"} data-model-choice={task.id}
    aria-label={action + " · " + (task.ordinal + 1) + " · " + task.title} disabled={disconnected}
    onClick={event => manage(task.id, event.currentTarget, modelChoiceTarget(task))}>{action} →</button>;
}

export function TaskContact({ item, source = "flow", mission, decisions, disconnected, openDecision, openChat }: Actions & {
  item: CrewTask; source?: "flow" | "prerequisite" | "crew";
}) {
  const { t } = useI18n();
  const { task, decision } = item;
  if (mission.archived_at || isFinishedMissionState(mission.state) || mission.state === "draft") return null;
  // A mission-wide gate can take precedence on the card. Only answer a request for this task's current run.
  const input = decision && (matchesTaskInput(task, decision) ? decision : taskInputs(task, decisions ?? [])[0]);
  if (input ? !openDecision : !messageTargetAcceptsInput(mission, task)) return null;
  const action = t(!input ? "missions.talk.direct"
    : input.kind === "approval" ? "missions.talk.reviewApproval" : "missions.talk.answer");
  return <button type="button" key={input?.id ?? "chat"}
    className={input ? "task-contact-request" : "task-contact-chat"}
    data-flow-request={source === "flow" ? input?.id : undefined} data-flow-chat={source === "flow" && !input ? task.id : undefined}
    data-crew-contact={source === "crew" ? task.id : undefined}
    disabled={!!input && disconnected} aria-label={action + " · " + (task.ordinal + 1) + " · " + task.title}
    onClick={() => input ? openDecision?.(input.id) : openChat(task.id)}>{action} →</button>;
}

export function TaskPrerequisites({ task, parents, source, locate, ...actions }: Actions & {
  task: Task;
  parents: ReturnType<typeof unfinishedParents>;
  source: "flow" | "chat";
  locate: (id: string, anchor: string) => void;
}) {
  const { t } = useI18n();
  if (!parents.length) return null;
  const links = parents.map(({ id, parent }) => {
    if (!parent) return <small key={id}>{t("missions.board.missing")}</small>;
    const label = `#${parent.task.ordinal + 1} ${parent.task.title}`;
    const state = parent.task.state === "blocked" && !parent.repairOwner ? compactBlockedReason(t, parent.task.blocked_code) : t(parent.status);
    const anchor = source === "flow" ? task.id : `parent:${task.id}:${id}`;
    return <div key={id} className="task-prerequisite" data-attention={parent.lane === "attention" || undefined}>
      <button type="button" data-flow-parent={source === "flow" ? id : undefined}
        data-chat-locate={source === "chat" ? anchor : undefined}
        title={`${label} · ${state}`} aria-label={`${t("missions.crew.locate")} · ${label} · ${state}`}
        onClick={() => locate(id, anchor)}>
        <bdi>{label}</bdi> <b>{state}</b> ↗
      </button>
      <TaskModelAction {...actions} item={parent} />
      <TaskContact {...actions} item={parent} source="prerequisite" />
    </div>;
  });
  return <div className="mission-flow-parents" role="group"
    aria-label={`${task.title} · ${t("missions.office.waitingFor")}`}>
    <small>{t("missions.office.waitingFor")}</small>
    {links.slice(0, parentPreviewCount)}
    {links.length > parentPreviewCount && <details>
      <summary>{t("missions.flow.otherParents", { count: links.length - parentPreviewCount })}</summary>
      <div>{links.slice(parentPreviewCount)}</div>
    </details>}
  </div>;
}
