import { useCallback, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEventHandler, type ReactNode, type Ref } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { Message } from "../../generated/Message";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { useI18n } from "../../i18n";
import { llmName, compactBlockedReason, deliveryLabelKey, instructionDeliveryKey, instructionTimingKey, roleLabel, runModelText, runtimeNames, taskDisplayNames, taskStatusDisplay } from "./labels";
import { FleetOutputToggle } from "./FleetOutputToggle";
import { ResumeAgentChat } from "./FleetAgentChat";
import type { CrewTask, FocusCrewTask } from "./MissionCrew";
import { editWaitText, laneFor, waitsForDependency } from "./orchestrationLanes";
import { MoreEditPaths } from "./MoreEditPaths";
import { BoardEditWaitLinks, contactRequest, parentPreviewCount, TaskModelAction, TaskPrerequisites, unfinishedParents, WaitingDecision, type ManageTask, type OpenBoardChat } from "./TaskPrerequisites";
import { ChatRequests, MoreRequests, RequestModels, requestAction, RequestPreview } from "./ChatRequests";
import { ReplyIssues } from "./ReplyIssues";
import { useReplyDrafts } from "./decisionAnswers";
import { rememberBoardChat } from "./entryPoints";
import { useHostWait } from "./hostWait";
import { MessageComposer } from "./MessageComposer";
import { InstructionRecipient } from "./InstructionRecipient";
import { DisabledConnection } from "./DisabledConnection";
import { AutomaticWaitText } from "./RateLimitNotice";
import { waitingForQuota } from "./executionKind";
import { liveRecipient, messageTargetAcceptsInput, previousInstructionRun, readdressDraft, useMessageDraftRecipients, useRecipientRunProblem } from "./messageSubmission";
import { TeamOutput, useTeamOutputSession } from "./MissionFleet";
import { assignmentKey, matchesRecipientRun, officeExecution, runModelDisplay, teamAssignment, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { useBindingCatalog } from "./usePendingBinding";
import { firstBlockingDecision, isReturnedQuestion, isTaskAnswer, requestOrder, selectDecisionByAnswerMessage,
  selectLiveRunCount, selectMissionMessages, selectOpenDecisions, selectPrimaryRun, selectPriorAuthFailure, taskInputs } from "./selectors";
import { AnswerReceipt } from "./AnswerReceipt";
import { useMissionStore, type MissionStoreState } from "./store";
import { modelAssignmentPending } from "./usePendingTaskControl";
import { useTeamNote } from "./teamNote";
import { InstructionReceipt, TeamDeliveryReview, useTeamDelivery } from "./TeamDelivery";
import { rememberBoardSeat, useMissionUiStore, type EditChatLink } from "./uiStore";
import { fleetShell } from "./fleetShell";
import { deliveryReviewLabel, notePosition, selectFleetInboxes, type NoteCursor, type NoteOrigin } from "./fleetInbox";
import { PeerNoteReader } from "./PeerNoteReader";
import { formatClock, useArtifactText } from "./viewUtils";

type Reply = (taskId: string, runId: string, message: Message) => void;
export type AddressTeamTask = (taskId: string, runId?: string, edit?: EditChatLink) => boolean;

function currentAuthor(store: MissionStoreState, missionId: string, taskId: string, runId: string) {
  const mission = store.missions[missionId], task = store.tasks[taskId], run = store.runs[runId];
  return !!mission && !!task && !!run && liveRecipient(mission, task, run);
}

function Note({ message, recipients, reply, focusTask, names, replaced, preview }: {
  preview?: boolean;
  replaced: boolean;
  message: Message; recipients: readonly Task[]; reply: Reply;
  names: ReadonlyMap<string, string>; focusTask: Props["focusTask"];
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const answer = useMissionStore(s => {
    if (message.role !== "system") return null;
    const decision = selectDecisionByAnswerMessage(s, message.mission_id, message.id);
    return isTaskAnswer(message, decision) ? decision : null;
  });
  // Read only the user's text. The system envelope can contain an option ID
  // such as "stop_mission", which is just a choice authored by the agent.
  const body = useArtifactText(message.role === "system" ? (preview ? null : answer?.answer_ref ?? null) : message.body_ref, retry);
  const note = useTeamNote(message, body.text);
  const sender = note.sender;
  const runId = note.senderRunId;
  const previous = useMissionStore(s => previousInstructionRun(message,
    message.target_task_id ? s.tasks[message.target_task_id] : undefined));
  const canReply = useMissionStore(s => !!sender && !!runId && sender.id !== message.target_task_id &&
    currentAuthor(s, message.mission_id, sender.id, runId));
  const from = answer ? t("missions.talk.yourAnswer") : sender ? names.get(sender.id) ?? note.from : note.from;
  const choice = answer?.options.find(option => option.id === answer.selected_option_id);
  function name(fallback: string, taskId: string | null, side: "from" | "to") {
    if (!taskId) return fallback;
    const label = names.get(taskId);
    if (!label || !focusTask) return label ?? fallback;
    const anchor = message.id + "-" + side;
    return <button type="button" className="link" data-chat-locate={anchor}
      aria-label={t("missions.talk.locate", { name: label })} onClick={() => focusTask(taskId, anchor)}>{label}</button>;
  }
  if (message.role === "system" && !answer) return null;
  return <article className="team-note" data-delivery={message.delivery} data-replaced={replaced || undefined}>
    <header><b>{name(from, sender?.id ?? null, "from")} → {name(note.to, message.target_task_id, "to")}</b>
      <span>{formatClock(message.created_at)} · {answer
        ? <AnswerReceipt message={message} decision={answer} fromBoard /> : t(deliveryLabelKey(message.delivery))}
        {previous && " · " + t("missions.talk.previousRun")}
        {replaced && " · " + t("missions.talk.replaced")}</span>
      {sender && runId && canReply && recipients.some(task => task.id === sender.id && task.active_run_id === runId) &&
        <button type="button" className="link" onClick={() => {
          const store = useMissionStore.getState();
          const current = store.messages[message.id];
          if (current?.body_ref.id === message.body_ref.id && current.target_task_id === message.target_task_id &&
              current.run_id === message.run_id && current.mission_id === message.mission_id &&
              currentAuthor(store, message.mission_id, sender.id, runId)) reply(sender.id, runId, current);
        }}
          aria-label={t("missions.talk.replyTo", { name: from })}>{t("missions.talk.reply")}</button>}
    </header>
    {answer && !preview && choice && <p dir="auto">{choice.label}</p>}
    {(!answer || (!preview && answer.answer_ref)) && (body.error && !body.expired
      ? <button type="button" onClick={() => setRetry(n => n + 1)}>{t("missions.result.refresh")}</button>
      : <p dir="auto">{body.expired ? t("missions.error.code.contentExpired") : note.text ?? t("missions.list.loading")}</p>)}
  </article>;
}

type Props = {
  mission: Mission; tasks: readonly Task[]; disconnected: boolean;
  renderCrew?: (cards: ReadonlyMap<string, ReactNode>, rosterId: string) => ReactNode;
  workById?: ReadonlyMap<string, CrewTask>;
  boardModels?: ReadonlyMap<string, OfficeBinding> | null;
  refreshBoardModels?: () => void;
  showCrewTask?: FocusCrewTask;
  restoreEditFocus?: (waitingId: string, board: NonNullable<EditChatLink["board"]>) => void;
  addressRef?: Ref<AddressTeamTask>;
  manage?: ManageTask;
  comparingTaskId?: string;
  closeComparison?: () => void;
  incomingNote?: NoteOrigin;
  returnReplyId?: string;
  decisions?: readonly Decision[]; openDecision?: (id: string) => void; focusTask?: (id: string, anchor?: string) => void;
};

const PAGE_SIZE = 12;
const SPEAKER_PREVIEW = 4;

type InboxPosition = {
  taskId: string; runId: string; label: string;
  cursor?: NoteCursor; linkedToChat?: boolean;
  page?: { newest: string; page: number; scrollTop: number };
};

type InboxSelection = InboxPosition & {
  since: string | null; pending: readonly string[]; revealed?: boolean;
};

function availablePosition(store: MissionStoreState, missionId: string, position: Omit<InboxPosition, "label">) {
  const id = position.cursor?.id ?? position.page?.newest;
  return !!id && currentAuthor(store, missionId, position.taskId, position.runId) &&
    !!selectFleetInboxes(store, missionId).get(position.taskId)?.peers.some(note => note.id === id);
}

type NoteListHandle = {
  focus: () => void; pendingPeers: () => string[];
  position: () => InboxPosition["page"];
};

function TeamNotes({ missionId, notes, peers, names, recipients, expanded, focusTask, reply, replacements, inbox, listRef, restore }: {
  missionId: string;
  inbox?: string;
  restore?: InboxPosition["page"];
  listRef: Ref<NoteListHandle>;
  replacements: ReadonlyMap<string, Message>;
  notes: readonly Message[]; peers: readonly Message[]; names: ReadonlyMap<string, string>; recipients: readonly Task[];
  expanded: boolean; focusTask: Props["focusTask"]; reply: Reply;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const visiting = useMissionUiStore(s => s.perMission[missionId]?.boardJump?.source?.kind === "chat");
  const [agentsOnly, setAgentsOnly] = useState(false);
  // Pin the newest message by ID while reading, but keep delivery updates live.
  const [hold, setHold] = useState<{ newest: string; page: number } | undefined>(restore);
  const filtered = expanded && agentsOnly && peers.length > 0;
  const history = filtered ? peers : notes;
  const anchor = expanded && hold ? history.findIndex(note => note.id === hold.newest) : -1;
  const total = anchor < 0 ? history.length : anchor + 1;
  const pending = history.length - total;
  const page = anchor < 0 || !hold ? 0 : Math.min(hold.page, Math.ceil(total / PAGE_SIZE) - 1);
  const end = total - page * PAGE_SIZE;
  const start = Math.max(0, end - (expanded ? PAGE_SIZE : 1));
  const newest = history[total - 1].id;
  // Restore once, before focusing the list. Live receipt updates must not scroll it again.
  const restoreScroll = useRef(restore);
  useLayoutEffect(() => {
    if (restoreScroll.current && list.current && anchor >= 0) list.current.scrollTop = restoreScroll.current.scrollTop;
    restoreScroll.current = undefined;
  }, [anchor]);
  useImperativeHandle(listRef, () => ({
    focus: () => list.current?.focus(),
    position: () => ({ newest, page, scrollTop: list.current?.scrollTop ?? 0 }),
    // Only agent notes hidden above the pinned page belong in the arrival count.
    pendingPeers: () => history.slice(total).filter(note => note.role === "agent").map(note => note.id),
  }), [history, total, newest, page]);
  useLayoutEffect(() => {
    if (!expanded || !peers.length) setAgentsOnly(false);
    if (!expanded || (hold && anchor < 0)) setHold(undefined);
    else if (visiting && !hold) setHold({ newest, page: 0 });
    else if (!visiting && hold && !page && !pending && (list.current?.scrollTop ?? 0) <= 4) setHold(undefined);
  }, [expanded, hold, anchor, peers.length, visiting, page, pending, newest]);
  const navigate = (nextPage?: number) => {
    setHold(nextPage !== undefined && (nextPage || pending) ? { newest, page: nextPage } : undefined);
    if (list.current) {
      list.current.scrollTop = 0;
      list.current.focus({ preventScroll: true });
    }
  };
  if (!expanded && notes.at(-1)?.role === "user") return null;
  return <>
    {expanded && ((!inbox && peers.length > 0) || total > PAGE_SIZE || pending > 0) &&
      <div className="team-note-nav">
        {!inbox && !!peers.length && <button type="button" aria-pressed={filtered} onClick={() => {
          setAgentsOnly(!filtered);
          setHold(undefined);
          if (list.current) list.current.scrollTop = 0;
        }}>{t("missions.talk.agentNotes", { count: peers.length })}</button>}
        {total > PAGE_SIZE && <>
          <button type="button" disabled={!page} onClick={() => navigate(page - 1)}>{t("missions.talk.newer")}</button>
          <span>{total - end + 1}–{total - start} / {total}</span>
          <button type="button" disabled={!start} onClick={() => navigate(page + 1)}>{t("missions.talk.older")}</button>
        </>}
        {(pending > 0 || page > 1) && <button type="button" className="team-note-latest" onClick={() => navigate()}>
          {pending ? t("missions.talk.newNotes", { count: pending }) : t("missions.detail.activityLatest")} ↑</button>}
      </div>}
    <div ref={list} className="team-notes" role="region" tabIndex={0} aria-label={inbox ?? t("missions.talk.team")}
      onScroll={event => {
        if (!expanded || page || visiting) return;
        if (event.currentTarget.scrollTop > 4) {
          if (!hold) setHold({ newest, page: 0 });
        } else if (!pending && hold) setHold(undefined);
      }}>
      {history.slice(start, end).reverse().map(message => <Note key={message.id} message={message} preview={!expanded}
        names={names} recipients={recipients} reply={reply} focusTask={focusTask} replaced={replacements.has(message.id)} />)}
    </div>
  </>;
}

function RequestStamp({ request, run, next }: {
  request: Decision; run: Run | null; next?: OfficeBinding | null;
}) {
  const author = run?.binding_snapshot;
  return <small className="team-request-stamp">
    <time dateTime={request.created_at}>{formatClock(request.created_at)}</time>
    {(author || next !== undefined) && <> · <RequestModels cli={author && run ? runModelText(run) : undefined}
      authorAssignment={assignmentKey(author)} authorProvider={author?.provider_id} next={next} /></>}
  </small>;
}

function SpeakerStamp({ mission, task, run, disconnected, inline }: {
  inline: boolean;
  mission: Mission; task: Task; run: Run | null; disconnected: boolean;
}) {
  const { t } = useI18n();
  const execution = officeExecution(mission.state, task, run);
  const timing = execution && instructionTimingKey(mission, run);
  // The station already identifies the active model and execution state.
  if (inline) return !disconnected && timing ? <small className="team-speaker-stamp">
    <span data-live={timing === "missions.talk.liveInput" || undefined}>{t(timing)}</span>
  </small> : null;
  const status = !disconnected && execution && t(timing ?? execution.labelKey);
  const { model, labelKey } = runModelDisplay(run);
  const description = run && runModelText(run);
  if (!status && !description) return null;
  return <small className="team-speaker-stamp">
    {status && <span data-live={timing === "missions.talk.liveInput" || undefined}>{status}</span>}
    {status && description && " · "}
    {description && <bdi title={model ? t(labelKey) + " · " + description : undefined}>{description}</bdi>}
  </small>;
}

function deliveryRequests(selected: Task, decisions: readonly Decision[] = []) {
  const requests = taskInputs(selected, decisions);
  const related = requests[0] ?? decisions.find(d => d.state === "open" && d.mission_id === selected.mission_id &&
    d.kind !== "approval" && d.kind !== "product" && (d.affected_task_ids.includes(selected.id)
    || (!!selected.active_run_id && d.requesting_run_id === selected.active_run_id)));
  const waiting = !selected.active_run_id && ["ready", "planned", "blocked"].includes(selected.state);
  return { requests, related, waiting };
}

function DeliveryHint({ mission, tasks, workById, selected, assigned, decisions, focusTask, openDecision, openChat, manage, full, disconnected, comparingTaskId,
  delivery: { requests, related, waiting } }: Props & {
  delivery: ReturnType<typeof deliveryRequests>;
  assigned?: OfficeBinding;
  selected: Task; full: boolean; openChat: OpenBoardChat;
}) {
  const { t } = useI18n();
  const primary = useMissionStore(s => selectPrimaryRun(s, selected));
  const { run, binding, model, labelKey } = teamAssignment(selected, primary, assigned);
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const question = requests[0];
  const blocked = firstBlockingDecision(mission.id, decisions ?? [],
    id => workById ? workById.get(id)?.task : tasks.find(task => task.id === id));
  const parents = useMemo(() => {
    if (!waiting || !selected.depends_on.length) return [];
    if (workById) return unfinishedParents(selected, workById);
    const work = new Map<string, CrewTask>();
    for (const task of tasks) {
      if (!selected.depends_on.includes(task.id)) continue;
      const decision = taskInputs(task, decisions ?? [])[0];
      work.set(task.id, { task, decision, lane: laneFor(task, !!decision), status: taskStatusDisplay(task, null).labelKey });
    }
    return unfinishedParents(selected, work);
  }, [waiting, selected, workById, tasks, decisions]);
  const editWait = waiting ? workById?.get(selected.id)?.editWait : undefined;
  const ready = waiting && !editWait && mission.state === "running" && !parents.length && !blocked && !selected.dispatch_after_unix_ms &&
    !selected.blocked_code && !full;
  const { queue, reason } = useHostWait(ready, mission.id, selected.id);
  if (!messageTargetAcceptsInput(mission, selected)) return null;
  const quotaWait = waiting && waitingForQuota(selected);
  const editing = !parents.length && !quotaWait && mission.state === "running" ? editWait : undefined;
  const visibleParents = blocked && focusTask ? parents.slice(0, parentPreviewCount).map(({ parent }) =>
    parent && contactRequest(parent, decisions)?.id) : [];
  const status = t(instructionDeliveryKey(mission, run, question?.kind, waiting));
  return <div className="team-delivery">
    <small>{binding && llmName(binding) + " · "}{model && t(labelKey) + " " + model + " · "}
      {binding?.effort && "Effort " + binding.effort + " · "}{status}</small>
    {question && openDecision ? <ChatRequests requests={requests} showOutput={showOutput} open={openDecision} />
      : related && openDecision && <button key={related.id} type="button" disabled={disconnected} onClick={() => openDecision(related.id)}>
      {t("missions.talk.answer")} ↗</button>}
    {waiting && blocked && openDecision && <WaitingDecision source="chat" missionId={mission.id} decisions={decisions ?? []}
      open={openDecision} disabled={disconnected} shown={[related?.id, ...visibleParents]} owners={editing?.map(entry => entry.owner)} />}
    {!related && !(waiting && blocked) && <TaskModelAction mission={mission} item={workById?.get(selected.id)} disconnected={disconnected}
      comparing={selected.id === comparingTaskId} includeQueue={!parents.length && !blocked} manage={manage} />}
    {!!parents.length && focusTask && <TaskPrerequisites key={selected.id} task={selected} parents={parents} source="chat" manage={manage}
      mission={mission} decisions={decisions} disconnected={disconnected} locate={focusTask}
      openDecision={openDecision} openChat={openChat} />}
    {editing && <BoardEditWaitLinks source="chat" wait={editing} waitingId={selected.id} locate={focusTask}
      decisions={decisions ?? []} disconnected={disconnected} openDecision={openDecision} openChat={openChat} />}
    {waiting && !editing && !parents.length && !related && !blocked && mission.state === "running" &&
      <small>{quotaWait ? <AutomaticWaitText task={selected} />
          : selected.blocked_code ? compactBlockedReason(t, selected.blocked_code)
          : selected.dispatch_after_unix_ms ? t("missions.talk.delayed")
          : full ? t("missions.talk.full")
          : queue ? t("missions.detail.queuePosition", queue) : ready && (reason ?? t("missions.team.readyReason"))}</small>}
  </div>;
}

// The recipient is pinned until the user chooses another owner. The list itself follows live edits.
function EditPeers({ target, item, decisions, openDecision, focusTask, openChat, showGate, shownRequest, drafts }: {
  target: string; item?: CrewTask; openChat: OpenBoardChat;
  showGate: boolean; shownRequest?: string; drafts: ReadonlySet<string>;
} & Pick<Props, "decisions" | "openDecision" | "focusTask">) {
  const { t } = useI18n();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const wait = item?.editWait;
  const multiple = !!wait && wait.length > 1;
  const peers = useMemo(() => wait?.filter(({ owner }) => owner.id !== target) ?? [], [wait, target]);
  const current = wait?.find(({ owner }) => owner.id === target);
  const showPeers = peers.length > 0 && (!multiple || expanded);
  const task = item?.task;
  const waiting = task && !task.active_run_id && (task.state === "ready" || task.state === "planned" || waitsForDependency(task));
  const input = task && !waiting && openDecision ? taskInputs(task, decisions ?? [])[0] : undefined;
  const requests = useMemo(() => {
    if (!multiple || !openDecision || !decisions?.length) return [];
    return peers.flatMap(peer => {
      const { owner } = peer;
      if (!owner.active_run_id) return [];
      const inputs = taskInputs(owner, decisions, owner.active_run_id);
      return inputs.length ? [{ peer, runId: owner.active_run_id, first: inputs[0], count: inputs.length }] : [];
    }).sort((a, b) => requestOrder(a.first, b.first));
  }, [multiple, openDecision, decisions, peers]);
  const live = useMissionStore(useShallow(state => requests.filter(({ peer: { owner }, runId }) =>
    currentAuthor(state, owner.mission_id, owner.id, runId))));
  const pending = live.reduce((sum, request) => sum + request.count, 0);
  const ordered = useMemo(() => {
    if (!showPeers || !live.length) return peers;
    const first = new Set(live.map(request => request.peer));
    return [...first, ...peers.filter(peer => !first.has(peer))];
  }, [showPeers, live, peers]);
  useLayoutEffect(() => {
    if (!multiple && expanded) setExpanded(false);
    // A completed peer or a new approval can replace the focused action mid-navigation.
    if (focused.current && !focused.current.isConnected) {
      focused.current = null;
      if (document.activeElement === document.body) {
        (toggle.current ?? container.current?.parentElement?.querySelector<HTMLButtonElement>("[data-chat-back-waiting]"))
          ?.focus({ preventScroll: true });
      }
    }
  });
  return <div ref={container} className="team-edit-peers"
    onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !expanded || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      setExpanded(false);
      toggle.current?.focus();
    }}>
    <span role="status" aria-atomic="true">
      {multiple ? <button type="button" data-edit-others ref={toggle} aria-expanded={expanded} aria-controls={panelId}
        onClick={() => setExpanded(value => !value)}>
        {editWaitText(t, wait)}
        {!!pending && <strong> · {t("missions.talk.requestCount", { count: pending })}</strong>}
        <span aria-hidden="true">{expanded ? " ▴" : " ▾"}</span>
      </button> : peers.length ? t("missions.team.editWait") : wait ? editWaitText(t, wait) : item && t(item.status)}
      {multiple && current && <> · <bdi>{current.paths[0]}</bdi></>}
    </span>
    {current && current.paths.length > 1 && <MoreEditPaths paths={current.paths}
      task={`#${current.owner.ordinal + 1} ${current.owner.title}`} />}
    {task && waiting && showGate && openDecision && decisions?.some(d => d.blocking) &&
      <WaitingDecision source="chat" missionId={task.mission_id} decisions={decisions} open={openDecision}
        shown={[shownRequest]} owners={showPeers ? ordered.map(peer => peer.owner) : undefined} />}
    {task && input && openDecision && input.id !== shownRequest &&
      <button type="button" key={input.id} data-waiter-request={input.id}
        aria-label={t(requestAction(input, drafts)) + " · #" + (task.ordinal + 1) + " " + task.title}
        onClick={() => {
          const state = useMissionStore.getState();
          const current = state.tasks[task.id];
          const mission = state.missions[task.mission_id];
          if (!current || !mission || !messageTargetAcceptsInput(mission, current) || current.active_run_id !== task.active_run_id) return;
          const requests = taskInputs(current, selectOpenDecisions(state, task.mission_id));
          if (requests.some(d => d.id === input.id && d.requesting_run_id === input.requesting_run_id)) openDecision(input.id);
        }}>{t(requestAction(input, drafts))} ↗</button>}
    <div id={panelId} hidden={!showPeers}>
      {item && showPeers &&
        <BoardEditWaitLinks source="peer" wait={ordered} waitingId={item.task.id} locate={focusTask}
          decisions={decisions ?? []} disconnected={false} openDecision={openDecision} openChat={openChat} />}
    </div>
  </div>;
}

export function TeamConversation(props: Props) {
  const { mission, tasks, disconnected } = props;
  const { t } = useI18n();
  const prefix = useId() + "-talk-";
  const editor = useRef<HTMLDivElement>(null);
  const chat = useMissionUiStore(s => s.perMission[mission.id]?.teamChat);
  const expanded = chat?.expanded ?? false;
  const target = chat?.target ?? "";
  const comparing = !!target && props.comparingTaskId === target;
  const replyRunId = chat?.replyRunId;
  const replyChanged = useMissionStore(s => !!replyRunId && !currentAuthor(s, mission.id, target, replyRunId));
  const liveCount = useMissionStore(s => selectLiveRunCount(s, mission.id));
  const messages = useMissionStore(s => selectMissionMessages(s, mission.id));
  const showLogs = useMissionUiStore(s => s.showFleetOutput);
  const decisions = useMissionStore(s => s.decisions);
  const notes = useMemo(() => messages.filter(m => m.role !== "system" ||
    isTaskAnswer(m, selectDecisionByAnswerMessage({ decisions }, mission.id, m.id))), [messages, decisions, mission.id]);
  const { issues, latest, queued, replacements } = useTeamDelivery(mission, notes);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const reviewToggle = useRef<HTMLButtonElement>(null);
  const reviewOrigin = useRef<HTMLButtonElement | null>(null);
  const [missedChat, setMissedChat] = useState<{ taskId: string; runId: string }>();
  const replacement = useMissionStore(s => {
    if (!missedChat || disconnected) return;
    const task = s.tasks[missedChat.taskId];
    const runId = task?.active_run_id;
    if (runId && runId !== missedChat.runId && currentAuthor(s, mission.id, missedChat.taskId, runId)) return s.runs[runId];
  });
  const peers = useMemo(() => notes.filter(note => note.role === "agent"), [notes]);
  const inboxes = useMissionStore(s => notes.length ? selectFleetInboxes(s, mission.id) : undefined);
  const newestPeer = peers.at(-1)?.id ?? null;
  // Start on the requested note. Mounting the general feed first would fetch unrelated bodies.
  const [reading, setReading] = useState<InboxSelection | undefined>(() => props.incomingNote && {
    ...props.incomingNote, linkedToChat: true, label: t("missions.result.unknownTask"),
    since: chat ? chat.lastPeer : newestPeer, pending: chat?.pendingPeers ?? [],
  });
  const returnNote = chat?.returnNote;
  const canReturn = useMissionStore(s => !!returnNote && availablePosition(s, mission.id, returnNote));
  const inboxRun = useMissionStore(s => reading && s.tasks[reading.taskId]?.active_run_id);
  const received = reading && inboxRun === reading.runId
    ? inboxes?.get(reading.taskId)?.peers : undefined;
  // Fleet inboxes are newest first. TeamNotes paginates a chronological array.
  const singleNote = !!reading?.cursor;
  const thread = useMemo(() => {
    if (!received) return [];
    return singleNote ? received : received.slice().reverse();
  }, [received, singleNote]);
  const [initialPeer] = useState(newestPeer);
  const since = reading ? reading.since : chat ? chat.lastPeer : initialPeer;
  const pending = reading ? reading.pending : chat?.pendingPeers;
  // A receipt update is not a new note. Opening one inbox leaves other arrivals pending.
  const arrivals = useMemo(() => {
    const ids = new Set<string>();
    if (expanded && !reading) return ids;
    const index = since ? peers.findIndex(note => note.id === since) : -1;
    if (!since || index >= 0) {
      for (let i = index + 1; i < peers.length; i++) ids.add(peers[i].id);
    }
    if (pending?.length) {
      const saved = new Set(pending);
      for (const note of peers) if (saved.has(note.id)) ids.add(note.id);
    }
    if (ids.size) for (const note of thread) ids.delete(note.id);
    return ids;
  }, [expanded, reading, peers, since, pending, thread]);
  // Oldest first, including arrivals carried over from an earlier inbox. A receipt change
  // or a retry must not route an old message to the new occupant of the same seat.
  const waiting = useMemo(() => arrivals.size ? peers.filter(m => arrivals.has(m.id)) : [], [arrivals, peers]);
  const nextNote = useMissionStore(s => waiting.find(note => {
    const id = note.target_task_id;
    const run = id && s.tasks[id]?.active_run_id;
    return id && run && (note.run_id ? note.run_id === run : note.delivery === "queued") &&
      currentAuthor(s, mission.id, id, run);
  }));
  const nextTask = useMissionStore(s => nextNote?.target_task_id ? s.tasks[nextNote.target_task_id] : undefined);
  const historyPanel = useRef<NoteListHandle>(null);
  const singlePanel = useRef<HTMLDivElement>(null);
  const [bookmark, setBookmark] = useState<InboxPosition>();
  const canResume = useMissionStore(s => !!bookmark && availablePosition(s, mission.id, bookmark));
  const teamToggle = useRef<HTMLButtonElement>(null);
  const editLink = chat?.editLink;
  const focusedSpeaker = useRef<{ element: HTMLElement; card: HTMLElement } | null>(null);
  const backToHistory = useRef<HTMLButtonElement>(null);
  const focusedNote = useRef<HTMLElement | null>(null);
  const pendingPeers = () => {
    if (reading?.cursor && received) {
      const { pending } = notePosition(received, reading.cursor);
      return [...arrivals, ...received.slice(0, pending).map(m => m.id)];
    }
    return [...arrivals, ...(historyPanel.current?.pendingPeers() ?? [])];
  };
  const focusHistory = useRef(false);
  const browse = (next?: InboxPosition, arrival = false) => {
    focusHistory.current = true;
    // Keep one way back through a series of arrivals. Never save a body or a visibility setting.
    if (!arrival) setBookmark(undefined);
    else if (reading && !canResume && thread.length) {
      const { taskId, runId, label, cursor, linkedToChat } = reading;
      setBookmark({ taskId, runId, label, cursor, linkedToChat, page: historyPanel.current?.position() });
    }
    setReading(next && { ...next, since: newestPeer, pending: pendingPeers(), revealed: arrival && !showLogs });
    // Browsing notes does not change the draft, the recipient or the fleet's pinned chat.
    if (!expanded) useMissionUiStore.getState().patchUi(mission.id, {
      teamChat: { expanded: true, target, replyRunId, draftRuns: chat?.draftRuns, returnNote, editLink, lastPeer: newestPeer },
    });
  };
  useLayoutEffect(() => {
    // An answer elsewhere can promote the focused secondary request to the main button.
    const speaker = focusedSpeaker.current;
    if (speaker && !speaker.element.isConnected) {
      focusedSpeaker.current = null;
      if (document.activeElement === document.body) {
        const button = speaker.card.isConnected ? speaker.card.querySelector<HTMLButtonElement>(".team-speaker:not(:disabled)") : null;
        (button ?? teamToggle.current)?.focus({ preventScroll: true });
      }
    }
    const previous = focusedNote.current;
    if (previous && !previous.isConnected) focusedNote.current = null;
    if (focusHistory.current) {
      focusHistory.current = false;
      if (historyPanel.current) historyPanel.current.focus();
      else if (singlePanel.current) singlePanel.current.focus();
      else backToHistory.current?.focus();
    } else if (previous && !previous.isConnected && document.activeElement === document.body) {
      // A reassignment can remove a note, reply button or collapsed chat shortcut.
      (backToHistory.current ?? teamToggle.current)?.focus({ preventScroll: true });
    }
  });
  const drafts = useMessageDraftRecipients(mission.id, tasks);
  const replyDrafts = useReplyDrafts(mission.id);
  const setChat = (expanded: boolean, target: string, requestedRun?: string, origin?: NoteOrigin,
    { readdress, link }: { readdress?: boolean; link?: EditChatLink } = {}) => {
    setMissedChat(undefined);
    if (!expanded) {
      setBookmark(undefined);
      setReading(undefined);
    }
    const store = useMissionStore.getState();
    // Only an explicit recipient change may move an existing draft to a retry.
    // The currently selected task keeps its pin in replyRunId, the others in draftRuns.
    const draftRuns = new Map(chat?.draftRuns);
    for (const id of draftRuns.keys()) if (!drafts.has(id)) draftRuns.delete(id);
    if (chat?.target && chat.target !== target && chat.replyRunId && drafts.has(chat.target)) {
      draftRuns.set(chat.target, chat.replyRunId);
    }
    const previous = chat?.target === target ? chat.replyRunId : draftRuns.get(target);
    const pinned = !readdress && drafts.has(target) ? previous ?? requestedRun : requestedRun;
    draftRuns.delete(target);
    const runId = pinned ?? store.tasks[target]?.active_run_id;
    const back = origin && origin.runId !== runId ? origin : undefined;
    const position = expanded && runId && currentAuthor(store, mission.id, target, runId)
      ? { taskId: target, runId, ...(back ? { returnNote: back } : origin && { noteCursor: origin.cursor }) } : undefined;
    rememberBoardChat(mission.id, position);
    useMissionUiStore.getState().patchUi(mission.id, {
      officeReturn: target ? { taskId: target, chat: position } : undefined,
      teamChat: {
        expanded, target, replyRunId: pinned ?? position?.runId, draftRuns, returnNote: back, lastPeer: newestPeer,
        editLink: link ?? (readdress && expanded && target === chat?.target ? editLink : undefined),
        pendingPeers: expanded ? undefined : pendingPeers(),
      },
    });
  };
  const names = useMemo(() => taskDisplayNames(tasks, task => [roleLabel(t, task.role), task.title].join(" · ")), [tasks, t]);
  const editable = messageTargetAcceptsInput(mission, null) && mission.state !== "draft";
  const hasDrafts = mission.state !== "draft" && drafts.size > 0;
  const recipients = useMemo(() => tasks.filter(task => messageTargetAcceptsInput(mission, task)), [mission, tasks]);
  // 종료된 대상은 초안을 읽을 때만 목록에 남긴다. 답장과 발화자 목록은 수신 가능한 대상만 사용한다.
  const closedDrafts = hasDrafts ? tasks.filter(task => drafts.has(task.id) && !messageTargetAcceptsInput(mission, task)) : [];
  const selected = target ? tasks.find(task => task.id === target) : undefined;
  const canMessageSelected = editable && !!selected && messageTargetAcceptsInput(mission, selected);
  const replacementRun = selected?.active_run_id;
  const pendingRun = useRecipientRunProblem(selected);
  const activeInbox = replacementRun ? inboxes?.get(target) : undefined;
  const lastInstruction = replacementRun ? activeInbox?.last : latest.get(target || null);
  const queuedCount = replacementRun ? activeInbox?.queued : queued.get(target || null);
  const canReaddress = useMissionStore(s => replyChanged && !!replacementRun &&
    currentAuthor(s, mission.id, target, replacementRun));
  const canQueue = replyChanged && canMessageSelected && !replacementRun &&
    ["planned", "ready", "blocked", "awaiting_input"].includes(selected.state);
  const changedRequests = replyChanged && editable && selected && !disconnected
    ? taskInputs(selected, props.decisions ?? []) : [];
  // A completed question clears active_run_id, but its author still needs an answer.
  const roster = useMemo(() => recipients
    .filter(task => task.state === "awaiting_input" || (task.active_run_id && task.state === "running"))
    .map(task => ({ task, requests: taskInputs(task, props.decisions ?? []) }))
    .sort((a, b) => {
      const first = a.requests[0], second = b.requests[0];
      if (first && second) return requestOrder(first, second);
      return Number(!!second) - Number(!!first);
    }), [recipients, props.decisions]);
  const output = useTeamOutputSession(mission.id, showLogs, roster);
  const [showEveryone, setShowEveryone] = useState(false);
  const [openReceipts, setOpenReceipts] = useState<ReadonlySet<string>>(() => new Set());
  const keepReceiptVisible = useCallback((runId: string) => {
    setOpenReceipts(previous => new Set(previous).add(runId));
    return () => setOpenReceipts(previous => {
      const next = new Set(previous);
      next.delete(runId);
      return next;
    });
  }, []);
  const { speakers, hiddenCount, requestCount } = useMemo(() => {
    const requests = new Set<string>();
    const keep = new Set<string>();
    const cards = roster.map(item => {
      const { task } = item;
      for (const request of item.requests) requests.add(request.id);
      const inbox = task.active_run_id ? inboxes?.get(task.id) : undefined;
      const fresh = arrivals.size && inbox ? inbox.peers.reduce((n, m) => n + Number(arrivals.has(m.id)), 0) : 0;
      // Never tuck away an active conversation, an unsent draft or a request behind the preview limit.
      if (item.requests.length || task.state === "awaiting_input" || fresh || inbox?.issues.length ||
          drafts.has(task.id) || (expanded && task.id === target) ||
          (task.active_run_id && openReceipts.has(task.active_run_id)) ||
          (reading?.taskId === task.id && reading.runId === task.active_run_id)) keep.add(task.id);
      return { ...item, inbox, fresh };
    });
    for (const { task } of cards) {
      if (keep.size >= SPEAKER_PREVIEW) break;
      keep.add(task.id);
    }
    const hiddenCount = cards.length - keep.size;
    return {
      speakers: showEveryone || !hiddenCount ? cards : cards.filter(({ task }) => keep.has(task.id)),
      hiddenCount, requestCount: requests.size,
    };
  }, [roster, inboxes, arrivals, drafts, expanded, target, reading, openReceipts, showEveryone]);
  useLayoutEffect(() => {
    if (showEveryone && roster.length <= SPEAKER_PREVIEW) setShowEveryone(false);
  }, [showEveryone, roster.length]);
  // A returned question may outlive a model change. Read its author from the run,
  // and look up all next assignments together, including edits that kept their ID.
  const authorRuns = useMissionStore(useShallow(s => speakers.map(({ task, requests }) => {
    if (!requests[0]) {
      const active = task.active_run_id ? s.runs[task.active_run_id] : null;
      return matchesRecipientRun(task, active) ? active : null;
    }
    const id = requests[0].requesting_run_id;
    const run = id ? s.runs[id] : null;
    return run && run.id === id && run.mission_id === task.mission_id && run.task_id === task.id && run.attempt === task.attempt_count
      ? run : null;
  })));
  const replyBindings = speakers.map(({ task, requests }, index) => {
    const run = authorRuns[index];
    return run && requests[0] && isReturnedQuestion(requests[0], task, run)
      ? task.binding_id : null;
  });
  const pendingIds = !disconnected && props.boardModels === undefined
    ? replyBindings.filter((id): id is string => !!id) : [];
  const selectedBinding = selected && teamBindingId(selected, mission.role_bindings);
  if (props.boardModels === undefined && !disconnected && expanded && selectedBinding && !selected?.active_run_id) {
    pendingIds.push(selectedBinding);
  }
  const catalog = useBindingCatalog(pendingIds, 0, selected ? [selected] : undefined);
  const assignments = props.boardModels === undefined ? catalog.models : props.boardModels;
  const selectedModel = selectedBinding ? assignments?.get(selectedBinding) : undefined;
  const unconfirmed = !!selectedBinding && !replacementRun && !selectedModel;
  const disabledNext = canQueue && selectedModel?.enabled === false ? selectedModel : null;
  const refreshModels = props.boardModels === undefined ? catalog.retry : props.refreshBoardModels;
  const priorAuth = useMissionStore(useShallow(s => showLogs ? speakers.map(({ task, requests }, index) => {
    const run = authorRuns[index];
    if (!run || !requests[0] || !isReturnedQuestion(requests[0], task, run)) return undefined;
    const next = replyBindings[index];
    const runtime = next ? assignments?.get(next)?.runtime : run.binding_snapshot?.runtime;
    const old = selectPriorAuthFailure(s, task, run)?.binding_snapshot?.runtime;
    return old && runtime && old !== runtime ? runtimeNames[old] : undefined;
  }) : []));
  const focusEditor = useRef(false);
  const focusComposer = () => {
    const panel = editor.current;
    if (!panel) return;
    const action = panel.querySelector<HTMLButtonElement>("[data-confirm-recipient]:not(:disabled), [data-testid=draft-recipient]:not(:disabled)")
      ?? panel.querySelector<HTMLButtonElement>(".team-recipient-change button:not(:disabled)");
    (action ?? panel.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)")
      ?? panel.querySelector<HTMLButtonElement>(".mission-composer button:not(:disabled)")
      ?? panel.querySelector("select"))?.focus();
  };
  const chooseRecipient = (runId?: string) => {
    const state = useMissionStore.getState();
    const task = state.tasks[target];
    if (disconnected || !task || !messageTargetAcceptsInput(state.missions[mission.id] ?? mission, task)) return;
    if (runId ? !currentAuthor(state, mission.id, target, runId) : !!task.active_run_id) return;
    if (!selected || !readdressDraft(mission, selected, selectedModel)) return;
    focusEditor.current = true;
    setChat(true, target, runId, undefined, { readdress: true });
  };
  const address = (id: string, runId?: string, origin?: NoteOrigin, link?: EditChatLink) => {
    setMissedChat(undefined);
    if (expanded && id === target && (!runId || runId === replyRunId || (replyChanged && drafts.has(id)))) {
      if (origin || link) setChat(true, id, replyRunId ?? runId, origin, { link });
      focusComposer();
      return;
    }
    focusEditor.current = true;
    // Resuming the same draft from a speaker keeps the way back to the waiting task.
    const resumeLink = !expanded && id === target && drafts.has(id) && !origin && !runId ? editLink : undefined;
    setChat(true, id, runId, origin, { link: link ?? resumeLink });
  };
  const resume = (origin: NoteOrigin, revealed = false) => {
    setBookmark(undefined);
    setReading({ ...origin, linkedToChat: true, label: names.get(origin.taskId) ?? t("missions.result.unknownTask"),
      since: newestPeer, pending: pendingPeers(), revealed });
  };
  const reply: Reply = (id, runId, message) => {
    const taskId = message.target_task_id;
    const store = useMissionStore.getState();
    const receiver = taskId && store.tasks[taskId]?.active_run_id;
    if (reading && (reading.taskId !== taskId || reading.runId !== receiver)) return;
    const inbox = taskId && receiver ? selectFleetInboxes(store, mission.id).get(taskId)?.peers : undefined;
    const origin = taskId && receiver && currentAuthor(store, mission.id, taskId, receiver) && inbox?.some(m => m.id === message.id) ? {
      taskId, runId: receiver, cursor: reading?.cursor?.id === message.id
        ? reading.cursor : { id: message.id, latest: inbox[0].id },
    } : undefined;
    address(id, runId, origin);
  };
  const moveCursor = (cursor: NoteCursor) => {
    if (!reading?.cursor) return;
    setReading({ ...reading, cursor });
    // Browsing while composing a reply must keep the original return address.
    if (reading.linkedToChat && reading.taskId === target && reading.runId === replyRunId &&
        currentAuthor(useMissionStore.getState(), mission.id, target, replyRunId)) {
      const position = { taskId: target, runId: replyRunId, noteCursor: cursor };
      rememberBoardChat(mission.id, position);
      useMissionUiStore.getState().patchUi(mission.id, { officeReturn: { taskId: target, chat: position } });
    }
  };
  useImperativeHandle(props.addressRef, () => (id: string, runId?: string, edit?: EditChatLink) => {
    const ownerRun = edit?.board?.runId;
    if (ownerRun && (disconnected || !currentAuthor(useMissionStore.getState(), mission.id, id, ownerRun))) return false;
    const origin = runId ? props.incomingNote : undefined;
    if (origin) resume(origin);
    else if (runId) {
      setBookmark(undefined);
      setReading(undefined);
    }
    // A fleet or office visit can outlive its run. Never redirect its draft to a retry.
    if (runId && !currentAuthor(useMissionStore.getState(), mission.id, id, runId)) {
      if (chat?.expanded && target === id && !replyRunId) {
        useMissionUiStore.getState().patchUi(mission.id, { teamChat: { ...chat, expanded: false, replyRunId: runId, editLink: undefined } });
      }
      setMissedChat({ taskId: id, runId });
      return false;
    }
    if (!editable || !recipients.some(task => task.id === id)) return false;
    address(id, ownerRun ?? runId ?? (id === target ? replyRunId : undefined), origin, edit);
    return true;
  });
  useLayoutEffect(() => {
    if (focusEditor.current) focusComposer();
    focusEditor.current = false;
  }, [expanded, target, replyRunId, missedChat]);
  const byId = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);
  const replyIssues = <ReplyIssues missionId={mission.id} tasks={byId} returnMessageId={props.returnReplyId}
    open={(taskId, runId, replyMessageId) => {
      rememberBoardSeat(mission.id, taskId);
      useMissionUiStore.getState().selectTask(mission.id, taskId, { from: "board", runId, replyMessageId });
    }} />;
  const quiet = !editable && !notes.length && !hasDrafts && !missedChat;
  // Keep the stations mounted when an agent finishes with no chat history.
  if (quiet && !props.renderCrew) return replyIssues;
  const options = [...recipients, ...closedDrafts];
  const waitingTask = editLink && editLink.waitingId !== target ? byId.get(editLink.waitingId) : undefined;
  const waitingWork = waitingTask && !disconnected ? props.workById?.get(waitingTask.id) : undefined;
  const delivery = expanded && selected && canMessageSelected && !disconnected && !replyChanged && !pendingRun
    ? deliveryRequests(selected, props.decisions) : undefined;
  const canWrite = editable && !!waitingTask && messageTargetAcceptsInput(mission, waitingTask);
  const hasWaitingDraft = !!waitingTask && drafts.has(waitingTask.id);
  const canReturnToChat = canWrite || hasWaitingDraft;
  const backOnEscape = canReturnToChat && editLink?.fromChat;
  const waitingAction = !canReturnToChat ? t("missions.crew.locate")
    : !canWrite ? t("missions.talk.readOnlyDraft")
    : backOnEscape ? null : t(hasWaitingDraft ? "missions.talk.resumeDraft" : "missions.office.goToChat");
  const returnToWaiter = () => {
    if (!waitingTask || !editLink) return;
    if (!canReturnToChat) {
      props.focusTask?.(waitingTask.id, "parent:waiter");
      return;
    }
    address(waitingTask.id, undefined, undefined, editLink.board && {
      waitingId: waitingTask.id, board: editLink.board,
    });
  };
  const inboxTitle = reading && t("missions.talk.inbox", { name: names.get(reading.taskId) ?? reading.label });
  const label = (task: Task) => names.get(task.id) ?? task.title;
  const first = roster[0];
  const nextRequest = first?.requests[0];
  const requestBadge = requestCount > 0 && <strong className="team-request-count" role="status" aria-atomic="true">
    {t("missions.talk.requestCount", { count: requestCount })}
  </strong>;
  const openArrival = () => {
    if (!nextNote || !nextTask?.active_run_id) return;
    const position = {
      taskId: nextTask.id, runId: nextTask.active_run_id, label: label(nextTask),
      cursor: { id: nextNote.id, latest: nextNote.id },
    };
    if (availablePosition(useMissionStore.getState(), mission.id, position)) browse(position, true);
  };
  const arrivalCount = t(reading ? "missions.talk.otherNotes" : "missions.talk.newPeers", { count: arrivals.size });
  const shortcut = nextTask && <button type="button" className="team-note-count team-next-note" key={nextNote?.id}
    title={t("missions.talk.openArrival", { name: label(nextTask) })}
    aria-description={t("missions.talk.openArrival", { name: label(nextTask) })} onClick={openArrival}>
    <span role="status">{arrivalCount}</span> → <bdi>{label(nextTask)}</bdi>
  </button>;
  const draftLabel = (id: string | null, canSend: boolean) => drafts.has(id)
    ? " · " + t(canSend ? "missions.talk.draft" : "missions.talk.readOnlyDraft") : "";
  // Use the same recipient order as the selector. The empty value addresses Lead.
  const draftTargets = hasDrafts ? options.filter(task => drafts.has(task.id)).map(task => task.id) : [];
  if (hasDrafts && drafts.has(null)) draftTargets.unshift("");
  const currentDraft = draftTargets.indexOf(target);
  const nextDraft = !expanded && currentDraft >= 0 ? target : draftTargets[currentDraft + 1] ?? draftTargets[0];
  const offerDraft = nextDraft !== undefined && (!expanded || nextDraft !== target);
  const draftTask = nextDraft ? byId.get(nextDraft) : undefined;
  const draftName = draftTask ? label(draftTask) : roleLabel(t, "lead");
  const draftReadOnly = !messageTargetAcceptsInput(mission, draftTask ?? null);
  const draftCount = hasDrafts && t("missions.talk.draftCount", { count: drafts.size });
  const reviewInstruction = (id: string, origin: HTMLButtonElement) => {
    reviewOrigin.current = origin;
    setReviewId(id);
    reviewToggle.current?.focus();
  };
  const closeReview = () => {
    setReviewId(null);
    const origin = reviewOrigin.current;
    reviewOrigin.current = null;
    if (origin?.isConnected && !origin.disabled) origin.focus();
    else (issues.length ? reviewToggle : teamToggle).current?.focus();
  };
  const reviewKeyDown: KeyboardEventHandler<HTMLElement> = event => {
    if (!reviewId || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) closeReview();
  };
  const receipt = { disabled: disconnected, showOutput: showLogs, issues, replacements, review: reviewInstruction };
  const merged = !!props.renderCrew;
  const speakerCards = new Map<string, ReactNode>();
  speakers.forEach(({ task, requests, inbox: delivery, fresh }, index) => {
    const question = requests[0];
    const next = replyBindings[index];
    const approval = question?.kind === "approval";
    const open = props.openDecision;
    const answer = question && open ? () => open(question.id) : undefined;
    const resumeDraft = drafts.has(task.id) && !(expanded && target === task.id);
    const chatAction = t(resumeDraft ? "missions.talk.resumeDraft" : "missions.detail.instruct");
    const runId = task.active_run_id;
    const receiptId = delivery?.last ? prefix + "receipt-" + task.id : undefined;
    const action = answer && question ? t(requestAction(question, replyDrafts))
      : resumeDraft ? chatAction : t("missions.talk.direct");
    const speaker = <button key={task.id} type="button"
      className={merged ? "team-speaker " + (answer ? "task-contact-request" : "task-contact-chat") : "team-speaker"}
      data-crew-contact={merged ? task.id : undefined}
      disabled={!!answer && disconnected}
      aria-describedby={receiptId}
      aria-pressed={answer ? undefined : expanded && target === task.id} style={fleetShell(task.binding_id ?? task.id)}
      onClick={answer ?? (() => address(task.id))}>
      {!merged && <DeskFigure compact role={task.role ?? undefined} prefix={prefix} />}
      <span>{merged ? <b><span className="team-speaker-name">#{task.ordinal + 1} · {label(task)} · </span>
        {action} →{question?.blocking && " · " + t("missions.decision.blocking")}</b> : <b>{label(task)}{question?.blocking && " · " + t("missions.decision.blocking")}
        {(answer || task.state === "awaiting_input") && " · " +
          t(answer && question ? requestAction(question, replyDrafts) : "missions.taskStatus.awaitingInput")}
      </b>}{!merged && !answer && resumeDraft && <span className="team-draft-link">{chatAction}</span>}
      {question ? <RequestStamp request={question} run={authorRuns[index]}
        next={next ? assignments?.get(next) ?? null : undefined} />
        : <SpeakerStamp inline={merged} mission={mission} task={task} run={authorRuns[index]} disconnected={disconnected} />}</span>
      {showLogs && (question ? <span className="team-bubble team-question">
        <RequestPreview kind={question.kind} question={question.question_ref} priorAuth={priorAuth[index]}
          fallback={t(approval ? "missions.talk.waitApproval" : "missions.taskStatus.awaitingInput")} />
      </span>
        : authorRuns[index] && <TeamOutput output={output} runId={authorRuns[index].id} />)}
    </button>;
    const issue = delivery?.issues[0];
    const reviewLabel = issue && delivery && deliveryReviewLabel(t, showLogs, delivery.issues.length);
    const inbox = delivery?.peers;
    const count = inbox?.length ?? 0;
    const inboxLabel = count ? t("missions.talk.received", { count }) +
      (fresh ? " · " + t("missions.talk.newPeers", { count: fresh }) : "") : "";
    const selectedInbox = reading?.taskId === task.id && reading.runId === runId;
    speakerCards.set(task.id, <div key={task.id} data-speaker-task={task.id} className={answer ? "team-speaker-request" : "team-speaker-slot"}
      onFocusCapture={event => { focusedSpeaker.current = { element: event.target, card: event.currentTarget }; }}
      onBlurCapture={event => { if (event.relatedTarget) focusedSpeaker.current = null; }}>
      {speaker}
      {delivery?.last && <InstructionReceipt {...receipt} key={"receipt-" + runId} id={receiptId} className="team-speaker-receipt"
        runId={runId} keepVisible={keepReceiptVisible} last={delivery.last} queued={delivery.queued} recipient={label(task)} />}
      {delivery && issue && <button type="button" key={issue.id} className="team-speaker-review"
        disabled={disconnected} aria-label={reviewLabel + " · " + label(task)}
        onClick={event => reviewInstruction(issue.id, event.currentTarget)}>
        {reviewLabel}
      </button>}
      {requests.length > 1 && open && <MoreRequests key={"requests-" + (runId ?? "returned")} requests={requests}
        name={label(task)} disabled={disconnected} showOutput={showLogs && !disconnected} open={open} />}
      {answer && <button type="button" className="link" aria-label={chatAction + " · " + label(task)}
        aria-pressed={expanded && target === task.id} onClick={() => address(task.id)}>
        {chatAction}
      </button>}
      {runId && count > 0 && <button type="button" className="team-inbox" key={runId}
        aria-label={inboxLabel + " · " + label(task)} data-fresh={!!fresh || undefined}
        aria-pressed={selectedInbox} onClick={() => browse(selectedInbox ? undefined : {
          taskId: task.id, runId, label: label(task),
        })}>
        {inboxLabel}
      </button>}
    </div>);
  });
  const collapseChat = () => {
    setChat(false, target, replyRunId, returnNote, { link: editLink });
    if (editLink?.board && props.restoreEditFocus) return props.restoreEditFocus(editLink.waitingId, editLink.board);
    const team = teamToggle.current?.closest(".team-talk");
    const buttons = team?.querySelectorAll<HTMLButtonElement>("[data-crew-contact]:not(:disabled)");
    const contact = target && buttons && [...buttons].find(button => button.dataset.crewContact === target);
    (contact || teamToggle.current)?.focus();
  };
  return <section className="team-talk" aria-label={t(quiet ? "missions.crew.title" : "missions.talk.team")}>
    {missedChat && <ResumeAgentChat task={replacement && recipients.find(item =>
      item.id === missedChat.taskId && item.active_run_id === replacement.id)}
      model={replacement && runModelText(replacement)} open={() => {
        if (!replacement || disconnected || !currentAuthor(useMissionStore.getState(), mission.id, missedChat.taskId, replacement.id)) return;
        focusEditor.current = true;
        setChat(true, missedChat.taskId, replacement.id, undefined, { readdress: true });
      }} />}
    {quiet ? replyIssues : <header onFocusCapture={event => { focusedNote.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) focusedNote.current = null; }}>
      <button type="button" ref={teamToggle} aria-expanded={expanded}
        onClick={() => expanded && editLink?.board ? collapseChat() : setChat(!expanded, target, replyRunId, returnNote, { link: editLink })}>
        {t("missions.talk.team")} · {notes.length}
        {!expanded && !shortcut && arrivals.size > 0 && <strong className="team-note-count"> · {arrivalCount}</strong>}
        {!offerDraft && draftCount && " · " + draftCount} {expanded ? "▴" : "▾"}
      </button>
      {offerDraft && <button type="button" className="team-next-draft"
        title={t(draftReadOnly ? "missions.talk.readOnlyDraft" : "missions.talk.resumeDraft") + " · " + draftName}
        onClick={event => {
          if (event.detail > 1) return;
          if (nextDraft === target) address(target, replyRunId, returnNote, editLink);
          else address(nextDraft);
        }}>
        {draftCount} → <bdi>{draftName}</bdi>
        {draftReadOnly && <small>{t("missions.talk.readOnly")}</small>}
      </button>}
      {!expanded && shortcut}
      {nextRequest && props.openDecision ? <button type="button" key={nextRequest.id} className="team-next-request"
        disabled={disconnected} title={nextRequest.affected_task_ids.length === 1 ? label(first.task) : undefined}
        onClick={event => { if (event.detail <= 1) props.openDecision?.(nextRequest.id); }}>
        {requestBadge}
        <span>{nextRequest.affected_task_ids.length === 1 && `#${first.task.ordinal + 1} · `}
          {t(requestAction(nextRequest, replyDrafts))} →</span>
      </button> : requestBadge}
      {merged && <FleetOutputToggle />}
      {hiddenCount > 0 && <button type="button" className="team-roster-toggle"
        aria-controls={prefix + "speakers"} aria-expanded={showEveryone}
        onClick={() => setShowEveryone(value => !value)}>
        {t(merged ? (showEveryone ? "missions.talk.fewerPreviews" : "missions.talk.morePreviews")
          : showEveryone ? "missions.talk.fewerSpeakers" : "missions.talk.moreSpeakers", { count: hiddenCount })}
      </button>}
      {editable && <span>{disconnected ? t("missions.disconnected") :
        t("missions.talk.live", { count: liveCount, max: mission.policy.max_parallel_runs })}</span>}
      {(issues.length > 0 || reviewId) && <button type="button" className="team-review-toggle" ref={reviewToggle}
        aria-expanded={!!reviewId} disabled={disconnected && !reviewId}
        onClick={() => reviewId ? closeReview() : setReviewId(issues[0]?.id ?? null)}
        onKeyDown={reviewKeyDown}>
        {reviewId ? t("missions.talk.closeReview") : deliveryReviewLabel(t, showLogs, issues.length)}
      </button>}
      {replyIssues}
      {editable && !(offerDraft && nextDraft === "") && <button type="button" onClick={() => address("")}>
        {t("missions.talk.toLead")}</button>}
    </header>}
    {!quiet && reviewId && <TeamDeliveryReview mission={mission} names={names} id={reviewId}
      issues={issues} replacements={replacements} select={setReviewId} focusTask={props.focusTask}
      onKeyDown={reviewKeyDown} sendBlocked={disconnected} comparingTaskId={props.comparingTaskId} />}
    {props.renderCrew ? props.renderCrew(speakerCards, prefix + "speakers")
      : !!speakers.length && <div className="team-speakers" id={prefix + "speakers"}>
        <DeskSymbols prefix={prefix} />
        {[...speakerCards.values()]}
      </div>}
    {!quiet && (expanded || showLogs) && (!!notes.length || reading) && <div onFocusCapture={event => { focusedNote.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) focusedNote.current = null; }}>
      {reading && <div className="team-inbox-heading">
        <strong>{inboxTitle}</strong>
        <button type="button" ref={backToHistory} onClick={() => browse()}>
          {t("missions.talk.allNotes")}
          {!shortcut && arrivals.size > 0 && <span role="status"> · {arrivalCount}</span>}
        </button>
        {shortcut}
        {bookmark && canResume && <button type="button" className="team-resume-inbox" onClick={() => {
          if (availablePosition(useMissionStore.getState(), mission.id, bookmark)) browse(bookmark);
        }}>← {t("missions.talk.resumeInbox")} · <bdi>{names.get(bookmark.taskId) ?? bookmark.label}</bdi></button>}
      </div>}
      {reading && !thread.length ? <p role="status">{t("missions.talk.inboxEnded")}</p> :
        reading?.cursor ? <div className="team-reading" ref={singlePanel} tabIndex={-1} role="group" aria-label={inboxTitle}>
          {!showLogs && <label className="fleet-note-toggle">
            <input type="checkbox" checked={!!reading.revealed}
              onChange={event => setReading({ ...reading, revealed: event.target.checked })} />
            {t("missions.talk.showReceived")}
          </label>}
          {(showLogs || reading.revealed) && <PeerNoteReader peers={received ?? []} cursor={reading.cursor} onCursor={moveCursor}>
            {message => <div className="team-notes" key={message.id} role="region" tabIndex={0} aria-label={inboxTitle}>
              <Note message={message} names={names} recipients={recipients} focusTask={props.focusTask}
                reply={reply} replaced={false} />
            </div>}
          </PeerNoteReader>}
        </div> :
        <TeamNotes key={reading?.runId ?? "team"} listRef={historyPanel} missionId={mission.id} notes={reading ? thread : notes}
          peers={reading ? thread : peers} inbox={inboxTitle} restore={reading?.page}
          names={names} recipients={recipients} expanded={expanded} focusTask={props.focusTask}
          reply={reply} replacements={replacements} />}
    </div>}
    {expanded && (editable || hasDrafts) && <div ref={editor} className="team-editor" onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 || event.target instanceof HTMLSelectElement) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (comparing && props.closeComparison) {
        if (!modelAssignmentPending(target)) props.closeComparison();
        return;
      }
      if (backOnEscape) returnToWaiter();
      else collapseChat();
    }}>
      {waitingTask && (canReturnToChat || props.focusTask) && <div className="team-edit-context">
        <button type="button" data-chat-back-waiting={waitingTask.id} data-chat-locate="parent:waiter"
          aria-keyshortcuts={!comparing && backOnEscape ? "Escape" : undefined} onClick={returnToWaiter}>
          {backOnEscape ? "← " + t("missions.team.returnTask", { number: waitingTask.ordinal + 1 })
            : "#" + (waitingTask.ordinal + 1)} · <bdi>{waitingTask.title}</bdi>
          {waitingAction && <> · {waitingAction}{!backOnEscape && " →"}</>}
        </button>
        <EditPeers key={JSON.stringify([waitingTask.id, target])} target={target} item={waitingWork}
          showGate={mission.state === "running" && !delivery?.waiting} drafts={replyDrafts}
          shownRequest={delivery?.related?.id ?? (!pendingRun && canMessageSelected ? changedRequests[0]?.id : undefined)}
          decisions={props.decisions} openDecision={editable ? props.openDecision : undefined} focusTask={props.focusTask}
          openChat={(id, _, runId) => address(id, runId, undefined, editLink)} />
      </div>}
      {returnNote && canReturn && <button type="button" className="team-note-return" onClick={() => {
        if (!availablePosition(useMissionStore.getState(), mission.id, returnNote)) return;
        resume(returnNote, returnNote.runId === reading?.runId && reading?.revealed);
        address(returnNote.taskId, returnNote.runId, returnNote);
      }}>← {t("missions.talk.backToNote")} · <bdi>{names.get(returnNote.taskId) ?? t("missions.result.unknownTask")}</bdi></button>}
      <label>{t("missions.talk.to")} <select value={target} onChange={e => setChat(true, e.target.value)}>
        {editable || drafts.has(null)
          ? <option value="">{roleLabel(t, "lead")}{draftLabel(null, editable)}</option>
          : <option value="" disabled>{t("missions.talk.chooseDraft")}</option>}
        {target && !options.some(task => task.id === target) &&
          <option value={target} disabled>{selected ? label(selected) : target}</option>}
        {recipients.map(task => <option key={task.id} value={task.id}>{label(task)}{draftLabel(task.id, true)}</option>)}
        {closedDrafts.map(task => <option key={task.id} value={task.id}>{label(task)}{draftLabel(task.id, false)}</option>)}
      </select></label>
      <button type="button" className="team-collapse-chat" aria-keyshortcuts={comparing || backOnEscape ? undefined : "Escape"} onClick={collapseChat}>
        {t("missions.talk.collapseChat")}
      </button>
      {selected && props.showCrewTask && !replyChanged && <button type="button" className="link team-show-agent"
        aria-label={t("missions.crew.showTask") + " · " + label(selected)}
        onClick={() => props.showCrewTask?.(selected.id)}>{t("missions.crew.showTask")} ↗</button>}
      {!replyChanged && !pendingRun && lastInstruction && <InstructionReceipt {...receipt} key={JSON.stringify([target, replacementRun])}
        className="team-last-instruction" last={lastInstruction} queued={queuedCount ?? 0} runId={replacementRun}
        recipient={selected ? label(selected) : roleLabel(t, "lead")} />}
      {canMessageSelected && !disconnected && unconfirmed && refreshModels && (assignments || catalog.failed) &&
        <div className="mission-catalog-error" role="status">
          {t(catalog.failed ? "missions.office.catalogError" : "missions.team.missingBinding")}
          <button type="button" onClick={() => { focusComposer(); refreshModels(); }}>
            {t("missions.detail.refreshBindings")}
          </button>
        </div>}
      {replyChanged && !pendingRun && canMessageSelected && <div className="team-delivery team-recipient-change" role="status">
        <small>{t("missions.talk.replyChanged")}
          {(canReaddress || canQueue) && !disabledNext && !unconfirmed &&
            <InstructionRecipient mission={mission} task={selected} previous={replyRunId ? { id: replyRunId } : undefined}
              assigned={selectedModel} showDefaultEffort={!!canQueue} />}
        </small>
        {props.openDecision && changedRequests.length > 0 &&
          <ChatRequests requests={changedRequests} showOutput={showLogs} open={props.openDecision} />}
        {canReaddress && replacementRun &&
          <button type="button" data-confirm-recipient disabled={disconnected} onClick={() => chooseRecipient(replacementRun)}>
            {t("missions.talk.readdress")}</button>}
        {disabledNext ? <DisabledConnection task={selected} binding={disabledNext} busy={disconnected} />
          : canQueue && <>
            <small>{t("missions.messageRecovery.nextRun")}</small>
            <button type="button" data-confirm-recipient disabled={disconnected || unconfirmed} onClick={() => chooseRecipient()}>
              {t("missions.messageRecovery.selectNext")}</button>
          </>}
      </div>}
      {editable && !disconnected && !replyChanged && !pendingRun && (selected && delivery ? <DeliveryHint key={"delivery-" + selected.id} {...props} selected={selected} delivery={delivery}
        assigned={selectedModel}
        openChat={(id, waitingId, runId) => {
          address(id, runId, undefined, waitingId && runId ? { waitingId, fromChat: true, board: editLink?.board } : undefined);
        }} full={liveCount >= mission.policy.max_parallel_runs} /> : !target && <small>{t("missions.talk.delivery")}</small>)}
      {(!target || selected) && (editable || drafts.has(target || null)) && <MessageComposer key={target || "lead"} mission={mission} task={selected}
        sendBlocked={comparing || replyChanged} pinnedRunId={replyRunId} assigned={selectedModel}
        deliveryHint={comparing ? t("missions.talk.comparing") : undefined}
        eligible={replyRunId ? () => currentAuthor(useMissionStore.getState(), mission.id, target, replyRunId)
          : selected && replacementRun ? () => matchesRecipientRun(selected, useMissionStore.getState().runs[replacementRun]) : undefined}
        recipient={selected ? label(selected) : t("missions.lead.composerLabel")} disconnected={disconnected}
        placeholder={t(selected ? "missions.detail.instructPlaceholder" : "missions.lead.composerPlaceholder")} />}
    </div>}
  </section>;
}
