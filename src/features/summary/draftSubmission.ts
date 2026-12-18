import { t } from "../../i18n";
import { sanitizePasteText } from "../security/paste";
import type { SequenceValue } from "../terminal/sequence";

/** What a reviewed draft is sent through: `SessionPipeline.sendReviewedDraft`. */
export interface ReviewedDraftTarget {
  sendReviewedDraft(data: string, reviewedSeq: SequenceValue, beforeSend: () => boolean): Promise<boolean>;
}

// Reopening a terminal creates a new pipeline while the old RPC can still be pending.
// Keep one in-flight send per host and session across those views.
const pendingSessions = new Set<string>();

// Check at the click and again at dispatch. A refresh can outlast a lost reply.
export function assertDraftSendAvailable(sessionKey: string): void {
  if (pendingSessions.has(sessionKey)) throw new Error(t("summary.sendPending"));
}

/** One line ending in Enter: a reviewed draft never runs part-way or as several commands. */
export function reviewedDraftSubmission(text: string): string {
  return `${text.replace(/[\r\n\t\u2028\u2029]+/g, " ").trimEnd()}\r`;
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
  // Check the original edit before trimEnd can hide a trailing control character.
  // Ordinary paste preserves C1 and bidi controls. The latter can reorder the text shown for review.
  if (sanitizePasteText(text) !== text || /[\u0080-\u009f\p{Bidi_Control}]/u.test(text)) {
    throw new Error(t("summary.draftControlChars"));
  }
  const data = reviewedDraftSubmission(text);
  if (data === "\r") throw new Error(t("summary.draftEmpty"));
  if (new TextEncoder().encode(data).length > 4096) throw new Error(t("summary.draftTooLong"));
  assertDraftSendAvailable(sessionKey);
  pendingSessions.add(sessionKey);
  let sent: boolean;
  try {
    sent = await target.sendReviewedDraft(data, reviewedSeq, beforeSend);
  } catch (error) {
    throw new Error(draftSendFailure(error));
  } finally {
    pendingSessions.delete(sessionKey);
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
