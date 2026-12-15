import { t } from "../../i18n";
import type { SequenceValue } from "../terminal/sequence";

/** What a reviewed draft is sent through: `SessionPipeline.sendReviewedDraft`. */
export interface ReviewedDraftTarget {
  sendReviewedDraft(data: string, reviewedSeq: SequenceValue, beforeSend: () => boolean): Promise<boolean>;
}

/** One line ending in Enter: a reviewed draft never runs part-way or as several commands. */
export function reviewedDraftSubmission(text: string): string {
  return `${text.replace(/[\r\n\t]+/g, " ").trimEnd()}\r`;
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
): Promise<void> {
  const data = reviewedDraftSubmission(text);
  if (data === "\r") throw new Error(t("summary.draftEmpty"));
  if (new TextEncoder().encode(data).length > 4096) throw new Error(t("summary.draftTooLong"));
  let sent: boolean;
  try {
    sent = await target.sendReviewedDraft(data, reviewedSeq, beforeSend);
  } catch (error) {
    throw new Error(draftSendFailure(error));
  }
  if (!sent) throw new Error(t(beforeSend() ? "summary.sendNotReady" : "summary.stale"));
}

/**
 * Every daemon answer except INPUT_OUTCOME_UNKNOWN and a lost connection means
 * nothing was written. Unrecognized failures count as unknown: claiming
 * "not sent" for a write that happened would invite a duplicate.
 */
export function draftSendFailure(error: unknown): string {
  const { code, details, message } = (error ?? {}) as { code?: unknown; details?: { reason_code?: unknown }; message?: unknown };
  switch (code) {
    case "INVALID_STATE":
      return t(details?.reason_code === "OUTPUT_CHANGED" ? "summary.sendOutputChanged" : "summary.sendNotReady");
    case "NOT_INPUT_OWNER":
    case "STALE_EPOCH":
      return t("summary.sendNotOwner");
    case "BUSY":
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
