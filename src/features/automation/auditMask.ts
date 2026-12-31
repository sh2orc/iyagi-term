import type { AutomationRule } from "../../generated/AutomationRule";
import { validDecision } from "./executionSafety";
import type { AutomationFeedback } from "../../generated/AutomationFeedback";
import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";

export const feedbackOptions = ["wrong_context", "already_done", "duplicate", "unsafe"] as const satisfies readonly AutomationFeedback[];

// Older daemons can still provide unmasked list entries. Scrub before rendering,
// including fields used by tooltips and filter options.
import { auditText } from "../../store/metadata";
export { auditText };

// 목표 전체가 가림 표시로 대체된 경우만 구분한다. 본문에서 표시를 언급한 경우는 제외한다.
export function isRedactedGoal(goal?: string): boolean {
  return goal?.trim() === "[redacted]";
}

// The daemon's fixed keychain-failure sentences (writer.rs `key_read_failed`) say "API key" and
// "credential" as plain words and carry no value. Only an exact match is kept, so the screen can
// name the cause instead of showing "[redacted]".
const KEY_STORE_FAILURE = /^(?:the saved API key could not be read from the OS credential store|the OS credential store is unavailable, so the API key cannot be saved or read) \(credential_[a-z]+(?: -?\d+)?\)$/;
// The reason inside the daemon's "asked to wait" sentence is written by the model, and it often names what is
// missing ("needs the database password"). When it trips the mask, only the reason is hidden: the fixed words
// around it tell the user the AI is waiting for them, and carry nothing of the model's text.
const HOLD = /^(the AI asked to wait for the user \()(.+)(\) — asking again later)$/;

/** What a failure detail may show: itself, the hold sentence with its reason hidden, or "[redacted]". */
export function detailText(value: string): string {
  const sentence = value.trim();
  if (KEY_STORE_FAILURE.test(sentence)) return value;
  const hold = HOLD.exec(sentence);
  return hold && auditText(hold[2]) === "[redacted]" ? `${hold[1]}[redacted]${hold[3]}` : auditText(value);
}

export function maskEntry(entry: Entry): Entry {
  if (entry.audit && ((entry.audit.feedback != null && !feedbackOptions.some(reason => reason === entry.audit?.feedback))
    || (entry.audit.duplicate != null && typeof entry.audit.duplicate !== "boolean"))) {
    entry = { ...entry, audit: { ...entry.audit, feedback: undefined, duplicate: undefined } };
  }
  const fields = entry.audit?.fields;
  if (entry.audit && fields != null && (!Array.isArray(fields) || fields.length > 32 ||
    fields.some(value => !["accepted", "edited", "rejected"].includes(value)))) {
    entry = { ...entry, audit: { ...entry.audit, fields: undefined } };
  }
  const hidden = entry.reason_code === "ai-sensitive" || entry.audit?.safety?.risk === "sensitive"
    || entry.audit?.safety?.action === "block";
  if (entry.audit?.safety && !validDecision(entry.audit.safety)) {
    entry = { ...entry, audit: { ...entry.audit, safety: undefined } };
  }
  if (hidden) entry = { ...entry, text: null, detail: null };
  const mask = (value?: string | null, read = auditText) => value && (entry.reason_code === "secret-prompt" ? "[redacted]" : read(value));
  const name = mask(entry.name), text = mask(entry.text), detail = mask(entry.detail, detailText);
  return name === entry.name && text === entry.text && detail === entry.detail ? entry : { ...entry, name, text, detail };
}

// A legacy daemon can return a raw pending value. Never offer blind approval.
export function maskReview(rule: AutomationRule): AutomationRule {
  if (!rule.targets?.length) return rule;
  let changed = false;
  const targets = rule.targets.map(target => {
    if ((target.pending_text != null || target.draft_preview != null) && (
        (target.pending_text != null && auditText(target.pending_text) === "[redacted]") ||
        (target.draft_preview != null && auditText(target.draft_preview) === "[redacted]") ||
        target.safety?.risk === "sensitive" || target.safety?.action === "block" ||
        (target.safety && !validDecision(target.safety)))) {
      changed = true;
      const policyBlocked = target.draft_preview != null && target.safety?.action === "block"
        && target.safety.risk !== "sensitive" && validDecision(target.safety);
      return { ...target, pending_text: null, draft_preview: undefined, review_id: null, review_status: null,
        reason_code: policyBlocked ? "ai-policy-blocked" : "ai-sensitive", detail: null, safety: undefined };
    }
    // The provider's explanation can mention a key without including a value.
    // Inspect the remaining diagnostic as well, including any trailing fields.
    const detail = target.detail?.replace(/invalid api key provided for this organization/gi, "");
    const shown = detail ? detailText(detail) : detail;
    if (shown === detail) return target;
    changed = true;
    return { ...target, detail: shown };
  });
  return changed ? { ...rule, targets } : rule;
}
