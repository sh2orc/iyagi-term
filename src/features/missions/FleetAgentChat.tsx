import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { ChatRequests } from "./ChatRequests";
import { deliveryReviewLabel, selectFleetInboxes, type ChatAddress, type FleetChatPosition, type NoteCursor, type NoteStamp } from "./fleetInbox";
import { PeerNoteReader } from "./PeerNoteReader";
import { deliveryLabelKey, instructionDeliveryKey, missionTitleIds, roleLabel, runModelText, cliName } from "./labels";
import { MessageComposer } from "./MessageComposer";
import { liveRecipient, messageTargetAcceptsInput, readdressDraft, useHasTaskDraft } from "./messageSubmission";
import { missionReadGuard, useMissionConnectionStore } from "./missionConnection";
import { LIVE_RUN_STATES, selectOpenDecisions, taskInputs } from "./selectors";
import { useMissionStore, type MissionStoreState } from "./store";
import { useTeamNote } from "./teamNote";
import { InstructionReceipt, TeamDeliveryReview } from "./TeamDelivery";
import { formatClock, useArtifactText } from "./viewUtils";
import "./fleetAgentChat.css";

export type FleetRecipient = Omit<FleetChatPosition, "taskId"> & {
  task: Task; label?: string; cli?: string | null; restored?: boolean; reviewId?: string;
};

export function FleetChatButton({ task, name, selected, toggle }: {
  task: Task; name: string; selected: boolean; toggle: () => void;
}) {
  const { t } = useI18n();
  const draft = useHasTaskDraft(task.mission_id, task.id);
  const suffix = draft && !selected ? " · " + t("missions.talk.draft") : "";
  return <button type="button" aria-pressed={selected}
    aria-label={t("missions.talk.directTo", { name }) + suffix} onClick={toggle}>
    {t("missions.talk.direct")}{suffix}
  </button>;
}

// 로그 선택과 별개로 대화를 열 때의 실행에 고정한다. 전송 중에도 같은 조건을 다시 읽는다.
function recipientState(store: MissionStoreState, target: FleetRecipient) {
  const id = target.task.mission_id;
  const mission = store.missions[id];
  const sync = store.sync[id];
  if (sync?.loading) return "loading";
  if (sync?.error || sync?.dirty || !sync?.hasSnapshot || !mission || mission.revision !== sync.revision) return "retry";
  const task = store.tasks[target.task.id];
  const run = store.runs[target.runId];
  if (!task || !run || task.id !== target.task.id || run.id !== target.runId ||
      run.task_id !== task.id || run.mission_id !== id || task.mission_id !== id) return "changed";
  if (!task.active_run_id && task.state === "awaiting_input" && run.state === "succeeded" &&
      task.attempt_count === run.attempt && messageTargetAcceptsInput(mission, task)) return "returned";
  return liveRecipient(mission, task, run) ? "ready" : "changed";
}

// 질문을 남기고 종료된 실행은 해당 질문으로만 연결한다. 새 실행의 요청은 이어받지 않는다.
function recipientRequests(store: MissionStoreState, target: FleetRecipient) {
  const status = recipientState(store, target);
  if (status !== "ready" && status !== "returned") return [];
  return taskInputs(store.tasks[target.task.id], selectOpenDecisions(store, target.task.mission_id), target.runId);
}

export type VisibleNoteSender = { taskId: string; reply: () => void };

type NoteProps = {
  target: FleetRecipient;
  onReply: (target: FleetRecipient) => void;
  onNoteSender?: (sender: VisibleNoteSender | null) => void;
};

function labeledRecipient(store: MissionStoreState, target: FleetRecipient, fallback: string) {
  const runs = Object.values(store.runs).filter(run =>
    run.mission_id === target.task.mission_id && LIVE_RUN_STATES.includes(run.state));
  const labels = missionTitleIds(runs.map(run => ({
    id: run.id, title: store.tasks[run.task_id]?.title ?? "",
  })), fallback);
  const binding = store.runs[target.runId]?.binding_snapshot;
  return { ...target, label: labels.get(target.runId), cli: binding && cliName(binding) };
}

// Opening a restored chat leaves any hidden draft addressed to its original run.
export function ResumeAgentChat({ task, model, open, editing, selectDraft }: {
  task?: Task; model?: string; open: () => void; editing?: boolean; selectDraft?: boolean;
}) {
  const { t } = useI18n();
  const description = useId();
  return <div className="fleet-chat-change">
    <small id={description} role="status">
      {t(editing ? "missions.fleet.recipientChanged" : "missions.fleet.previousChatEnded")}
      {task && <><br /><bdi>{["#" + (task.ordinal + 1), roleLabel(t, task.role), task.title,
        t("missions.team.attempt", { n: task.attempt_count }), model].filter(Boolean).join(" · ")}</bdi></>}
    </small>
    {task && <button key={task.active_run_id} type="button" aria-describedby={description} onClick={open}>
      {t(selectDraft ? "missions.talk.readdress" : "missions.fleet.openCurrentChat")} →
    </button>}
  </div>;
}

export function ChangedFleetChat({ mission, previous, onReply, editing }: {
  mission: Mission; previous: FleetChatPosition; onReply: NoteProps["onReply"]; editing?: boolean;
}) {
  const { t } = useI18n();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const offline = useMissionConnectionStore(s => s.status === "disconnected") || !client;
  const currentConnection = missionReadGuard(client);
  const draft = useHasTaskDraft(mission.id, previous.taskId);
  function replacement(store: MissionStoreState) {
    const task = store.tasks[previous.taskId];
    const runId = task?.active_run_id;
    if (!runId || runId === previous.runId || task.mission_id !== mission.id || task.id !== previous.taskId ||
        recipientState(store, { task, runId }) !== "ready") return;
    return store.runs[runId];
  }
  const run = useMissionStore(replacement);
  const task = useMissionStore(s => !offline && run ? s.tasks[previous.taskId] : undefined);
  const selectDraft = editing && draft;
  return <ResumeAgentChat task={task} model={run && runModelText(run)} editing={editing} selectDraft={selectDraft} open={() => {
    const store = useMissionStore.getState();
    if (!currentConnection() || !task || !run || replacement(store)?.id !== run.id) return;
    if (selectDraft && !readdressDraft(mission, task)) return;
    onReply(labeledRecipient(store, {
      task: store.tasks[task.id], runId: run.id,
      returnChat: previous.returnChat?.taskId !== task.id ? previous.returnChat : undefined,
      returnNote: previous.returnNote?.taskId !== task.id ? previous.returnNote : undefined,
    }, t("missions.result.unknownTask")));
  }} />;
}

// 메모를 받은 실행과 미리보기를 열기 전에 대화하던 실행은 다를 수 있다.
export function FleetChatReturn({ missionId, origin, returnChat, onReply }: {
  missionId: string; origin: ChatAddress & { cursor?: NoteCursor }; returnChat?: ChatAddress;
  onReply: NoteProps["onReply"];
}) {
  const { t } = useI18n();
  const draft = useHasTaskDraft(missionId, origin.taskId);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const currentConnection = missionReadGuard(getMissionClient());
  function source(store: MissionStoreState) {
    const task = store.tasks[origin.taskId];
    if (task?.mission_id !== missionId || recipientState(store, { task, runId: origin.runId }) !== "ready") return;
    const cursor = origin.cursor;
    if (cursor && !selectFleetInboxes(store, missionId).get(task.id)?.peers.some(m => m.id === cursor.id)) return;
    return task;
  }
  const task = useMissionStore(source);
  if (!task || disconnected) return null;
  const action = origin.cursor ? "missions.talk.backToNote" : draft ? "missions.talk.resumeDraft" : "missions.talk.backToChat";
  return <button type="button" className={origin.cursor ? "fleet-note-return" : "fleet-chat-return"} onClick={() => {
    const store = useMissionStore.getState();
    const current = source(store);
    if (!currentConnection() || !current) return;
    onReply(labeledRecipient(store, {
      task: current, runId: origin.runId, noteCursor: origin.cursor, returnChat,
    }, t("missions.result.unknownTask")));
  }}>← {t(action)} · <bdi>{task.title || roleLabel(t, task.role)}</bdi></button>;
}

function FleetPeerNote({ message, cursor, target, onReply, onNoteSender, onLoaded }: NoteProps & {
  message: Message; cursor: NoteCursor; onLoaded?: () => void;
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const body = useArtifactText(message.body_ref, retry);
  const note = useTeamNote(message, body.text);
  // 원문 조회 실패나 로딩 중 닫기는 새 메모 확인으로 처리하지 않는다. 만료된 원문은 더 읽을 것이 없으므로 확인한 것으로 본다.
  useLayoutEffect(() => {
    if (body.expired || (!body.error && body.text !== null)) onLoaded?.();
  }, [body.expired, body.error, body.text, onLoaded]);
  const sender = note.sender && note.senderRunId && note.sender.id !== message.target_task_id ? {
    task: note.sender, runId: note.senderRunId,
  } : null;
  const senderStatus = useMissionStore(s => sender && recipientState(s, sender));
  const canReply = useMissionStore(s => senderStatus === "ready" && recipientState(s, target) === "ready");
  const currentConnection = missionReadGuard(getMissionClient());
  const reply = () => {
    const store = useMissionStore.getState();
    if (!sender || !currentConnection() || recipientState(store, target) !== "ready" ||
        recipientState(store, sender) !== "ready" ||
        !selectFleetInboxes(store, message.mission_id).get(target.task.id)?.peers.some(
          m => m.id === message.id && m.body_ref.id === message.body_ref.id &&
            m.run_id === message.run_id && m.delivery === message.delivery)) return;
    onReply(labeledRecipient(store, {
      ...sender, returnNote: { taskId: target.task.id, runId: target.runId, cursor },
      returnChat: target.returnChat?.runId === sender.runId ? undefined : target.returnChat,
    }, t("missions.result.unknownTask")));
  };
  // Only expose the verified sender of the currently visible note.
  const visibleSender = canReply && sender && note.text && message.delivery === "delivered" &&
    message.run_id === target.runId ? sender.task.id : null;
  const replyAction = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    replyAction.current = visibleSender ? reply : null;
    return () => { replyAction.current = null; };
  });
  useLayoutEffect(() => {
    if (!onNoteSender || !visibleSender) return;
    onNoteSender({ taskId: visibleSender, reply: () => replyAction.current?.() });
    return () => onNoteSender(null);
  }, [onNoteSender, visibleSender]);
  if (body.expired) return <small role="status">{t("missions.error.code.contentExpired")}</small>;
  if (body.error) return <button type="button" className="fleet-note-retry" onClick={event => {
    if (document.activeElement === event.currentTarget) {
      event.currentTarget.closest<HTMLElement>(".fleet-note-preview, .fleet-agent-chat")?.focus({ preventScroll: true });
    }
    setRetry(n => n + 1);
  }}>
    {t("missions.lead.bodyError")} {t("missions.result.refresh")}</button>;
  if (body.text === null) return <small role="status">{t("missions.list.loading")}</small>;
  if (!sender || !note.text) return <small role="status">{t("missions.talk.invalidNote")}</small>;
  return <article className="fleet-peer-note" data-delivery={message.delivery}>
    <div><bdi>{note.from}</bdi> → <bdi>{note.to}</bdi></div>
    <p dir="auto">{note.text}</p>
    <small>{formatClock(message.created_at)} · {t(deliveryLabelKey(message.delivery))}
      {(senderStatus === "changed" || senderStatus === "returned") && " · " + t("missions.talk.senderEnded")}
    </small>
    {canReply && <button type="button" className="link" aria-label={t("missions.talk.replyTo", { name: note.from })}
      onClick={reply}>{t("missions.talk.reply")}</button>}
  </article>;
}

type InboxProps = NoteProps & {
  mission: Mission;
  lastSeen?: NoteStamp;
  refreshKey?: string;
  close: () => void;
  showOutput: boolean;
  onCursor: (cursor: NoteCursor) => void;
};

function useRecipientInbox(mission: Mission, target: FleetRecipient, globalOutput: boolean, refreshKey?: string) {
  const { id } = mission;
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const offline = useMissionConnectionStore(s => s.status === "disconnected") || !client;
  const status = useMissionStore(s => recipientState(s, target));
  const inbox = useMissionStore(s => s.tasks[target.task.id]?.active_run_id === target.runId
    ? selectFleetInboxes(s, id).get(target.task.id) : undefined);
  const peers = inbox?.peers;
  // 갱신 중에는 보던 본문을 유지하되 새 메모의 선택과 누락 판단은 동기화 후에 한다.
  const hasNotes = !!peers?.length || (!!target.noteCursor && status === "ready");
  const reading = status === "ready" || (status === "loading" && peers?.some(m => m.id === target.noteCursor?.id));
  // 한 대화에서 허용한 원문 보기는 다른 실행이나 전체 로그 설정으로 이어지지 않는다.
  const [showNotes, setShowNotes] = useState(false);
  const showOutput = globalOutput || showNotes;
  useEffect(() => {
    if (globalOutput || offline) setShowNotes(false);
  }, [globalOutput, offline]);
  useEffect(() => {
    if (refreshKey !== undefined && !offline) void useMissionStore.getState().syncMission(id);
  }, [id, client, offline, refreshKey]);
  useEffect(() => {
    // 목록이 상세보다 앞서면 알림을 기다리지 않고 새 버전당 한 번만 따라잡는다.
    if (refreshKey === undefined) return;
    const store = useMissionStore.getState();
    const sync = store.sync[id];
    if (!offline && sync?.hasSnapshot && !sync.loading && !sync.error && sync.revision !== mission.revision) {
      void store.syncMission(id);
    }
  }, [id, mission.revision, offline, refreshKey]);
  return { client, offline, status, inbox, peers, hasNotes, reading, showOutput, showNotes, setShowNotes };
}

export function FleetNotePreview({ mission, target, arrival, currentChat, lastSeen, refreshKey, close,
  showOutput: globalOutput, onReply, onCursor, onNoteSender }: InboxProps & {
  arrival?: NoteCursor; currentChat?: FleetChatPosition;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const { offline, status, peers, reading, showOutput, showNotes, setShowNotes } =
    useRecipientInbox(mission, target, globalOutput, refreshKey);
  const name = [roleLabel(t, target.task.role), target.task.title, target.label].filter(Boolean).join(" · ");
  const title = t("missions.talk.inbox", { name });
  // 같은 담당자의 다음 메모를 눌러도 원문 보기 설정은 유지한다. 열기 전에는 읽던 위치를 바꾸지 않는다.
  const [opened, setOpened] = useState<NoteCursor>();
  const requested = arrival !== opened ? arrival : undefined;
  const openCursor = (cursor: NoteCursor) => {
    if (requested) setOpened(requested);
    onCursor(cursor);
  };
  const reply = (sender: FleetRecipient) => {
    // 같은 발신자에게 다시 답장하면 기존 복귀 위치를 유지한다. 이전 대화를 연쇄 저장하지 않는다.
    const returnChat = currentChat && (currentChat.runId === sender.runId
      ? currentChat.returnChat : { taskId: currentChat.taskId, runId: currentChat.runId });
    onReply({ ...sender, returnChat });
  };
  const dismiss = () => {
    const inspector = panel.current?.closest<HTMLElement>(".fleet-inspector");
    const next = arrival && inspector?.querySelector<HTMLButtonElement>(".fleet-next-note");
    (next ?? inspector?.querySelector<HTMLButtonElement>(".fleet-notes-action[aria-expanded=true]") ?? inspector)?.focus();
    close();
  };
  useLayoutEffect(() => {
    const reveal = arrival && panel.current?.querySelector<HTMLInputElement>(".fleet-note-toggle input:not(:checked)");
    (reveal ?? panel.current)?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [arrival]);
  return <section ref={panel} className="fleet-note-preview" tabIndex={-1} aria-label={title} onKeyDown={event => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) dismiss();
  }}>
    <div className="fleet-agent-chat-tools">
      <strong><bdi>{title}</bdi></strong>
      <button type="button" className="link" onClick={dismiss}>{t("missions.common.close")}</button>
    </div>
    {offline ? <small role="status">{t("missions.composer.lockedOffline")}</small>
      : status === "retry" ? <button type="button" onClick={() => void useMissionStore.getState().syncMission(mission.id)}>
          {t("missions.fleet.snapshotError")} · {t("missions.sync.retry")}
        </button>
      : status === "loading" && (requested || !reading) ? <small role="status">{t("missions.fleet.loading")}</small>
      : !reading || !peers?.length ? <small role="status">{t("missions.fleet.previewEnded")}</small>
      : <>
        {!globalOutput && <label className="fleet-note-toggle">
          <input type="checkbox" checked={showNotes} onChange={event => setShowNotes(event.target.checked)} />
          {t("missions.talk.showReceived")}
        </label>}
        {showOutput && <PeerNoteReader peers={peers} lastSeen={lastSeen} cursor={requested ?? target.noteCursor} onCursor={openCursor}>
          {(message, cursor) => <FleetPeerNote key={message.id} message={message} cursor={cursor}
            onLoaded={requested ? () => openCursor(requested) : undefined}
            target={target} onReply={reply} onNoteSender={onNoteSender} />}
        </PeerNoteReader>}
      </>}
  </section>;
}

export function FleetAgentChat({ mission, target, refreshKey, close, onDecision, showRecipientLog, showOutput: globalOutput,
  onReply, onCursor, focusNotes, onNoteSender, lastSeen }: InboxProps & {
  onDecision?: (id: string) => void;
  showRecipientLog?: () => void;
  focusNotes?: number;
}) {
  const { t } = useI18n();
  const { id } = mission;
  const panel = useRef<HTMLElement>(null);
  const { client, offline, status, inbox, peers, hasNotes, reading, showOutput, showNotes, setShowNotes } =
    useRecipientInbox(mission, target, globalOutput, refreshKey);
  const run = useMissionStore(s => s.runs[target.runId]);
  const requests = useMissionStore(useShallow(s => recipientRequests(s, target)));
  const request = requests[0];
  const stillAssigned = useMissionStore(s => s.tasks[target.task.id]?.active_run_id === target.runId);
  const [reviewId, setReviewId] = useState<string | null>(target.reviewId ?? null);
  // 전송 문제를 직접 열면 선택한 지시만 읽는다. 로그나 팀 메모 공개 범위는 바꾸지 않는다.
  const reviewing = !!reviewId && status !== "changed" && status !== "returned";
  const hadOutput = useRef(showOutput);
  useLayoutEffect(() => {
    if ((hadOutput.current && !showOutput) || status === "changed" || status === "returned") setReviewId(null);
    hadOutput.current = showOutput;
  }, [showOutput, status]);
  const model = run?.id === target.runId && run.mission_id === id && run.task_id === target.task.id
    ? runModelText(run) : undefined;
  const name = [t("missions.talk.to"), roleLabel(t, target.task.role), model || target.cli,
    target.task.title || t("missions.result.unknownTask"), target.label]
    .filter(Boolean).join(" · ");
  const currentConnection = missionReadGuard(client);
  const eligible = () => currentConnection() && recipientState(useMissionStore.getState(), target) === "ready";
  const logButton = useRef<HTMLButtonElement | null>(null);
  const logButtonRef = useCallback((node: HTMLButtonElement | null) => {
    const previous = logButton.current;
    logButton.current = node;
    // 자동으로 복귀 버튼이 사라져도 다른 곳에서 작업 중인 초점은 옮기지 않는다.
    if (!node && previous && previous === document.activeElement && panel.current) {
      (panel.current.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)") ?? panel.current).focus({ preventScroll: true });
    }
  }, []);
  const focusComposer = useRef(false);
  const closeReview = () => {
    focusComposer.current = true;
    setReviewId(null);
  };
  useLayoutEffect(() => {
    if (reviewId || !focusComposer.current) return;
    focusComposer.current = false;
    panel.current?.querySelector("textarea")?.focus();
  }, [reviewId]);
  useLayoutEffect(() => {
    if (focusNotes) {
      setReviewId(null);
      const control = panel.current?.querySelector<HTMLElement>(".fleet-note-toggle input:not(:checked), .fleet-peer-nav .link")
        ?? panel.current?.querySelector<HTMLElement>(".fleet-peer-nav") ?? panel.current;
      control?.focus({ preventScroll: true });
      control?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    // 복귀 조회가 끝나기 전에 검색이나 다른 조작을 시작했다면 초점을 옮기지 않는다.
    if (target.restored && !panel.current?.closest(".fleet-inspector")?.isSameNode(document.activeElement)) return;
    if (target.returnNote && !target.reviewId) {
      focusComposer.current = !!panel.current?.querySelector(".team-delivery-review");
      setReviewId(null);
    }
    const field = target.reviewId ? panel.current : panel.current?.querySelector("textarea");
    field?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [target.restored, target.reviewId, target.returnNote, focusNotes]);
  const dismiss = () => {
    const inspector = panel.current?.closest<HTMLElement>(".fleet-inspector");
    (inspector?.querySelector<HTMLButtonElement>(".fleet-agent-run [aria-pressed=true]") ?? inspector)?.focus();
    close();
  };
  return <section ref={panel} className="fleet-agent-chat" tabIndex={-1} aria-label={name} onKeyDown={event => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (reviewing) closeReview();
    else dismiss();
  }}>
    {!offline && !reviewing && (target.returnNote || target.returnChat) && <div className="fleet-chat-returns">
      {target.returnChat && target.returnChat.runId !== target.runId &&
        <FleetChatReturn missionId={id} origin={target.returnChat} onReply={onReply} />}
      {target.returnNote && <FleetChatReturn missionId={id} origin={target.returnNote} onReply={onReply}
        returnChat={target.returnChat?.runId !== target.returnNote.runId ? target.returnChat : undefined} />}
    </div>}
    {!globalOutput && !offline && (showNotes || (!reviewing && hasNotes)) &&
      <label className="fleet-note-toggle">
        <input type="checkbox" checked={showNotes} onChange={event => setShowNotes(event.target.checked)} />
        {t("missions.office.showNotes")}
        {!showNotes && !!peers?.length && " · " + t("missions.talk.noteCount", { count: peers.length })}
      </label>}
    {showOutput && !reviewing && !offline && reading && hasNotes &&
      <PeerNoteReader peers={peers ?? []} lastSeen={lastSeen} cursor={target.noteCursor} onCursor={onCursor}>
        {(message, cursor) => <FleetPeerNote key={message.id} message={message} cursor={cursor}
          target={target} onReply={onReply} onNoteSender={onNoteSender} />}
      </PeerNoteReader>}
    <div className="fleet-agent-chat-tools">
      {reviewing && offline && <small role="status">{t("missions.composer.lockedOffline")}</small>}
      {!offline && (status === "ready" || (status === "returned" && request)) && <>
        <small>{t(status === "returned" ? "missions.fleet.returnedQuestion" : instructionDeliveryKey(mission, run, request?.kind))}</small>
        {request && onDecision && <ChatRequests requests={requests} showOutput={globalOutput} open={requestId => {
          if (currentConnection() && recipientRequests(useMissionStore.getState(), target).some(d => d.id === requestId)) {
            onDecision(requestId);
          }
        }} />}
      </>}
      {!offline && status === "loading" && <small>{t("missions.fleet.loading")}</small>}
      {!offline && status === "retry" && <>
        <small role="status">{t("missions.fleet.snapshotError")}</small>
        <button type="button" onClick={() => void useMissionStore.getState().syncMission(id)}>{t("missions.sync.retry")}</button>
      </>}
      {!offline && (status === "changed" || (status === "returned" && !request)) &&
        <ChangedFleetChat mission={mission} previous={{ ...target, taskId: target.task.id }} editing onReply={onReply} />}
      {/* 로그 선택은 관제의 실행 목록을 따른다. 대화 동기화 중에도 같은 배정이면 버튼을 유지한다. */}
      {!reviewing && !offline && stillAssigned && status !== "changed" && showRecipientLog &&
        <button ref={logButtonRef} type="button" onClick={() => {
          showRecipientLog();
          panel.current?.querySelector("textarea")?.focus({ preventScroll: true });
        }}>{t("missions.fleet.recipientLog")}</button>}
      <button type="button" className="link" onClick={dismiss}>{t("missions.common.close")}</button>
    </div>
    {(reviewing || (!offline && status === "ready" && !!inbox?.issues.length)) &&
      <button type="button" className="fleet-delivery-action" aria-expanded={reviewing}
        onClick={() => reviewing ? closeReview() : setReviewId(inbox?.issues[0]?.id ?? null)}>
        {reviewing ? t("missions.talk.closeReview") : deliveryReviewLabel(t, showOutput, inbox?.issues.length ?? 0)}
      </button>}
    {reviewing && reviewId ? (stillAssigned && <TeamDeliveryReview mission={mission} names={new Map([[target.task.id, name]])}
      issues={inbox?.issues ?? []} replacements={inbox?.replacements ?? new Map()} id={reviewId} select={setReviewId}
      sendGuard={eligible} sendBlocked={offline || status !== "ready"} />)
      : <MessageComposer mission={mission} task={target.task} recipient={name} disconnected={offline}
          pinnedRunId={target.runId} sendBlocked={status !== "ready"} eligible={eligible} placeholder={t("missions.detail.instructPlaceholder")} />}
    {!reviewing && inbox?.last && <InstructionReceipt key={target.runId}
      last={inbox.last} queued={inbox.queued} recipient={name} runId={target.runId}
      disabled={offline || status !== "ready"} showOutput={showOutput}
      issues={inbox.issues} replacements={inbox.replacements}
      review={messageId => {
        setReviewId(messageId);
        panel.current?.querySelector<HTMLButtonElement>("button.fleet-delivery-action")?.focus();
      }} />}
  </section>;
}
