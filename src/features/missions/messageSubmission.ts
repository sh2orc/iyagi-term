import { useEffect, useReducer, useState } from "react";
import { create } from "zustand";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Mission } from "../../generated/Mission";
import type { Message } from "../../generated/Message";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { utf8ByteLength } from "../schedule/scheduleText";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { getMissionClient } from "./clientAccess";
import { useMissionStore } from "./store";
import { errorText, newRequestId, isDeterministicIntegration } from "./viewUtils";
import { getMessageJournal, messageScope, PendingMessageConflict, readPendingMessageBody, type PendingRecipients } from "./messageJournal";
import { missionError } from "./errors";

// 데몬 오류는 다른 작업 화면처럼 사람 문장으로 — 원문 "REVISION_CONFLICT: expected revision…"이 한국어 화면에도 그대로 보였다.
// 코드 없는 오류(이 앱이 만든 번역 문구·저장소 오류)는 문구를 그대로 둔다.
function messageErrorText(cause: unknown): string {
  return cause instanceof Error && typeof (cause as { code?: unknown }).code === "string"
    ? missionError(t, cause).message : errorText(cause);
}

type Attempt = { text: string; uploadId: string; reference?: ArtifactRef; params?: MissionMessageParams };
type Draft = { text: string; busy: boolean; ready: boolean; error: string | null; attempt?: Attempt; operation?: string; deferredText?: string; saved?: boolean };
const EMPTY: Draft = { text: "", busy: false, ready: false, error: null };
const UNUSED: Draft = { ...EMPTY, ready: true };

// Draft text stays in memory. Only a frozen request's metadata is journaled.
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
      // A failed persistent write still leaves a locked attempt in this window.
      for (const [scope, draft] of Object.entries(useDraftStore.getState().entries)) {
        const p = draft.attempt?.params;
        if (p?.mission_id === missionId && !draft.busy) {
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

async function adoptPending(key: string, params: MissionMessageParams, deferredText = ""): Promise<void> {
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
    [key]: { ...s.entries[key], text, attempt, busy: false, operation: undefined, error } } } : s);
}

export async function restoreMessageDraft(missionId: string, taskId: string | null, sourceId: string | null = null, recheck = false): Promise<void> {
  const key = messageScope(missionId, taskId, sourceId);
  const draft = useDraftStore.getState().entries[key] ?? EMPTY;
  // Another window may have reserved this slot since the composer was opened.
  if (draft.operation || (draft.ready && (!recheck || draft.attempt?.params))) return;
  const operation = newRequestId();
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...draft, ready: false, operation, error: null } } }));
  try {
    const pending = await getMessageJournal().load(key);
    if (useDraftStore.getState().entries[key]?.operation !== operation) return;
    if (pending) await adoptPending(key, pending, useDraftStore.getState().entries[key]?.text ?? draft.text);
    else useDraftStore.setState(s => ({
      entries: { ...s.entries, [key]: { ...s.entries[key], ready: true, operation: undefined, error: null } },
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
    return { entries: { ...s.entries, [key]: { ...draft, text, error: null, saved: false,
      attempt: draft.attempt?.text === text.trim() ? draft.attempt : undefined } } };
  });
}

export function messageTargetAcceptsInput(mission: Mission, task: Task | null): boolean {
  return !mission.archived_at && !["stopping", "completed", "cancelled", "failed"].includes(mission.state)
    && (!task || (task.mission_id === mission.id && task.kind !== "verify" && !isDeterministicIntegration(task)
      && !["succeeded", "failed", "cancelled", "superseded"].includes(task.state)));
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
  const latestTarget = () => {
    const store = useMissionStore.getState();
    const latestMission = store.missions[mission.id] ?? mission;
    const latestTask = taskId ? store.tasks[taskId] : null;
    return { mission: latestMission, allowed: (!taskId || !!latestTask)
      && messageTargetAcceptsInput(latestMission, latestTask ?? null) && (!eligible || eligible()) };
  };
  if (!draft.attempt?.params && (!latestTarget().allowed || !draft.text.trim()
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
    const isNewRequest = !attempt.params;
    if (!attempt.params) {
      const reference = attempt.reference ?? await uploadTextArtifact(client, attempt.text, {
        missionId: mission.id, requestId: attempt.uploadId,
      });
      if (!current()) return;
      attempt = { ...attempt, reference };
      update({ attempt });
      const latest = latestTarget();
      if (!latest.allowed) throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
      attempt = { ...attempt, params: { request_id: newRequestId(), mission_id: mission.id,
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
    if (isNewRequest && !latestTarget().allowed) {
      await getMessageJournal().forget(attempt.params!);
      attempt = { ...attempt, params: undefined };
      throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
    }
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
    // Retain the exact request if clearing the journal fails, even on success.
    await getMessageJournal().forget(attempt.params!);
    useDraftStore.setState(s => {
      if (!current()) return s;
      return { entries: { ...s.entries, [key]: { ...EMPTY, ready: true, text: draft.deferredText ?? "", saved: !!source } } };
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
