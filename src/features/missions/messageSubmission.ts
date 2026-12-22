import { useEffect, useMemo, useReducer, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Message } from "../../generated/Message";
import type { MissionMessageParams } from "../../generated/MissionMessageParams";
import type { MutationResult } from "../../generated/MutationResult";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { utf8ByteLength } from "../schedule/scheduleText";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { getMissionClient, getMissionClientVersion } from "./clientAccess";
import { matchesRecipientRun, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { instructionRouteKey, matchesReviewedBinding, notifyBindingEdited, subscribeBindingEdits } from "./usePendingBinding";
import { syncMissionFromHint, useMissionStore, type MissionStoreState } from "./store";
import { selectDecisionByAnswerMessage, selectMissionMessages } from "./selectors";
import { errorText, newRequestId, isDeterministicIntegration } from "./viewUtils";
import { getMessageJournal, messageScope, PendingMessageConflict, readPendingMessageBody, type PendingRecipients } from "./messageJournal";
import { sha256HexAuto } from "../daemon/sha256";
import { isTauri } from "../bridge/ipc";
import { encryptedDraftPersistence } from "../summary/draftPersistence";
import { missionError } from "./errors";
import { modelAssignmentPending } from "./usePendingTaskControl";

// 데몬 오류는 다른 작업 화면처럼 사람 문장으로 — 원문 "REVISION_CONFLICT: expected revision…"이 한국어 화면에도 그대로 보였다.
// 코드 없는 오류(이 앱이 만든 번역 문구·저장소 오류)는 문구를 그대로 둔다.
function messageErrorText(cause: unknown): string {
  return cause instanceof Error && typeof (cause as { code?: unknown }).code === "string"
    ? missionError(t, cause).message : errorText(cause);
}

type Attempt = {
  text: string; uploadId: string; reference?: ArtifactRef; params?: MissionMessageParams;
  unsent?: boolean; recipient?: string; reviewedBinding?: OfficeBinding;
};
type Draft = {
  text: string; recipient?: string; edit?: Promise<number | undefined>; busy: boolean; ready: boolean;
  error: string | null; attempt?: Attempt; operation?: string; deferredText?: string;
  savedBodyHash?: string; savedEventSeq?: string;
};
const EMPTY: Draft = { text: "", busy: false, ready: false, error: null };
const UNUSED: Draft = { ...EMPTY, ready: true };

// Keep editable text out of the request journal and the terminal draft index.
const storage = encryptedDraftPersistence("iyagi.mission-drafts.v1");
let pendingEdits = 0;

function warnPendingEdit(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

async function persistEdit(key: string, text: string, recipient?: string) {
  // 작성기가 닫혀도 다른 대화의 암호화·저장이 끝나기 전에는 새로고침을 확인한다.
  const guard = typeof window !== "undefined" && !isTauri();
  if (guard && ++pendingEdits === 1) window.addEventListener("beforeunload", warnPendingEdit);
  try {
    const revision = await storage.reserveRevision();
    await storage.save(key, text ? { text, ...(recipient !== undefined && { recipient }) } : null, Date.now(), revision);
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

export function useUnsentReplacementText(message: Message, replacement?: Message) {
  const linked = replacement?.supersedes_message_id === message.id &&
    replacement.mission_id === message.mission_id && replacement.target_task_id === message.target_task_id &&
    replacement.role === "user" && message.role === "user";
  const draft = useMessageDraft(message.mission_id, message.target_task_id, message.id, message.role === "user");
  // The receipt can arrive before the replacement appears in the conversation.
  // After restart the linked message supplies the same digest.
  const replacementHash = draft.savedBodyHash ?? (linked ? replacement.body_ref.sha256 : undefined);
  const text = replacementHash && draft.ready && hasEditableDraft(draft) ? draft.text : "";
  const [checked, setChecked] = useState<{ text: string; hash: string }>();
  useEffect(() => {
    if (!text) return;
    let active = true;
    void sha256HexAuto(new TextEncoder().encode(text.trim())).then(hash => {
      if (active) setChecked({ text, hash });
    });
    return () => { active = false; };
  }, [text]);
  return checked?.text === text && checked.hash !== message.body_ref.sha256 &&
    checked.hash !== replacementHash ? text : "";
}

function hasEditableDraft(draft: Draft | undefined) {
  return !!draft && !draft.busy && !draft.attempt?.params && !!draft.text.trim();
}

// 구독만으로 각 에이전트의 암호화된 저장소를 열지 않는다.
export function useHasTaskDraft(missionId: string, taskId: string) {
  const key = messageScope(missionId, taskId);
  return useDraftStore(s => hasEditableDraft(s.entries[key]));
}

// Replacement drafts belong to individual instructions, even on one task.
// Only inspect loaded slots. Listing problems must not restore their bodies.
export function useRecoveryDraftIds(issues: readonly Message[]) {
  const scopes = useMemo(() => issues.map(message => ({
    id: message.id, key: messageScope(message.mission_id, message.target_task_id, message.id),
  })), [issues]);
  return useDraftStore(useShallow(state => {
    const ids = new Set<string>();
    for (const { id, key } of scopes) {
      const draft = state.entries[key];
      if (draft?.ready && !draft.savedBodyHash && hasEditableDraft(draft)) ids.add(id);
    }
    return ids;
  }));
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

async function adoptPending(key: string, params: MissionMessageParams, deferredText = "", edit = useDraftStore.getState().entries[key]?.edit,
  recipient = useDraftStore.getState().entries[key]?.recipient): Promise<void> {
  const operation = newRequestId();
  // 저장 확인에는 원래 params를 쓰되, 새 전송에는 읽고 검증한 본문만 재사용한다.
  let attempt: Attempt = { text: "", uploadId: params.request_id, params };
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...EMPTY, ready: true, busy: true, attempt, operation, deferredText, recipient } } }));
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
      ? { ...current, text: submitted ? "" : stored.text, edit: Promise.resolve(stored.revision),
          // Keep the original recipient if a receipt check later rejects this request.
          recipient: taskId && stored.text.trim() ? stored.recipient ?? "" : undefined }
      : current;
    if (pending) await adoptPending(key, pending, restored.text, restored.edit, restored.recipient);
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

export function setMessageDraft(missionId: string, taskId: string | null, text: string, sourceId: string | null = null,
  recipient?: string, pinnedRunId?: string): void {
  const key = messageScope(missionId, taskId, sourceId);
  useDraftStore.setState(s => {
    const draft = s.entries[key] ?? EMPTY;
    if (draft.busy || draft.attempt?.params) return s;
    // Editing an existing draft must not silently move it to a different run.
    let original = taskId && text.trim() ? draft.recipient ?? recipient : undefined;
    if (taskId && pinnedRunId && text.trim()) {
      // A second view may already have selected a replacement. Editing in
      // the old chat must still require review, even after a reload.
      const store = useMissionStore.getState();
      if (store.tasks[taskId]?.active_run_id !== pinnedRunId) {
        const run = store.runs[pinnedRunId];
        original = run?.id === pinnedRunId && run.task_id === taskId && run.mission_id === missionId
          ? JSON.stringify([taskId, run.id, run.attempt, run.binding_snapshot?.id ?? null]) : "";
      }
    }
    return { entries: { ...s.entries, [key]: { ...draft, text, recipient: original, edit: persistEdit(key, text, original), error: null, savedBodyHash: undefined,
      attempt: draft.attempt?.text === text.trim() ? draft.attempt : undefined } } };
  });
}

export function messageTargetAcceptsInput(mission: Mission, task: Task | null): boolean {
  return !mission.archived_at && !["stopping", "completed", "cancelled", "failed"].includes(mission.state)
    && (!task || (task.mission_id === mission.id && task.kind !== "verify" && !isDeterministicIntegration(task)
      && !["succeeded", "failed", "cancelled", "superseded"].includes(task.state)));
}

type RecipientRun = Pick<Run, "id" | "task_id" | "mission_id" | "attempt" | "state">;
export type RecipientRunProblem = "missions.composer.checkRun" | "missions.composer.endedRun";

// A task without an active run can queue input. Once it names a run, wait
// for the matching snapshot, including when the task update arrives first.
function recipientRunProblem(task: Task | null | undefined, runs: MissionStoreState["runs"]): RecipientRunProblem | null {
  if (!task?.active_run_id) return null;
  const run = runs[task.active_run_id];
  if (!run || !matchesRecipientRun(task, run) || run.state === "unknown") return "missions.composer.checkRun";
  if (run.state === "prepared" || run.state === "starting" ||
      run.state === "running" || run.state === "awaiting_input") return null;
  return "missions.composer.endedRun";
}

export function useRecipientRunProblem(task?: Task) {
  return useMissionStore(s => recipientRunProblem(task, s.runs));
}

export function liveRecipient(mission: Mission, task: Task, run: RecipientRun) {
  return task.mission_id === mission.id && matchesRecipientRun(task, run) &&
    (run.state === "running" || run.state === "awaiting_input") &&
    (task.state === "running" || task.state === "awaiting_input") && messageTargetAcceptsInput(mission, task);
}

export function canReplaceInstruction(mission: Mission, message: Message, task: Task | null,
  { decisionAnswer, replaced }: { decisionAnswer?: boolean; replaced?: boolean } = {}): boolean {
  return message.mission_id === mission.id && message.role === "user" &&
    (message.delivery === "unknown" || message.delivery === "rejected") && !decisionAnswer && !replaced &&
    message.target_task_id === (task?.id ?? null) && messageTargetAcceptsInput(mission, task);
}

export function instructionRecipient(task: Task | null | undefined, mission: Mission, assigned?: OfficeBinding | null) {
  if (!task) return undefined;
  const id = teamBindingId(task, mission.role_bindings);
  const identity = [task.id, task.active_run_id, task.attempt_count, id];
  // A running agent keeps its launch snapshot. Only an upcoming run follows connection edits.
  if (!task.active_run_id && assigned && assigned.id === id) {
    return JSON.stringify([...identity, {
      runtime: assigned.runtime, model: assigned.model_id, effort: assigned.effort ?? null, provider: assigned.provider_id,
      route: instructionRouteKey(assigned),
    }]);
  }
  return JSON.stringify(identity);
}

// Running drafts store only identifiers. Queued drafts store the selected
// settings, which can differ from the model that eventually started.
export function useDraftRecipientChange(mission: Mission, task: Task | undefined,
  previous: string | undefined, assigned?: OfficeBinding): {
    previousRun?: { id: string; attempt: number };
    previousModel?: { model: string; effort: string | null; provider?: string };
    routeChanged?: boolean;
  } {
  const current = useMissionStore(s => {
    if (!previous || !task?.active_run_id) return;
    const run = s.runs[task.active_run_id];
    return run?.id === task.active_run_id && run.mission_id === mission.id && run.task_id === task.id
      ? run : undefined;
  });
  if (!previous || !task || task.mission_id !== mission.id) return {};
  try {
    const identity: unknown = JSON.parse(previous);
    if (!Array.isArray(identity) || identity[0] !== task.id) return {};
    const [, runId, attempt] = identity;
    if (typeof runId === "string" && runId && runId !== task.active_run_id && Number.isSafeInteger(attempt)) {
      return { previousRun: { id: runId, attempt } };
    }
    const next = task.active_run_id ? current?.binding_snapshot : assigned;
    const before: { model?: unknown; runtime?: unknown; effort?: unknown; provider?: unknown; route?: unknown } | null = identity[4];
    if (!next || runId !== null || typeof before?.model !== "string") return {};
    const route = !task.active_run_id && identity[3] === next.id && typeof before.route === "string"
      ? instructionRouteKey(next) : undefined;
    const routeChanged = !!route && route !== before.route;
    const provider = typeof before.provider === "string" ? before.provider : undefined;
    const model = current?.observed_model?.trim() || current?.requested_model?.trim() || next.model_id;
    if (before.runtime !== next.runtime || before.model !== model || before.effort !== (next.effort ?? null)
      || (provider !== undefined && provider !== next.provider_id)) {
      return { routeChanged, previousModel: { model: before.model, effort: typeof before.effort === "string" ? before.effort : null, provider } };
    }
    return { routeChanged };
  } catch { /* A draft with unreadable metadata still requires recipient selection. */ }
  return {};
}

/** The same draft can be open in the office, task details and team chat. */
export function readdressDraft(mission: Mission, task: Task, assigned?: OfficeBinding | null, sourceId: string | null = null) {
  const store = useMissionStore.getState();
  const latest = store.tasks[task.id];
  const current = store.missions[mission.id];
  const nextId = !task.active_run_id && teamBindingId(task, mission.role_bindings);
  if ((!task.active_run_id && modelAssignmentPending(task.id)) ||
      (nextId && (!assigned || assigned.id !== nextId || assigned.enabled === false))) return false;
  const recipient = instructionRecipient(task, mission, assigned);
  if (!current || !latest || !messageTargetAcceptsInput(current, latest) ||
    recipientRunProblem(latest, store.runs) ||
    instructionRecipient(latest, current, assigned) !== recipient) return false;
  const key = messageScope(mission.id, task.id, sourceId);
  const draft = useDraftStore.getState().entries[key];
  if (draft?.busy || draft?.operation) return false;
  if (!draft?.text.trim() || draft.attempt?.params || draft.recipient === recipient) return true;
  const edit = persistEdit(key, draft.text, recipient);
  useDraftStore.setState(s => ({ entries: { ...s.entries, [key]: { ...draft, recipient, edit, error: null } } }));
  return true;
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

// Use the same receipt and synchronous lock as the team composer. Never replay an
// older request or overwrite a personal draft on behalf of a group.
export async function sendRoomInstruction(mission: Mission, text: string, eligible: () => boolean) {
  const key = messageScope(mission.id, null);
  if (!eligible() || !text.trim() || messageExcessBytes(text) || isEmptyTaskExtension(text)) return "skipped";
  const previous = useDraftStore.getState().entries[key];
  if (previous?.attempt || previous?.text || previous?.operation || previous?.deferredText) return "occupied";
  await restoreMessageDraft(mission.id, null, null, true);
  const draft = useDraftStore.getState().entries[key];
  if (!eligible() || !messageTargetAcceptsInput(mission, null)) return "skipped";
  if (!draft?.ready || draft.busy || draft.operation || draft.error || draft.attempt || draft.text || draft.deferredText) {
    return "occupied";
  }
  setMessageDraft(mission.id, null, text);
  await submitMessage(mission, null, undefined, eligible);
  const result = useDraftStore.getState().entries[key];
  // A declined submit can leave a previous send’s receipt on the unchanged draft.
  return result?.savedEventSeq && result.savedEventSeq !== draft.savedEventSeq &&
    !result.text && !result.error && !result.attempt ? "saved" : "review";
}

export async function submitMessage(mission: Mission, task: Task | null, source?: Message, eligible?: () => boolean,
  assigned?: OfficeBinding | null): Promise<void> {
  const taskId = source ? source.target_task_id : task?.id ?? null;
  const key = messageScope(mission.id, taskId, source?.id ?? null);
  const draft = useDraftStore.getState().entries[key] ?? EMPTY;
  if (!draft.ready || draft.busy) return;
  if (task && !task.active_run_id && (!draft.attempt?.params || draft.attempt.unsent) && modelAssignmentPending(task.id)) return;
  // After a journal write fails, a remounted editor may have no catalog yet.
  // Keep the original selection for the fresh binding check below.
  const originalBinding = draft.attempt?.unsent ? draft.attempt.reviewedBinding : undefined;
  const reviewed = originalBinding ?? assigned;
  const recipient = draft.attempt?.unsent ? draft.attempt.recipient : instructionRecipient(task, mission, reviewed);
  if (task && !draft.attempt?.params && draft.recipient !== undefined && draft.recipient !== recipient) return;
  const latestTarget = () => {
    const store = useMissionStore.getState();
    const latestMission = store.missions[mission.id] ?? mission;
    const latestTask = taskId ? store.tasks[taskId] : null;
    // The review can be closed or switched to another message during the upload.
    // Recheck the original in the shared store even if its editor has unmounted.
    const original = source && store.messages[source.id];
    const sameRecipient = instructionRecipient(latestTask, latestMission, reviewed) === recipient;
    const allowed = source
      ? !!original && original.target_task_id === taskId && original.run_id === source.run_id &&
        sameRecipient &&
        original.body_ref.id === source.body_ref.id &&
        canReplaceInstruction(latestMission, original, latestTask ?? null, {
          decisionAnswer: !!selectDecisionByAnswerMessage(store, mission.id, source.id),
          replaced: selectMissionMessages(store, mission.id).some(message => message.supersedes_message_id === source.id),
        })
      : (!taskId || (!!latestTask && sameRecipient)) && messageTargetAcceptsInput(latestMission, latestTask ?? null);
    const changed = !source && !!latestTask && !sameRecipient && messageTargetAcceptsInput(latestMission, latestTask);
    const assigning = !!latestTask && !latestTask.active_run_id && modelAssignmentPending(latestTask.id);
    const runProblem = recipientRunProblem(latestTask, store.runs);
    return { mission: latestMission, changed, assigning, runProblem,
      allowed: !assigning && !runProblem && allowed && (!eligible || eligible()) };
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
  let committed: MutationResult | undefined;
  let stopWatching: (() => void) | undefined;
  try {
    const client = getMissionClient();
    if (!client) throw new Error(t("missions.sync.noClient"));
    const version = getMissionClientVersion();
    if (!attempt.params) {
      const reference = attempt.reference ?? await uploadTextArtifact(client, attempt.text, {
        missionId: mission.id, requestId: attempt.uploadId,
      });
      if (!current()) return;
      attempt = { ...attempt, reference };
      update({ attempt });
    }
    // Check the next model before another window can replay the journal entry.
    // An edit can keep both the binding ID and the mission revision unchanged.
    let edited = false;
    const newSend = !attempt.params || attempt.unsent;
    const pendingId = newSend && task && !task.active_run_id && teamBindingId(task, mission.role_bindings);
    if (pendingId && latestTarget().allowed) {
      stopWatching = subscribeBindingEdits(id => { if (id === pendingId) edited = true; });
      let fresh: Binding | undefined;
      try {
        const { bindings } = await client.bindingList();
        fresh = bindings.find(binding => binding.id === pendingId);
      } catch {
        // No receipt exists yet. Keep the uploaded body for a retry.
        if (!current()) return;
        attempt = { ...attempt, params: undefined, unsent: false };
        throw new Error(t("missions.composer.modelCheckFailed"));
      }
      if (!current()) return;
      // A failed journal write can outlive a catalog refresh. The persisted
      // recipient deliberately omits CLI paths and authentication references.
      if (!fresh?.enabled || edited || !matchesReviewedBinding(reviewed ?? undefined, fresh) ||
        (attempt.unsent && (!originalBinding || (assigned && assigned !== originalBinding && !matchesReviewedBinding(assigned, fresh)))) ||
        instructionRecipient(task, mission, fresh) !== recipient) {
        attempt = { ...attempt, params: undefined, unsent: false };
        if (!edited) notifyBindingEdited(client, pendingId);
        if (fresh && !fresh.enabled) throw new Error(t("missions.composer.modelDisabled"));
        throw new Error(t(fresh ? "missions.composer.modelChanged" : "missions.composer.modelMissing"));
      }
    }
    if (newSend) {
      const latest = latestTarget();
      if (!latest.allowed || version !== getMissionClientVersion()) {
        attempt = { ...attempt, params: undefined, unsent: false };
        if (version !== getMissionClientVersion()) throw new Error(t("missions.sync.noClient"));
        if (latest.assigning) throw new Error(t("missions.composer.assignmentInterrupted"));
        if (latest.runProblem) throw new Error(t("missions.composer.runInterrupted"));
        if (latest.changed) { update({ attempt }); return; }
        throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
      }
      if (!attempt.params) {
        attempt = {
          ...attempt, unsent: true, recipient, reviewedBinding: pendingId && assigned ? assigned : undefined,
          params: {
            request_id: newRequestId(), mission_id: mission.id, expected_revision: latest.mission.revision,
            target_task_id: taskId, body_ref: attempt.reference!,
            ...(source ? { supersedes_message_id: source.id } : {}),
          },
        };
        update({ attempt });
      }
    }
    // Replay existing requests unchanged. Only a new send can be withdrawn if
    // the assignment changed while the durable receipt was being reserved.
    await getMessageJournal().save(attempt.params!);
    if (!current()) return;
    const target = attempt.unsent ? latestTarget() : null;
    if (target && (!target.allowed || edited || version !== getMissionClientVersion())) {
      await getMessageJournal().forget(attempt.params!);
      attempt = { ...attempt, params: undefined, unsent: false };
      if (version !== getMissionClientVersion()) throw new Error(t("missions.sync.noClient"));
      if (target.assigning) throw new Error(t("missions.composer.assignmentInterrupted"));
      if (target.runProblem) throw new Error(t("missions.composer.runInterrupted"));
      if (edited) throw new Error(t("missions.composer.modelChanged"));
      if (target.changed) {
        update({ attempt });
        return;
      }
      throw new Error(t(source ? "missions.messageRecovery.changed" : "missions.composer.closed"));
    }
    // From this point a lost reply must be checked against the same request.
    if (attempt.unsent) attempt = { ...attempt, unsent: false, reviewedBinding: undefined };
    try {
      committed = await client.missionMessage(attempt.params!);
    } catch (cause) {
      if (!messageRequestRejected(cause)) throw cause;
      await getMessageJournal().forget(attempt.params!);
      void useMissionStore.getState().syncMission(mission.id);
      // Another window's rejected body must never inherit this draft's recipient.
      const retry = draft.deferredText
        ? { text: draft.deferredText, attempt: undefined, deferredText: undefined }
        : { attempt: attempt.reference ? { ...attempt, params: undefined } : undefined,
            recipient: taskId && attempt.reference ? draft.recipient ?? attempt.recipient ?? "" : undefined };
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
    const savedEventSeq = committed.event_seq;
    useDraftStore.setState(s => {
      if (!current()) return s;
      return { entries: { ...s.entries, [key]: { ...EMPTY, ready: true, text: draft.deferredText ?? "",
        recipient: draft.deferredText ? draft.recipient : undefined, edit: draft.deferredText ? draft.edit : undefined,
        savedEventSeq, savedBodyHash: source ? attempt.params!.body_ref.sha256 : undefined } } };
    });
    // A snapshot already in flight can predate the message even when the
    // change notification never arrives. Keep the receipt's event watermark.
    const store = useMissionStore.getState();
    if (version === getMissionClientVersion() && store.sync[mission.id]) {
      void syncMissionFromHint(mission.id, savedEventSeq);
    } else {
      void store.syncMission(mission.id);
    }
  } catch (cause) {
    if (cause instanceof PendingMessageConflict) {
      if (current()) await adoptPending(key, cause.pending, committed ? draft.deferredText : draft.text);
    } else update({ attempt, error: messageErrorText(cause) });
  } finally {
    stopWatching?.();
    update({ busy: false, operation: undefined });
    useDraftStore.setState(s => ({ receiptRevision: s.receiptRevision + 1 }));
  }
}

export function resetMessageDraftsForTests(): void {
  useDraftStore.setState({ entries: {} });
}
