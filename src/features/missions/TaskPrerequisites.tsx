import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { MoreRequests } from "./ChatRequests";
import { useReplyDrafts } from "./decisionAnswers";
import { compactBlockedReason, previewEditPaths } from "./labels";
import { liveRecipient, messageTargetAcceptsInput } from "./messageSubmission";
import type { CrewTask } from "./MissionCrew";
import { isFinishedMissionState } from "./missionStatus";
import { MoreEditPaths } from "./MoreEditPaths";
import { teamBindingId } from "./officeAssignment";
import { canOpenModelChoice, modelChoiceTarget, type EditWait, type ModelChoiceTarget } from "./orchestrationLanes";
import { waitingForQuota } from "./executionKind";
import { firstBlockingDecision, matchesTaskInput, requestOrder, selectOpenDecisions, taskInputs } from "./selectors";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { TaskDeliveryLink, type OpenTaskInstructions } from "./TaskDeliveryLink";

export const parentPreviewCount = 2;

// Keep one shortcut to the oldest blocker without its own visible action.
// A folded request or an owner who can no longer be contacted still needs a shortcut.
export function WaitingDecision({ missionId, decisions, source, owners, shown, open, disabled }: {
  missionId: string; decisions: readonly Decision[]; source: "team" | "detail" | "chat" | "crew";
  owners?: readonly Task[]; shown?: readonly (string | undefined)[];
  open?: (id: string) => void; disabled?: boolean;
}) {
  const { t } = useI18n();
  const visible = new Set(shown);
  const contacts = new Map<string, { owner: Task; primary: Decision }>();
  if (open && !disabled && owners?.length) {
    const byRun = new Map(owners.map(owner => [owner.active_run_id, owner]));
    for (const d of decisions) {
      if (!d.blocking || !d.requesting_run_id) continue;
      const owner = byRun.get(d.requesting_run_id);
      if (!owner || !matchesTaskInput(owner, d)) continue;
      const current = contacts.get(d.requesting_run_id);
      if (!current || requestOrder(d, current.primary) < 0) contacts.set(d.requesting_run_id, { owner, primary: d });
    }
  }
  const candidates = decisions.filter(d => d.blocking && !visible.has(d.id));
  const decision = useMissionStore(s => {
    const mission = s.missions[missionId];
    const remaining = mission && contacts.size ? candidates.filter(d => {
      if (!d.requesting_run_id) return true;
      const contact = contacts.get(d.requesting_run_id);
      const run = s.runs[d.requesting_run_id];
      return !contact || contact.primary.id !== d.id || !run || !liveRecipient(mission, contact.owner, run);
    }) : candidates;
    return firstBlockingDecision(missionId, remaining, id => s.tasks[id]);
  });
  const task = useMissionStore(s => decision?.affected_task_ids.length === 1 ? s.tasks[decision.affected_task_ids[0]] : undefined);
  if (!decision) return null;
  if (!open) return <div>{t("missions.error.reason.openDecisions")}</div>;
  const review = () => {
    const state = useMissionStore.getState();
    const mission = state.missions[missionId];
    if (!mission || mission.archived_at || (mission.state !== "running" &&
      !(source === "chat" && (mission.state === "paused" || mission.state === "pausing")))) return;
    const current = selectOpenDecisions(state, missionId).find(d => d.id === decision.id);
    if (current?.blocking && current.requesting_run_id === decision.requesting_run_id) open(decision.id);
  };
  return <button type="button" key={decision.id} disabled={disabled} onClick={review}
    className={source === "team" ? "mission-team-request" : source === "detail" ? "link" : undefined}
    data-team-gate={source === "team" ? decision.id : undefined}
    data-detail-gate={source === "detail" ? decision.id : undefined}
    data-edit-decision={source === "crew" ? decision.id : undefined}
    data-chat-gate={source === "chat" ? decision.id : undefined}>
    {t("missions.talk.gate")} · {t(`missions.banner.kind.${decision.kind}`)}
    {task?.mission_id === missionId && <> · <bdi>#{task.ordinal + 1}</bdi></>} ↗
  </button>;
}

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

export function TaskModelAction({ mission, item, disconnected, manage, includeQueue, comparing }: Pick<Actions, "mission" | "disconnected" | "manage"> & {
  item?: CrewTask;
  includeQueue?: boolean;
  comparing?: boolean;
}) {
  const { t } = useI18n();
  if (!manage || !item || !canOpenModelChoice(mission, item, includeQueue)) return null;
  const { task } = item;
  const optional = waitingForQuota(task) || task.state === "ready" || task.state === "planned";
  const action = t(comparing ? "missions.talk.returnComparison" : optional ? "missions.cost.changeModel" : "missions.board.chooseModel");
  return <button type="button" className={optional ? "task-model-change" : "task-contact-request"} data-model-choice={task.id}
    aria-label={action + " · " + (task.ordinal + 1) + " · " + task.title} disabled={disconnected}
    onClick={event => manage(task.id, event.currentTarget, modelChoiceTarget(task, teamBindingId(task, mission.role_bindings)))}>{action} →</button>;
}

// A mission-wide gate can take precedence on the card. Only answer a request for this task's current run.
export function contactRequest({ task, decision }: Pick<CrewTask, "task" | "decision">, decisions?: readonly Decision[]) {
  return decision && (matchesTaskInput(task, decision) ? decision : taskInputs(task, decisions ?? [])[0]);
}

export function TaskContact({ item, source = "flow", mission, decisions, disconnected, openDecision, openChat, resumeDraft }: Actions & {
  item: Pick<CrewTask, "task" | "decision">; source?: "flow" | "prerequisite" | "crew" | "edit" | "owner";
  resumeDraft?: boolean;
}) {
  const { t } = useI18n();
  const { task } = item;
  if (mission.archived_at || isFinishedMissionState(mission.state) || mission.state === "draft") return null;
  const input = contactRequest(item, decisions);
  if (input ? !openDecision : !messageTargetAcceptsInput(mission, task)) return null;
  const action = t(!input ? (source === "owner" ? "missions.team.instructOwner" : "missions.talk.direct")
    : input.kind === "approval" ? "missions.talk.reviewApproval"
    : resumeDraft ? "missions.decision.resumeDraft" : "missions.talk.answer");
  return <button type="button" key={input?.id ?? "chat"}
    className={input ? "task-contact-request" : "task-contact-chat"}
    data-flow-request={source === "flow" ? input?.id : undefined} data-flow-chat={source === "flow" && !input ? task.id : undefined}
    data-crew-contact={source === "crew" ? task.id : undefined}
    data-edit-chat={source === "edit" && !input ? task.id : undefined}
    data-contact-owner={source === "owner" ? task.id : undefined}
    data-owner-request={source === "owner" || source === "edit" ? input?.id : undefined}
    data-instruct-run={(source === "owner" || source === "edit") && !input ? task.active_run_id : undefined}
    disabled={!!input && disconnected} aria-label={action + " · " + (task.ordinal + 1) + " · " + task.title}
    onClick={() => input ? openDecision?.(input.id) : openChat(task.id)}>{action} →</button>;
}

// Only owners with multiple requests need to subscribe to the preview setting.
function OtherOwnerRequests({ owner, requests, review }: {
  owner: Task; requests: readonly Decision[]; review: (id: string) => void;
}) {
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  return <MoreRequests requests={requests} name={`#${owner.ordinal + 1} ${owner.title}`}
    showOutput={showOutput} open={review} />;
}

// A stopping or unreconciled run can still reserve files. Only offer
// contact for the exact live attempt and give its own requests priority.
export function EditOwnerContact({ owner, waitingId, instruct, openDecision, decisions, showDelivery = true, source = "owner" }: {
  owner: Task; waitingId: string; instruct: OpenTaskInstructions; openDecision?: (id: string) => void;
  decisions: readonly Decision[];
  showDelivery?: boolean;
  source?: "owner" | "edit";
}) {
  const mission = useMissionStore(s => s.missions[owner.mission_id]);
  const runId = useMissionStore(s => {
    const run = owner.active_run_id && s.runs[owner.active_run_id];
    return mission && run && liveRecipient(mission, owner, run) ? run.id : undefined;
  });
  const requests = runId ? taskInputs(owner, decisions, runId) : [];
  const decision = requests[0];
  const drafts = useReplyDrafts(decision?.kind === "product" ? owner.mission_id : undefined);
  if (!mission || !runId) return null;
  // A new question can arrive between rendering the action and clicking it.
  // Never substitute another request or open an instruction for a later run.
  const stillCurrent = (id?: string) => {
    const state = useMissionStore.getState();
    const current = state.tasks[owner.id];
    const team = state.missions[owner.mission_id];
    const run = state.runs[runId];
    if (!current || !team || !run || team.state !== "running" || !liveRecipient(team, current, run)) return false;
    const pending = taskInputs(current, selectOpenDecisions(state, team.id), runId);
    return id === undefined ? pending.length === 0 : pending.some(item => item.id === id);
  };
  const review = openDecision && ((id: string) => { if (stillCurrent(id)) openDecision(id); });
  return <>
    <TaskContact key={runId} source={source} item={{ task: owner, decision }} mission={mission}
      disconnected={false} resumeDraft={!!decision && drafts.has(decision.id)}
      openDecision={review}
      openChat={id => { if (stillCurrent()) instruct(id, waitingId); }} />
    {review && requests.length > 1 && <OtherOwnerRequests key={"requests-" + runId}
      owner={owner} requests={requests} review={review} />}
    {showDelivery && <TaskDeliveryLink task={owner} waitingId={waitingId} open={instruct} />}
  </>;
}

type BoardWaitSource = "crew" | "flow" | "card" | "chat" | "peer";
export type OpenBoardChat = (id: string, waitingId?: string, runId?: string) => void;

// All board views use the same live recipient and request priority as task details.
export function BoardEditWaitLinks({ waitingId, source, openChat, openDecision, decisions, disconnected, wait, locate, search }: {
  waitingId: string; source: BoardWaitSource; wait: EditWait;
  search?: string;
  locate?: (id: string, anchor: string) => void;
  openChat: OpenBoardChat; openDecision?: (id: string) => void;
  decisions: readonly Decision[]; disconnected: boolean;
}) {
  return <EditWaitLinks wait={wait} source={source} locate={locate} search={search}
    contact={owner => !disconnected && <EditOwnerContact owner={owner} waitingId={waitingId}
      source={source === "crew" ? "edit" : "owner"} showDelivery={false}
      decisions={decisions} openDecision={openDecision}
      instruct={() => {
        if (owner.active_run_id) openChat(owner.id, waitingId, owner.active_run_id);
      }} />} />;
}

// Keep each overlap beside its own destination. The board restores focus
// using the source-specific task id even if another owner finishes first.
export function EditWaitLinks({ wait, source, locate, contact, search }: {
  wait: EditWait;
  search?: string;
  source: BoardWaitSource | "team" | "detail";
  locate?: (id: string, anchor: string) => void;
  contact?: (owner: Task) => ReactNode;
}) {
  const { t } = useI18n();
  const compact = source === "team" || source === "peer";
  const words = search?.split(/\s+/);
  // Requests and overlapping scopes may disappear while the user is reading them.
  const links = useRef<HTMLDivElement>(null);
  const focused = useRef<{ element: HTMLElement; row: HTMLElement; readingPaths: boolean } | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || previous.element.isConnected) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    if (previous.readingPaths) {
      const remaining = previous.row.isConnected ? previous.row : links.current;
      remaining?.querySelector<HTMLButtonElement>("button.link")?.focus({ preventScroll: true });
      return;
    }
    if (!previous.row.isConnected) return;
    const primary = previous.row.querySelector<HTMLButtonElement>("[data-owner-request]");
    const same = primary && primary.dataset.ownerRequest === previous.element.dataset.requestId;
    const fallback = previous.row.querySelector<HTMLElement>(".chat-requests summary")
      ?? previous.row.querySelector<HTMLButtonElement>("button.link");
    (same ? primary : fallback)?.focus({ preventScroll: true });
  });
  return <div className="edit-wait-links" ref={links}>
    {source !== "flow" && source !== "peer" && wait.length > 1 && <span>{t("missions.board.editWaitMany", { count: wait.length })}</span>}
    {wait.map(({ owner, paths: scopes }) => {
      const paths = words ? previewEditPaths(scopes, words) : scopes;
      const path = paths[0];
      const anchor = (source === "peer" ? "parent:peer:" : "parent:edit:") + owner.id;
      const task = `#${owner.ordinal + 1} ${owner.title}`;
      return <div className="edit-wait-owner" key={owner.id}
        onFocusCapture={event => {
          const readingPaths = !!event.target.closest(".more-edit-paths");
          focused.current = readingPaths || event.target.closest(".chat-requests")
            ? { element: event.target, row: event.currentTarget, readingPaths } : null;
        }}
        onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}>
        {(source !== "flow" || wait.length > 1 || paths.length > 1) && <div className="edit-wait-scopes">
          {wait.length > 1 || compact ? <bdi>{path}</bdi> : source !== "flow" &&
            <bdi>{t("missions.board.editWait", { path })}</bdi>}
          {paths.length > 1 && <MoreEditPaths paths={paths} task={task} />}
        </div>}
        {locate && <button type="button" className="link"
          data-edit-owner={source === "card" ? owner.id : undefined}
          data-team-owner={source === "team" ? owner.id : undefined}
          data-detail-owner={source === "detail" ? owner.id : undefined}
          data-crew-owner={source === "crew" ? owner.id : undefined}
          data-flow-parent={source === "flow" ? owner.id : undefined}
          data-chat-locate={source === "chat" || source === "peer" ? anchor : undefined}
          onClick={() => locate(owner.id, anchor)}>
          {t(compact ? "missions.team.editOwner" : "missions.board.editOwner", { task })} →
        </button>}
        {source === "detail" && !locate && <span>{t("missions.team.editOwner", { task })}</span>}
        {contact?.(owner)}
      </div>;
    })}
  </div>;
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
