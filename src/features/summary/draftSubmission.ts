import { t } from "../../i18n";
import { firstPasteControl } from "../security/paste";
import type { SequenceValue } from "../terminal/sequence";

/** What a reviewed draft is sent through: `SessionPipeline.sendReviewedDraft`. */
export interface ReviewedDraftTarget {
  sendReviewedDraft(data: string, reviewedSeq: SequenceValue, beforeSend: () => boolean): Promise<boolean>;
}

// Reopening a terminal creates a new pipeline while the old RPC can still be pending.
// Keep one in-flight send per host and session across those views.
const pendingSessions = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeDraftSends(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isDraftSendPending(sessionKey: string): boolean {
  return pendingSessions.has(sessionKey);
}

// Check at the click and again at dispatch. A refresh can outlast a lost reply.
export function assertDraftSendAvailable(sessionKey: string): void {
  if (isDraftSendPending(sessionKey)) throw new Error(t("summary.sendPending"));
}

/** One line ending in Enter: a reviewed draft never runs part-way or as several commands. */
export function reviewedDraftSubmission(text: string): string {
  return `${text.replace(/[\r\n\t\u2028\u2029]+/g, " ").trimEnd()}\r`;
}

export const REVIEWED_DRAFT_MAX_BYTES = 4096;

// Use the exact wire payload for both the editor and the final dispatch check.
export function inspectReviewedDraft(text: string) {
  // Check before trimEnd can hide a trailing control character.
  const paste = firstPasteControl(text);
  const other = /[\u0080-\u009f\p{Bidi_Control}]/u.exec(text);
  const control = !paste || (other && other.index < paste.index) ? other : paste;
  if (control) {
    return { error: "summary.draftControlChars", start: control.index, end: control.index + control[0].length } as const;
  }
  const data = reviewedDraftSubmission(text);
  if (data === "\r") return { error: "summary.draftEmpty" } as const;
  const remainingBytes = REVIEWED_DRAFT_MAX_BYTES - new TextEncoder().encode(data).length;
  if (remainingBytes < 0) return { error: "summary.draftTooLong", excess: -remainingBytes } as const;
  return { error: null, data, remainingBytes } as const;
}

/**
 * Send a person's reviewed draft through `summary.draft_send` only — never
 * `session.input`, never retried. Throws a person-facing Error when it was not
 * sent, or when the outcome is unknown (then the draft is kept and the person
 * checks the terminal before sending again).
 */
export async function submitReviewedDraft(
  target: ReviewedDraftTarget,
  text: string,
  reviewedSeq: SequenceValue,
  beforeSend: () => boolean,
  sessionKey: string,
): Promise<void> {
  const draft = inspectReviewedDraft(text);
  if (draft.error) throw new Error(t(draft.error));
  assertDraftSendAvailable(sessionKey);
  pendingSessions.add(sessionKey);
  let sent: boolean;
  try {
    listeners.forEach(listener => listener());
    sent = await target.sendReviewedDraft(draft.data, reviewedSeq, beforeSend);
  } catch (error) {
    throw new Error(draftSendFailure(error));
  } finally {
    pendingSessions.delete(sessionKey);
    listeners.forEach(listener => listener());
  }
  if (!sent) throw new Error(t(beforeSend() ? "summary.sendNotReady" : "summary.stale"));
}

/**
 * A bridge deadline can expire after the daemon wrote the draft. Treat it
 * like a lost reply so the person checks the terminal before sending again.
 */
export function draftSendFailure(error: unknown): string {
  const { code, details, message } = (error ?? {}) as { code?: unknown; details?: { reason_code?: unknown }; message?: unknown };
  switch (code) {
    case "INVALID_STATE":
      if (details?.reason_code === "DRAFT_HISTORY_FULL") return t("summary.sendHistoryFull");
      // begin_input(dispatch.rs)이 가드 일시정지 중에 내는 사유 — session.input과 같은 코드다.
      // 재개해야 다시 보낼 수 있으므로 일반 "보낼 수 없음"과 구분한다.
      if (details?.reason_code === "GUARD_SUSPENDED") return t("summary.sendSuspended");
      return t(details?.reason_code === "OUTPUT_CHANGED" ? "summary.sendOutputChanged" : "summary.sendNotReady");
    case "NOT_INPUT_OWNER":
    case "STALE_EPOCH":
      return t("summary.sendNotOwner");
    case "BUSY":
      // Older bridges reported the same timeout without a reason code.
      if (details?.reason_code === "rpc_deadline" || message === "rpc timed out") {
        return t("summary.sendUnknown");
      }
      return t("summary.sendBusy");
    case "CAPABILITY_UNAVAILABLE":
    case "METHOD_NOT_FOUND":
    case "PROTOCOL_MISMATCH":
      return t("summary.safeSendUnavailable");
    case "INVALID_ARGUMENT":
      // Old daemons answer an unknown method this way; nothing ran.
      return t(typeof message === "string" && message.startsWith("unknown method ")
        ? "summary.safeSendUnavailable" : "summary.sendNotReady");
    default:
      return t("summary.sendUnknown");
  }
}
