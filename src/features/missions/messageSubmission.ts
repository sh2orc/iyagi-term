import { useEffect, useMemo, useReducer, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Mission } from "../../generated/Mission";
import type { Message } from "../../generated/Message";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { utf8ByteLength } from "../schedule/scheduleText";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { getMissionClient } from "./clientAccess";
import { useMissionStore } from "./store";
import { selectDecisionByAnswerMessage, selectMissionMessages } from "./selectors";
import { errorText, newRequestId, isDeterministicIntegration } from "./viewUtils";
import { getMessageJournal, messageScope, PendingMessageConflict, readPendingMessageBody, type PendingRecipients } from "./messageJournal";
import { sha256HexAuto } from "../daemon/sha256";
import { isTauri } from "../bridge/ipc";
import { encryptedDraftPersistence } from "../summary/draftPersistence";
import { missionError } from "./errors";

// 데몬 오류는 다른 작업 화면처럼 사람 문장으로 — 원문 "REVISION_CONFLICT: expected revision…"이 한국어 화면에도 그대로 보였다.
// 코드 없는 오류(이 앱이 만든 번역 문구·저장소 오류)는 문구를 그대로 둔다.
function messageErrorText(cause: unknown): string {
  return cause instanceof Error && typeof (cause as { code?: unknown }).code === "string"
    ? missionError(t, cause).message : errorText(cause);
}

type Attempt = { text: string; uploadId: string; reference?: ArtifactRef; params?: MissionMessageParams; unsent?: boolean; recipient?: string };
type Draft = { text: string; edit?: Promise<number | undefined>; busy: boolean; ready: boolean; error: string | null; attempt?: Attempt; operation?: string; deferredText?: string; saved?: boolean };
const EMPTY: Draft = { text: "", busy: false, ready: false, error: null };
const UNUSED: Draft = { ...EMPTY, ready: true };

// Keep editable text out of the request journal and the terminal draft index.
const storage = encryptedDraftPersistence("iyagi.mission-drafts.v1");
let pendingEdits = 0;

function warnPendingEdit(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

async function persistEdit(key: string, text: string) {
  // 작성기가 닫혀도 다른 대화의 암호화·저장이 끝나기 전에는 새로고침을 확인한다.
  const guard = typeof window !== "undefined" && !isTauri();
  if (guard && ++pendingEdits === 1) window.addEventListener("beforeunload", warnPendingEdit);
  try {
    const revision = await storage.reserveRevision();
    await storage.save(key, text ? { text } : null, Date.now(), revision);
    return revision;
  } catch {
    // Storage may be unavailable. Keep the in-memory draft, never fall back to plaintext.
    return undefined;
  } finally {
    if (guard && --pendingEdits === 0) window.removeEventListener("beforeunload", warnPendingEdit);
  }
}

const useDraftStore = create<{ entries: Record<string, Draft>; receiptRevision: number }>(() => ({ entries: {}, receiptRevision: 0 }));

/** Read the index on entry, after a send settles, or when returning from another window.
 * A keystroke must never enumerate the journal or load an artifact. */
export function usePendingRecipients(missionId: string) {
  const revision = useDraftStore(s => s.receiptRevision);
  const [retry, reload] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState<(PendingRecipients & { failed: boolean })>();
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);
  useEffect(() => {
    let current = true;
    async function read() {
      let stored: PendingRecipients = { recipients: [], invalid: 0 };
      let failed = false;
      try { stored = await getMessageJournal().list(missionId); }
      catch { failed = true; }
      if (!current) return;
      const recipients = new Map(stored.recipients.map(r => [messageScope(missionId, r.taskId, r.sourceId), r]));
      // Only requests that may have reached the daemon need receipt checks.
      for (const [scope, draft] of Object.entries(useDraftStore.getState().entries)) {
        const p = draft.attempt?.params;
        if (p?.mission_id === missionId && !draft.busy && !draft.attempt?.unsent) {
          recipients.set(scope, { taskId: p.target_task_id, sourceId: p.supersedes_message_id ?? null });
        }
      }
      setResult({ recipients: [...recipients.values()], invalid: stored.invalid, failed });
    }
    void read();
    return () => { current = false; };
  }, [missionId, revision, retry]);
  return { result, reload };
}

export function useMessageDraft(missionId: string, taskId: string | null, sourceId: string | null = null, enabled = true): Draft {
  const key = messageScope(missionId, taskId, sourceId);
  const draft = useDraftStore(s => enabled ? s.entries[key] ?? EMPTY : UNUSED);
  useEffect(() => { if (enabled) void restoreMessageDraft(missionId, taskId, sourceId); }, [missionId, taskId, sourceId, enabled]);
  return draft;
}

function hasEditableDraft(draft: Draft | undefined) {
  return !!draft && !draft.busy && !draft.attempt?.params && !!draft.text.trim();
}

// 구독만으로 각 에이전트의 암호화된 저장소를 열지 않는다.
export function useHasTaskDraft(missionId: string, taskId: string) {
  const key = messageScope(missionId, taskId);
  return useDraftStore(s => hasEditableDraft(s.entries[key]));
}

// 팀 대화는 이미 열린 초안의 유무만 구독한다. 수신자마다 저장소를 읽거나 전송 확인 건을 초안으로 표시하지 않는다.
export function useMessageDraftRecipients(missionId: string, tasks: readonly Task[]) {
  const scopes = useMemo(() => {
    const ids = [null, ...tasks.filter(task => task.mission_id === missionId).map(task => task.id)];
    return ids.map(id => ({ id, key: messageScope(missionId, id) }));
  }, [missionId, tasks]);
  return useDraftStore(useShallow(state => {
    const recipients = new Set<string | null>();
    for (const { id, key } of scopes) {
      if (hasEditableDraft(state.entries[key])) recipients.add(id);
    }
    return recipients;
  }));
}

async function adoptPending(key: string, params: MissionMessageParams, deferredText = "", edit = useDraftStore.getState().entries[key]?.edit): Promise<void> {
  const operation = newRequestId();
  // 저장 확인에는 원래 params를 쓰되, 새 전송에는 읽고 검증한 본문만 재사용한다.
  let attempt: Attempt = { text: "", uploadId: params.request_id, params };
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...EMPTY, ready: true, busy: true, attempt, operation, deferredText } } }));
  let text = deferredText, error: string | null = null;
  try {
    const client = getMissionClient();
    if (!client) throw new Error(t("missions.sync.noClient"));
    text = await readPendingMessageBody(client, params.body_ref);
    attempt = { ...attempt, text, reference: params.body_ref };
  } catch { error = t("missions.composer.bodyUnavailable"); }
  useDraftStore.setState(s => s.entries[key]?.operation === operation ? { entries: { ...s.entries,
    [key]: { ...s.entries[key], text, edit, deferredText, attempt, busy: false, operation: undefined, error } } } : s);
}

export async function restoreMessageDraft(missionId: string, taskId: string | null, sourceId: string | null = null, recheck = false): Promise<void> {
  const key = messageScope(missionId, taskId, sourceId);
  const draft = useDraftStore.getState().entries[key] ?? EMPTY;
  if (draft.operation) return;
  // A frozen request can be ready for receipt checks even if its body failed to load.
  if (draft.attempt?.params && !draft.attempt.reference) {
    return adoptPending(key, draft.attempt.params, draft.deferredText);
  }
  // Another window may have reserved this slot since the composer was opened.
  if (draft.ready && (!recheck || draft.attempt?.params)) return;
  const operation = newRequestId();
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...draft, ready: false, operation, error: null } } }));
  try {
    const pending = await getMessageJournal().load(key);
    if (useDraftStore.getState().entries[key]?.operation !== operation) return;
    const stored = !draft.ready && !draft.edit ? await storage.loadOne(key).catch(cause => {
      // 일시적인 읽기 실패를 빈 초안으로 처리하면 다음 입력이 저장된 내용을 덮어쓴다.
      // 이미 전송한 요청은 초안 조회와 무관하게 결과 확인을 계속한다.
      if (!pending && cause instanceof DOMException && ["UnknownError", "AbortError", "InvalidStateError"].includes(cause.name)) throw cause;
      return null;
    }) : null;
    // A restart can restore both the draft and the receipt for that same text.
    // Only compare persisted text. Never discard an edit made during recovery.
    const submitted = stored && pending &&
      await sha256HexAuto(new TextEncoder().encode(stored.text.trim())) === pending.body_ref.sha256;
    const current = useDraftStore.getState().entries[key];
    if (current?.operation !== operation) return;
    // A keystroke (including clearing the field) during either read wins.
    const restored = stored && !current.edit
      ? { ...current, text: submitted ? "" : stored.text, edit: Promise.resolve(stored.revision) }
      : current;
    if (pending) await adoptPending(key, pending, restored.text, restored.edit);
    else useDraftStore.setState(s => ({
      entries: { ...s.entries, [key]: { ...restored, ready: true, operation: undefined, error: null } },
      // A different window may have resolved the selected receipt since the index was read.
      receiptRevision: recheck ? s.receiptRevision + 1 : s.receiptRevision,
    }));
  } catch (cause) {
    useDraftStore.setState(s => s.entries[key]?.operation === operation ? { entries: { ...s.entries,
      [key]: { ...s.entries[key], operation: undefined, error: messageErrorText(cause) } } } : s);
  }
}

export function setMessageDraft(missionId: string, taskId: string | null, text: string, sourceId: string | null = null): void {
  const key = messageScope(missionId, taskId, sourceId);
  useDraftStore.setState(s => {
    const draft = s.entries[key] ?? EMPTY;
    if (draft.busy || draft.attempt?.params) return s;
    return { entries: { ...s.entries, [key]: { ...draft, text, edit: persistEdit(key, text), error: null, saved: false,
      attempt: draft.attempt?.text === text.trim() ? draft.attempt : undefined } } };
  });
}

export function messageTargetAcceptsInput(mission: Mission, task: Task | null): boolean {
  return !mission.archived_at && !["stopping", "completed", "cancelled", "failed"].includes(mission.state)
    && (!task || (task.mission_id === mission.id && task.kind !== "verify" && !isDeterministicIntegration(task)
      && !["succeeded", "failed", "cancelled", "superseded"].includes(task.state)));
}

export function liveRecipient(mission: Mission, task: Task, run: Pick<Run, "id" | "task_id" | "mission_id" | "state">) {
  return run.mission_id === mission.id && run.task_id === task.id && task.active_run_id === run.id &&
    (run.state === "running" || run.state === "awaiting_input") &&
    (task.state === "running" || task.state === "awaiting_input") && messageTargetAcceptsInput(mission, task);
}

export function canReplaceInstruction(mission: Mission, message: Message, task: Task | null,
  { decisionAnswer, replaced }: { decisionAnswer?: boolean; replaced?: boolean } = {}): boolean {
  return message.mission_id === mission.id && message.role === "user" &&
    (message.delivery === "unknown" || message.delivery === "rejected") && !decisionAnswer && !replaced &&
    message.target_task_id === (task?.id ?? null) && messageTargetAcceptsInput(mission, task);
}

export function instructionRecipient(task: Task | null | undefined) {
  return task ? JSON.stringify([task.id, task.active_run_id, task.attempt_count, task.binding_id]) : undefined;
}

export function previousInstructionRun(message: Message, task?: Task) {
  return message.role === "user" && !!message.target_task_id && !!message.run_id &&
    message.run_id !== task?.active_run_id;
}

export const taskExtensionPrefix = {
  ko: "완료한 작업은 유지하고 남은 계획에 다음 작업을 추가해 주세요.",
  en: "Keep completed work and add the following task to the remaining plan.",
};

// 초안 작성 후 표시 언어가 바뀌어도 작업 내용이 없는 안내 문구는 보내지 않는다.
export function isEmptyTaskExtension(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === taskExtensionPrefix.ko || trimmed === taskExtensionPrefix.en;
}

export function messageExcessBytes(text: string): number {
  return Math.max(0, utf8ByteLength(text.trim()) - MISSION_TEXT_MAX_BYTES);
}

// These daemon errors prove that this mutation was rejected. Transport/storage
// errors and unknown error codes do not prove that the transaction did not commit.
export function messageRequestRejected(cause: unknown): boolean {
  return !!cause && typeof cause === "object" && "code" in cause && [
    "REVISION_CONFLICT", "INVALID_STATE", "NOT_FOUND", "POLICY_DENIED", "INVALID_ARGUMENT",
    "INTEGRITY_FAILED", "CONTEXT_TOO_LARGE", "PLAN_LIMIT", "MODEL_UNAVAILABLE", "BUDGET_EXCEEDED",
  ].includes(String(cause.code));
}

export async function submitMessage(mission: Mission, task: Task | null, source?: Message, eligible?: () => boolean): Promise<void> {
  const taskId = source ? source.target_task_id : task?.id ?? null;
  const key = messageScope(mission.id, taskId, source?.id ?? null);
  const draft = useDraftStore.getState().entries[key] ?? EMPTY;
  if (!draft.ready || draft.busy) return;
  // A journal write can fail before the first send. Keep the original assignment
  // for that retry, even if the editor closed and reopened in the meantime.
  const recipient = draft.attempt?.unsent ? draft.attempt.recipient : instructionRecipient(task);
  const latestTarget = () => {
    const store = useMissionStore.getState();
    const latestMission = store.missions[mission.id] ?? mission;
    const latestTask = taskId ? store.tasks[taskId] : null;
    // The review can be closed or switched to another message during the upload.
    // Recheck the original in the shared store even if its editor has unmounted.
    const original = source && store.messages[source.id];
    const allowed = source
      ? !!original && original.target_task_id === taskId && original.run_id === source.run_id &&
        instructionRecipient(latestTask) === recipient &&
        original.body_ref.id === source.body_ref.id &&
        canReplaceInstruction(latestMission, original, latestTask ?? null, {
          decisionAnswer: !!selectDecisionByAnswerMessage(store, mission.id, source.id),
          replaced: selectMissionMessages(store, mission.id).some(message => message.supersedes_message_id === source.id),
        })
      : (!taskId || !!latestTask) && messageTargetAcceptsInput(latestMission, latestTask ?? null);
    return { mission: latestMission, allowed: allowed && (!eligible || eligible()) };
  };
  if (!draft.attempt?.params && (!latestTarget().allowed || !draft.text.trim()
    || (!source && !task && isEmptyTaskExtension(draft.text))
    || messageExcessBytes(draft.text) > 0)) return;

  const operation = newRequestId();
  let attempt: Attempt = draft.attempt ?? { text: draft.text.trim(), uploadId: newRequestId() };
  // Synchronous shared lock also covers two mounted panes and a second click
  // before React has committed the disabled button.
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...draft, attempt, operation, busy: true, error: null } } }));
  const current = () => useDraftStore.getState().entries[key]?.operation === operation;
  const update = (patch: Partial<Draft>) => useDraftStore.setState(s => current()
    ? { entries: { ...s.entries, [key]: { ...s.entries[key], ...patch } } } : s);
  let committed = false;
  try {
    const client = getMissionClient();
    if (!client) throw new Error(t("missions.sync.noClient"));
    if (!attempt.params) {
      const reference = attempt.reference ?? await uploadTextArtifact(client, attempt.text, {
        missionId: mission.id, requestId: attempt.uploadId,
      });
      if (!current()) return;
      attempt = { ...attempt, reference };
      update({ attempt });
      const latest = latestTarget();
      if (!latest.allowed) throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
      attempt = { ...attempt, unsent: true, recipient, params: { request_id: newRequestId(), mission_id: mission.id,
        expected_revision: latest.mission.revision, target_task_id: taskId, body_ref: reference,
        ...(source ? { supersedes_message_id: source.id } : {}) } };
      update({ attempt });
    }
    // Replay the exact request, including its old revision, even if the target
    // has since stopped. The daemon checks its receipt before current state.
    // An atomic persistent slot prevents a different app window from replacing
    // an unresolved request. Persistence must finish before message mutation.
    await getMessageJournal().save(attempt.params!);
    if (!current()) return;
    // A new request has not reached the daemon yet. The target can close while
    // the recovery record is being stored; discard that record before letting
    // the user edit the unsent draft. Existing requests must still be replayed.
    if (attempt.unsent && !latestTarget().allowed) {
      await getMessageJournal().forget(attempt.params!);
      attempt = { ...attempt, params: undefined, unsent: false };
      throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
    }
    // From this point a lost reply must be checked against the same request.
    if (attempt.unsent) attempt = { ...attempt, unsent: false };
    try {
      await client.missionMessage(attempt.params!);
      committed = true;
    } catch (cause) {
      if (!messageRequestRejected(cause)) throw cause;
      await getMessageJournal().forget(attempt.params!);
      void useMissionStore.getState().syncMission(mission.id);
      // 복원에 실패했다면 화면에는 이미 이 창의 초안이 보인다. 다음 전송에서 다시 올린다.
      const retry = attempt.reference
        ? { attempt: { ...attempt, params: undefined } }
        : { attempt: undefined, deferredText: undefined };
      update({ ...retry, error: messageErrorText(cause) });
      return;
    }
    // Retire only the submitted edit. Another window may already have a newer one.
    if (draft.edit && !draft.deferredText) {
      const revision = await draft.edit;
      if (revision !== undefined) await storage.save(key, null, Date.now(), revision);
    }
    // Retain the exact request if clearing the journal fails, even on success.
    await getMessageJournal().forget(attempt.params!);
    useDraftStore.setState(s => {
      if (!current()) return s;
      return { entries: { ...s.entries, [key]: { ...EMPTY, ready: true, text: draft.deferredText ?? "", edit: draft.deferredText ? draft.edit : undefined, saved: !!source } } };
    });
    void useMissionStore.getState().syncMission(mission.id);
  } catch (cause) {
    if (cause instanceof PendingMessageConflict) {
      if (current()) await adoptPending(key, cause.pending, committed ? draft.deferredText : draft.text);
    } else update({ attempt, error: messageErrorText(cause) });
  } finally {
    update({ busy: false, operation: undefined });
    useDraftStore.setState(s => ({ receiptRevision: s.receiptRevision + 1 }));
  }
}

export function resetMessageDraftsForTests(): void {
  useDraftStore.setState({ entries: {} });
}
