import type { Message } from "../../generated/Message";
import { deliveryLabelKey, type LabelTranslate } from "./labels";
import { selectDecisionByAnswerMessage, selectMissionMessages } from "./selectors";
import type { MissionStoreState } from "./store";
import { formatClock } from "./viewUtils";

// 관제와 오피스가 공유하는 탐색 위치. 본문이나 대화별 원문 열람 설정은 넘기지 않는다.
export type NoteCursor = { id: string; latest: string };
export type ChatAddress = { taskId: string; runId: string };
export type NoteOrigin = ChatAddress & { cursor: NoteCursor };

// The office badge and the chat navigator use the same newest-first ordering.
export function notePosition(peers: readonly Pick<Message, "id">[], cursor?: NoteCursor) {
  const index = cursor ? peers.findIndex(note => note.id === cursor.id) : -1;
  const latest = cursor ? peers.findIndex(note => note.id === cursor.latest) : -1;
  return { index, latest, pending: Math.max(0, Math.min(index, latest)) };
}

export type FleetChatPosition = ChatAddress & {
  noteCursor?: NoteCursor;
  returnNote?: NoteOrigin;
  returnChat?: ChatAddress;
};

export function fleetChatPosition(taskId: string, { runId, noteCursor, returnNote, returnChat }: Omit<FleetChatPosition, "taskId">): FleetChatPosition {
  return { taskId, runId, ...(noteCursor && { noteCursor }), ...(returnNote && { returnNote }),
    ...(returnChat && { returnChat: { taskId: returnChat.taskId, runId: returnChat.runId } }) };
}

export type FleetInbox = {
  last?: Message;
  oldestQueued?: Message;
  peers: Message[];
  queued: number;
  issues: Message[];
  replacements: Map<string, Message>;
};

export function deliveryReviewLabel(t: LabelTranslate, showOutput: boolean, count: number) {
  return t(showOutput ? "missions.talk.reviewDelivery" : "missions.office.reviewHidden", { count });
}

export function instructionReceipt(t: LabelTranslate, last: Pick<Message, "created_at" | "delivery">, queued: number) {
  const latest = t("missions.talk.lastInstruction", {
    time: formatClock(last.created_at), status: t(deliveryLabelKey(last.delivery)),
  });
  // 최근 지시가 이미 전달됐어도 그 전에 보낸 지시가 대기열에 남아 있을 수 있다.
  return queued > (last.delivery === "queued" ? 1 : 0)
    ? latest + " · " + t("missions.talk.queuedInstructions", { count: queued }) : latest;
}

// 스냅샷의 페이지 순서와 상관없이 팀 대화와 같은 시각·ID 순서를 사용한다.
export type NoteStamp = Pick<Message, "id" | "created_at">;
export type NoteBookmark = { cursor: NoteCursor; lastSeen?: NoteStamp };
export type NoteVisit = {
  initial: ReadonlyMap<string, NoteStamp>;
  bookmarks: ReadonlyMap<string, NoteBookmark>;
};

// 실행마다 읽던 한 건과 마지막으로 확인한 경계를 따로 보관한다. 메시지 본문과 Task는 남기지 않는다.
export function rememberNote(previous: NoteVisit["bookmarks"], runId: string, cursor: NoteCursor,
  message?: NoteStamp, returning = false): NoteVisit["bookmarks"] {
  const saved = previous.get(runId);
  const latest = returning && saved ? saved.cursor.latest : cursor.latest;
  const lastSeen = saved?.lastSeen?.id === latest ? saved.lastSeen
    : message?.id === latest ? { id: message.id, created_at: message.created_at } : undefined;
  if (saved?.cursor.id === cursor.id && saved.cursor.latest === latest && saved.lastSeen === lastSeen) return previous;
  return new Map(previous).set(runId, { cursor: { id: cursor.id, latest }, lastSeen });
}

export function pendingNotes(peers: readonly NoteStamp[], saved?: NoteBookmark, initial?: NoteStamp) {
  return saved && !saved.lastSeen ? notePosition(peers, saved.cursor).pending
    : noteArrivals(peers, saved?.lastSeen ?? initial);
}

export function newerNote(a: NoteStamp, b?: NoteStamp) {
  return !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id > b.id);
}

// The latest queued note at room entry can be reassigned before the first visit.
export function noteArrivals(peers: readonly NoteStamp[], initial?: NoteStamp) {
  if (!initial) return peers.length;
  const boundary = peers.findIndex(note => !newerNote(note, initial));
  return boundary < 0 ? peers.length : boundary;
}

function newestFirst(a: Message, b: Message) {
  return a.id === b.id ? 0 : newerNote(a, b) ? -1 : 1;
}

// 관제 목록과 열린 대화가 같은 기준으로 전송 상태를 판단한다. 본문은 읽지 않는다.
export function fleetInboxes(
  missionId: string,
  messages: readonly Message[],
  activeRun: (taskId: string) => string | null | undefined,
  isAnswer: (messageId: string) => boolean,
  includeUnassignedIssues = false,
) {
  const inboxes = new Map<string, FleetInbox>();
  function inboxFor(taskId: string) {
    let inbox = inboxes.get(taskId);
    if (!inbox) {
      inbox = { peers: [], issues: [], replacements: new Map(), queued: 0 };
      inboxes.set(taskId, inbox);
    }
    return inbox;
  }
  // 같은 시각에 저장됐거나 다른 시도에서 이미 교체한 지시도 중복 전송을 권하지 않는다.
  for (const message of messages) {
    const original = message.supersedes_message_id;
    if (original && message.role === "user" && message.mission_id === missionId &&
        message.target_task_id && !isAnswer(message.id)) {
      inboxFor(message.target_task_id).replacements.set(original, message);
    }
  }
  for (const message of messages) {
    const taskId = message.target_task_id;
    if (!taskId || message.mission_id !== missionId || message.role === "system") continue;
    const runId = activeRun(taskId);
    // 오피스의 빈 좌석에는 대기 지시만, 팀 작업에는 배정 전 전송 문제도 표시한다.
    if (!runId) {
      if (runId === undefined || message.run_id || message.role !== "user") continue;
      if (message.delivery !== "queued" &&
          !(includeUnassignedIssues && (message.delivery === "unknown" || message.delivery === "rejected"))) continue;
    } else if (message.run_id && message.run_id !== runId) continue;
    const inbox = inboxFor(taskId);
    if (message.role === "user") {
      if (isAnswer(message.id) || inbox.replacements.has(message.id)) continue;
      if (newerNote(message, inbox.last)) inbox.last = message;
      if (message.delivery === "queued") {
        inbox.queued++;
        if (!inbox.oldestQueued || newerNote(inbox.oldestQueued, message)) inbox.oldestQueued = message;
      }
      if (message.delivery === "unknown" || message.delivery === "rejected") inbox.issues.push(message);
    } else if (message.role === "agent" && (message.run_id || message.delivery === "queued")) {
      inbox.peers.push(message);
    }
  }
  for (const inbox of inboxes.values()) {
    inbox.issues.sort(newestFirst);
    inbox.peers.sort(newestFirst);
  }
  return inboxes;
}

// 화면별로 스냅샷을 한 번만 분류하고 목록과 각 행이 같은 결과를 사용한다.
function createInboxSelector(includeUnassignedIssues: boolean) {
  const byMessages = new WeakMap<readonly Message[], {
    tasks: MissionStoreState["tasks"];
    decisions: MissionStoreState["decisions"];
    inboxes: ReadonlyMap<string, FleetInbox>;
  }>();
  return (state: MissionStoreState, missionId: string) => {
    const messages = selectMissionMessages(state, missionId);
    const { tasks, decisions } = state;
    const cached = byMessages.get(messages);
    if (cached && cached.tasks === tasks && cached.decisions === decisions) return cached.inboxes;
    const inboxes = fleetInboxes(missionId, messages,
      id => tasks[id]?.mission_id === missionId ? tasks[id].active_run_id : undefined,
      id => !!selectDecisionByAnswerMessage(state, missionId, id), includeUnassignedIssues);
    byMessages.set(messages, { tasks, decisions, inboxes });
    return inboxes;
  };
}

export const selectFleetInboxes = createInboxSelector(false);
export const selectTaskInboxes = createInboxSelector(true);
