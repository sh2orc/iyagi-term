import { useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import type { Message } from "../../generated/Message";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { useI18n } from "../../i18n";
import { blockedReasonLabel, deliveryLabelKey, instructionDeliveryKey, roleLabel, runtimeNames, taskStatusDisplay } from "./labels";
import type { CrewTask } from "./MissionCrew";
import { laneFor } from "./orchestrationLanes";
import { parentPreviewCount, TaskPrerequisites, unfinishedParents } from "./TaskPrerequisites";
import { ChatRequests, MoreRequests, RequestPreview } from "./ChatRequests";
import { rememberBoardChat } from "./entryPoints";
import { useHostWait } from "./hostWait";
import { MessageComposer } from "./MessageComposer";
import { liveRecipient, messageTargetAcceptsInput, previousInstructionRun, useMessageDraftRecipients } from "./messageSubmission";
import { TeamOutput } from "./MissionFleet";
import { officeAssignment, type OfficeBinding } from "./officeAssignment";
import { usePendingBindings } from "./usePendingBinding";
import { isCurrentRequest, isReturnedQuestion, matchesTaskInput, requestOrder, selectLiveRunCount, selectMissionMessages, selectPriorAuthFailure, taskInputs } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { useTeamNote } from "./teamNote";
import { TeamDeliveryReview, useTeamDelivery } from "./TeamDelivery";
import { useMissionUiStore } from "./uiStore";
import { fleetShell } from "./fleetShell";
import { instructionReceipt, notePosition, selectFleetInboxes, type NoteCursor, type NoteOrigin } from "./fleetInbox";
import { PeerNoteReader } from "./PeerNoteReader";
import { formatClock, useArtifactText } from "./viewUtils";

type Reply = (taskId: string, runId: string, message: Message) => void;
export type AddressTeamTask = (taskId: string, runId?: string) => boolean;

function currentAuthor(store: MissionStoreState, missionId: string, taskId: string, runId: string) {
  const mission = store.missions[missionId], task = store.tasks[taskId], run = store.runs[runId];
  return !!mission && !!task && !!run && liveRecipient(mission, task, run);
}

function Note({ message, recipients, reply, focusTask, names, replaced }: {
  replaced: boolean;
  message: Message; recipients: readonly Task[]; reply: Reply;
  names: ReadonlyMap<string, string>; focusTask: Props["focusTask"];
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const body = useArtifactText(message.body_ref, retry);
  const note = useTeamNote(message, body.text);
  const sender = note.sender;
  const runId = note.senderRunId;
  const previous = useMissionStore(s => previousInstructionRun(message,
    message.target_task_id ? s.tasks[message.target_task_id] : undefined));
  const canReply = useMissionStore(s => !!sender && !!runId && sender.id !== message.target_task_id &&
    currentAuthor(s, message.mission_id, sender.id, runId));
  const from = sender ? names.get(sender.id) ?? note.from : note.from;
  function name(fallback: string, taskId: string | null, side: "from" | "to") {
    if (!taskId) return fallback;
    const label = names.get(taskId);
    if (!label || !focusTask) return label ?? fallback;
    const anchor = message.id + "-" + side;
    return <button type="button" className="link" data-chat-locate={anchor}
      aria-label={t("missions.talk.locate", { name: label })} onClick={() => focusTask(taskId, anchor)}>{label}</button>;
  }
  return <article className="team-note" data-delivery={message.delivery} data-replaced={replaced || undefined}>
    <header><b>{name(from, sender?.id ?? null, "from")} → {name(note.to, message.target_task_id, "to")}</b>
      <span>{formatClock(message.created_at)} · {t(deliveryLabelKey(message.delivery))}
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
    {body.error ? <button type="button" onClick={() => setRetry(n => n + 1)}>{t("missions.result.refresh")}</button>
      : <p dir="auto">{note.text ?? t("missions.list.loading")}</p>}
  </article>;
}

type Props = {
  mission: Mission; tasks: readonly Task[]; disconnected: boolean;
  workById?: ReadonlyMap<string, CrewTask>;
  addressRef?: Ref<AddressTeamTask>;
  incomingNote?: NoteOrigin;
  decisions?: readonly Decision[]; openDecision?: (id: string) => void; focusTask?: (id: string, anchor?: string) => void;
};

const PAGE_SIZE = 12;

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
  if (!expanded && notes.at(-1)?.role !== "agent") return null;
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
      {history.slice(start, end).reverse().map(message => <Note key={message.id} message={message}
        names={names} recipients={recipients} reply={reply} focusTask={focusTask} replaced={replacements.has(message.id)} />)}
    </div>
  </>;
}

function RequestStamp({ request, author, next }: {
  request: Decision; author?: OfficeBinding | null; next?: OfficeBinding | null;
}) {
  const { t } = useI18n();
  return <small className="team-request-stamp">
    {author && t("missions.fleet.requestedBy", { cli: runtimeNames[author.runtime] }) + " · "}
    <time dateTime={request.created_at}>{formatClock(request.created_at)}</time>
    {next !== undefined && <> → {t("missions.talk.afterReply", {
      model: next ? runtimeNames[next.runtime] + " · " + next.model_id : t("missions.office.modelUnknown"),
    })}</>}
  </small>;
}

function DeliveryHint({ mission, tasks, workById, selected, decisions, focusTask, openDecision, openChat, full, disconnected }: Props & {
  selected: Task; full: boolean; openChat: (id: string) => void;
}) {
  const { t } = useI18n();
  const active = useMissionStore(s => selected.active_run_id ? s.runs[selected.active_run_id] : null);
  const { run, binding, model, labelKey } = officeAssignment(selected, active ?? null);
  const showOutput = useMissionUiStore(s => s.showFleetOutput);
  const requests = taskInputs(selected, decisions ?? []);
  const question = requests[0];
  const related = question ?? decisions?.find(d => d.state === "open" && d.mission_id === mission.id &&
    d.kind !== "approval" && d.kind !== "product" && (d.affected_task_ids.includes(selected.id)
    || (!!selected.active_run_id && d.requesting_run_id === selected.active_run_id)));
  const blocked = decisions?.find(d => d.mission_id === mission.id && d.state === "open" && d.blocking &&
    isCurrentRequest(d, id => workById ? workById.get(id)?.task : tasks.find(task => task.id === id)));
  const waiting = !selected.active_run_id && ["ready", "planned", "blocked"].includes(selected.state);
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
  const ready = waiting && mission.state === "running" && !parents.length && !blocked && !selected.dispatch_after_unix_ms &&
    !selected.blocked_code && !full;
  const { queue, reason } = useHostWait(ready, mission.id, selected.id);
  if (!messageTargetAcceptsInput(mission, selected)) return null;
  // Keep the gate shortcut when its task is folded away, but don't repeat a visible request.
  const shownOnParent = blocked && focusTask && parents.slice(0, parentPreviewCount).some(({ parent }) =>
    parent?.decision?.id === blocked.id && matchesTaskInput(parent.task, blocked));
  const decision = related ?? (waiting && !shownOnParent ? blocked : undefined);
  const status = t(instructionDeliveryKey(mission, run, question?.kind, waiting));
  return <div className="team-delivery">
    <small>{binding && runtimeNames[binding.runtime] + " · "}{model && t(labelKey) + " " + model + " · "}
      {status}</small>
    {question && openDecision ? <ChatRequests requests={requests} showOutput={showOutput} open={openDecision} />
      : decision && openDecision && <button key={decision.id} type="button" disabled={disconnected} onClick={() => openDecision(decision.id)}>
      {t(decision.kind === "approval" ? "missions.talk.reviewApproval" : related ? "missions.talk.answer" : "missions.talk.gate")} ↗</button>}
    {!!parents.length && focusTask && <TaskPrerequisites key={selected.id} task={selected} parents={parents} source="chat"
      mission={mission} decisions={decisions} disconnected={disconnected} locate={focusTask}
      openDecision={openDecision} openChat={openChat} />}
    {waiting && !parents.length && !decision && mission.state === "running" &&
      <small>{selected.blocked_code ? blockedReasonLabel(t, selected.blocked_code)
        : selected.dispatch_after_unix_ms ? t("missions.talk.delayed")
        : full ? t("missions.talk.full")
        : queue ? t("missions.detail.queuePosition", queue) : ready && (reason ?? t("missions.team.readyReason"))}</small>}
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
  const replyRunId = chat?.replyRunId;
  const replyChanged = useMissionStore(s => !!replyRunId && !currentAuthor(s, mission.id, target, replyRunId));
  const liveCount = useMissionStore(s => selectLiveRunCount(s, mission.id));
  const messages = useMissionStore(s => selectMissionMessages(s, mission.id));
  const showLogs = useMissionUiStore(s => s.showFleetOutput);
  const notes = useMemo(() => messages.filter(m => m.role !== "system"), [messages]);
  const { issues, latest, queued, replacements } = useTeamDelivery(mission, notes);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const reviewToggle = useRef<HTMLButtonElement>(null);
  const reviewOrigin = useRef<HTMLButtonElement | null>(null);
  const [missedChat, setMissedChat] = useState(false);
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
      teamChat: { expanded: true, target, replyRunId, returnNote, lastPeer: newestPeer },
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
  const setChat = (expanded: boolean, target: string, replyRunId?: string, origin?: NoteOrigin) => {
    setMissedChat(false);
    if (!expanded) {
      setBookmark(undefined);
      setReading(undefined);
    }
    const store = useMissionStore.getState();
    const runId = replyRunId ?? store.tasks[target]?.active_run_id;
    const back = origin && origin.runId !== runId ? origin : undefined;
    const position = expanded && runId && currentAuthor(store, mission.id, target, runId)
      ? { taskId: target, runId, ...(back ? { returnNote: back } : origin && { noteCursor: origin.cursor }) } : undefined;
    rememberBoardChat(mission.id, position);
    useMissionUiStore.getState().patchUi(mission.id, {
      officeReturn: target ? { taskId: target, chat: position } : undefined,
      teamChat: {
        expanded, target, replyRunId: replyRunId ?? position?.runId, returnNote: back, lastPeer: newestPeer,
        pendingPeers: expanded ? undefined : pendingPeers(),
      },
    });
  };
  const names = useMemo(() => {
    const labels = new Map<string, string>();
    const seen = new Set<string>(), repeated = new Set<string>();
    for (const task of tasks) {
      const name = [roleLabel(t, task.role), task.title].join(" · ");
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
      labels.set(task.id, name);
    }
    for (const task of tasks) {
      const name = labels.get(task.id)!;
      if (repeated.has(name)) labels.set(task.id, name + " · #" + (task.ordinal + 1));
    }
    return labels;
  }, [tasks, t]);
  const editable = messageTargetAcceptsInput(mission, null) && mission.state !== "draft";
  const drafts = useMessageDraftRecipients(mission.id, tasks);
  const hasDrafts = mission.state !== "draft" && drafts.size > 0;
  const recipients = useMemo(() => tasks.filter(task => messageTargetAcceptsInput(mission, task)), [mission, tasks]);
  // 종료된 대상은 초안을 읽을 때만 목록에 남긴다. 답장과 발화자 목록은 수신 가능한 대상만 사용한다.
  const closedDrafts = hasDrafts ? tasks.filter(task => drafts.has(task.id) && !messageTargetAcceptsInput(mission, task)) : [];
  const selected = target ? tasks.find(task => task.id === target) : undefined;
  const replacementRun = selected?.active_run_id;
  const activeInbox = replacementRun ? inboxes?.get(target) : undefined;
  const lastInstruction = replacementRun ? activeInbox?.last : latest.get(target || null);
  const queuedCount = replacementRun ? activeInbox?.queued : queued.get(target || null);
  const canReaddress = useMissionStore(s => replyChanged && !!replacementRun &&
    currentAuthor(s, mission.id, target, replacementRun));
  // A completed question clears active_run_id, but its author still needs an answer.
  const speakers = useMemo(() => recipients
    .filter(task => task.state === "awaiting_input" || (task.active_run_id && task.state === "running"))
    .map(task => ({ task, requests: taskInputs(task, props.decisions ?? []) }))
    .sort((a, b) => {
      const first = a.requests[0], second = b.requests[0];
      if (first && second) return requestOrder(first, second);
      return Number(!!second) - Number(!!first);
    }), [recipients, props.decisions]);
  // A returned question may outlive a model change. Read its author from the run,
  // and look up all changed assignments in a single catalog request.
  const authorRuns = useMissionStore(useShallow(s => speakers.map(({ task, requests }) => {
    const id = requests[0]?.requesting_run_id;
    const run = id ? s.runs[id] : null;
    return run?.mission_id === task.mission_id && run.task_id === task.id && run.attempt === task.attempt_count
      ? run : null;
  })));
  const changedBindings = speakers.map(({ task, requests }, index) => {
    const run = authorRuns[index];
    return run && requests[0] && isReturnedQuestion(requests[0], task, run) && task.binding_id !== run.binding_snapshot?.id
      ? task.binding_id : null;
  });
  const assignments = usePendingBindings(disconnected ? [] : changedBindings.filter((id): id is string => !!id));
  const priorAuth = useMissionStore(useShallow(s => showLogs ? speakers.map(({ task, requests }, index) => {
    const run = authorRuns[index];
    if (!run || !requests[0] || !isReturnedQuestion(requests[0], task, run)) return undefined;
    const next = changedBindings[index];
    const runtime = next ? assignments?.get(next)?.runtime : run.binding_snapshot?.runtime;
    const old = selectPriorAuthFailure(s, task, run)?.binding_snapshot?.runtime;
    return old && runtime && old !== runtime ? runtimeNames[old] : undefined;
  }) : []));
  const focusEditor = useRef(false);
  const address = (id: string, runId?: string, origin?: NoteOrigin) => {
    setMissedChat(false);
    if (expanded && id === target && (runId === replyRunId || (!runId && !replyChanged))) {
      if (origin) setChat(true, id, runId, origin);
      editor.current?.querySelector("textarea")?.focus();
      return;
    }
    focusEditor.current = true;
    setChat(true, id, runId, origin);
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
  useImperativeHandle(props.addressRef, () => (id: string, runId?: string) => {
    const origin = runId ? props.incomingNote : undefined;
    if (origin) resume(origin);
    else if (runId) {
      setBookmark(undefined);
      setReading(undefined);
    }
    // A fleet or office visit can outlive its run. Never redirect its draft to a retry.
    if (runId && !currentAuthor(useMissionStore.getState(), mission.id, id, runId)) {
      if (chat?.expanded && target === id && !replyRunId) {
        useMissionUiStore.getState().patchUi(mission.id, { teamChat: { ...chat, expanded: false, replyRunId: runId } });
      }
      setMissedChat(true);
      return false;
    }
    if (!editable || !recipients.some(task => task.id === id)) return false;
    address(id, runId ?? (id === target ? replyRunId : undefined), origin);
    return true;
  });
  useLayoutEffect(() => {
    if (focusEditor.current) editor.current?.querySelector("textarea")?.focus();
    focusEditor.current = false;
  }, [expanded, target, replyRunId]);
  if (!editable && !notes.length && !hasDrafts && !missedChat) return null;
  const options = [...recipients, ...closedDrafts];
  const inboxTitle = reading && t("missions.talk.inbox", { name: names.get(reading.taskId) ?? reading.label });
  const label = (task: Task) => names.get(task.id) ?? task.title;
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
    onFocus={event => { focusedNote.current = event.currentTarget; }}
    onBlur={event => { if (event.relatedTarget) focusedNote.current = null; }}
    title={t("missions.talk.openArrival", { name: label(nextTask) })}
    aria-description={t("missions.talk.openArrival", { name: label(nextTask) })} onClick={openArrival}>
    <span role="status">{arrivalCount}</span> → <bdi>{label(nextTask)}</bdi>
  </button>;
  const draftLabel = (id: string | null, canSend: boolean) => drafts.has(id)
    ? " · " + t(canSend ? "missions.talk.draft" : "missions.talk.readOnlyDraft") : "";
  return <section className="team-talk" aria-label={t("missions.talk.team")}>
    {missedChat && <p role="status">{t("missions.fleet.previousChatEnded")}</p>}
    <header>
      <button type="button" ref={teamToggle} aria-expanded={expanded} onClick={() => setChat(!expanded, target, replyRunId, returnNote)}>
        {t("missions.talk.team")} · {notes.length}
        {!expanded && !shortcut && arrivals.size > 0 && <strong className="team-note-count"> · {arrivalCount}</strong>}
        {hasDrafts && " · " + t("missions.talk.draftCount", { count: drafts.size })} {expanded ? "▴" : "▾"}
      </button>
      {!expanded && shortcut}
      {editable && <span>{disconnected ? t("missions.disconnected") :
        t("missions.talk.live", { count: liveCount, max: mission.policy.max_parallel_runs })}</span>}
      {(issues.length > 0 || reviewId) && <button type="button" className="team-review-toggle" ref={reviewToggle}
        aria-expanded={!!reviewId} onClick={() => {
          if (!reviewId) return setReviewId(issues[0]?.id ?? null);
          setReviewId(null);
          const origin = reviewOrigin.current;
          reviewOrigin.current = null;
          if (origin?.isConnected && !origin.disabled) origin.focus();
          else if (origin || !issues.length) teamToggle.current?.focus();
        }}>
        {reviewId ? t("missions.talk.closeReview") : t("missions.talk.reviewDelivery", { count: issues.length })}
      </button>}
      {editable && <button type="button" onClick={() => address("")}>
        {t("missions.talk.toLead")}</button>}
    </header>
    {reviewId && <TeamDeliveryReview mission={mission} names={names} id={reviewId}
      issues={issues} replacements={replacements} select={setReviewId} focusTask={props.focusTask} sendBlocked={disconnected} />}
    {!!speakers.length && <div className="team-speakers">
      <DeskSymbols prefix={prefix} />
      {speakers.map(({ task, requests }, index) => {
        const question = requests[0];
        const next = changedBindings[index];
        const approval = question?.kind === "approval";
        const open = props.openDecision;
        const answer = question && open ? () => open(question.id) : undefined;
        const runId = task.active_run_id;
        const delivery = runId ? inboxes?.get(task.id) : undefined;
        const receiptId = delivery?.last ? prefix + "receipt-" + task.id : undefined;
        const speaker = <button key={task.id} type="button" className="team-speaker" disabled={!!answer && disconnected}
          aria-describedby={receiptId}
          aria-pressed={answer ? undefined : expanded && target === task.id} style={fleetShell(task.binding_id ?? task.id)}
          onClick={answer ?? (() => address(task.id))}>
          <DeskFigure compact role={task.role ?? undefined} prefix={prefix} />
          <span><b>{label(task)}{question?.blocking && " · " + t("missions.decision.blocking")}
            {(answer || task.state === "awaiting_input") && " · " +
              t(!answer ? "missions.taskStatus.awaitingInput" : approval ? "missions.talk.reviewApproval" : "missions.talk.answer")}
          </b>{question && <RequestStamp request={question} author={authorRuns[index]?.binding_snapshot}
            next={next ? assignments?.get(next) ?? null : undefined} />}</span>
          {showLogs && (question ? <span className="team-bubble team-question">
            <RequestPreview kind={question.kind} question={question.question_ref} priorAuth={priorAuth[index]}
              fallback={t(approval ? "missions.talk.waitApproval" : "missions.taskStatus.awaitingInput")} />
          </span>
            : task.active_run_id && <TeamOutput missionId={mission.id} runId={task.active_run_id} />)}
        </button>;
        const issue = delivery?.issues[0];
        const inbox = delivery?.peers;
        const count = inbox?.length ?? 0;
        const fresh = inbox && arrivals.size ? inbox.filter(note => arrivals.has(note.id)).length : 0;
        const inboxLabel = count ? t("missions.talk.received", { count }) +
          (fresh ? " · " + t("missions.talk.newPeers", { count: fresh }) : "") : "";
        const selectedInbox = reading?.taskId === task.id && reading.runId === runId;
        return <div key={task.id} className={answer ? "team-speaker-request" : "team-speaker-slot"}
          onFocusCapture={event => { focusedSpeaker.current = { element: event.target, card: event.currentTarget }; }}
          onBlurCapture={event => { if (event.relatedTarget) focusedSpeaker.current = null; }}>
          {speaker}
          {delivery?.last && <small id={receiptId} className="team-speaker-receipt" data-delivery={delivery.last.delivery}>
            {instructionReceipt(t, delivery.last, delivery.queued)}
          </small>}
          {delivery && issue && <button type="button" key={issue.id} className="team-speaker-review"
            disabled={disconnected} aria-label={t("missions.talk.reviewDelivery", { count: delivery.issues.length }) + " · " + label(task)}
            onClick={event => {
              reviewOrigin.current = event.currentTarget;
              setReviewId(issue.id);
              reviewToggle.current?.focus();
            }}>
            {t("missions.talk.reviewDelivery", { count: delivery.issues.length })}
          </button>}
          {requests.length > 1 && open && <MoreRequests key={"requests-" + (runId ?? "returned")} requests={requests}
            name={label(task)} disabled={disconnected} showOutput={showLogs && !disconnected} open={open} />}
          {answer && <button type="button" className="link" aria-label={t("missions.detail.instruct") + " · " + label(task)}
            aria-pressed={expanded && target === task.id} onClick={() => address(task.id)}>
            {t("missions.detail.instruct")}
          </button>}
          {runId && count > 0 && <button type="button" className="team-inbox" key={runId}
            aria-label={inboxLabel + " · " + label(task)} data-fresh={!!fresh || undefined}
            aria-pressed={selectedInbox} onClick={() => browse(selectedInbox ? undefined : {
              taskId: task.id, runId, label: label(task),
            })}>
            {inboxLabel}
          </button>}
        </div>;
      })}
    </div>}
    {(expanded || showLogs) && (!!notes.length || reading) && <div onFocusCapture={event => { focusedNote.current = event.target; }}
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
    {expanded && (editable || hasDrafts) && <div ref={editor}>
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
      {!replyChanged && lastInstruction && <small className="team-last-instruction" role="status" data-delivery={lastInstruction.delivery}>
        {instructionReceipt(t, lastInstruction, queuedCount ?? 0)}
      </small>}
      {replyChanged && <div className="team-delivery" role="status">
        <small>{t("missions.talk.replyChanged")}</small>
        {canReaddress && replacementRun &&
          <button type="button" onClick={() => address(target, replacementRun)}>{t("missions.talk.readdress")}</button>}
      </div>}
      {editable && !disconnected && !replyChanged && (selected ? <DeliveryHint key={"delivery-" + selected.id} {...props} selected={selected}
        openChat={id => address(id)} full={liveCount >= mission.policy.max_parallel_runs} /> : !target && <small>{t("missions.talk.delivery")}</small>)}
      {(!target || selected) && (editable || drafts.has(target || null)) && <MessageComposer key={target || "lead"} mission={mission} task={selected}
        sendBlocked={replyChanged}
        eligible={replyRunId ? () => currentAuthor(useMissionStore.getState(), mission.id, target, replyRunId) : undefined}
        recipient={selected ? label(selected) : t("missions.lead.composerLabel")} disconnected={disconnected}
        placeholder={t(selected ? "missions.detail.instructPlaceholder" : "missions.lead.composerPlaceholder")} />}
    </div>}
  </section>;
}
