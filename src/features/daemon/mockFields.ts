// Browser fixture. Production validation and authorization run in the daemon.
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationFieldIssue } from "../../generated/AutomationFieldIssue";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import type { AutomationFieldReport } from "../../generated/AutomationFieldReport";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { auditText } from "../automation/auditMask";
import { mockSafety } from "./mockSafety";

const bytes = (text: string) => new TextEncoder().encode(text).length;

export function mockFieldReport(spec: AutomationSpec, source: AutomationTargetState,
  req: AutomationFieldRequest, events: AutomationChangedPayload[]) {
  const original = source.pending_text!;
  const lines = original.split("\n").length > 32 ? [original] : original.split("\n");
  const undo = req.action === "undo";
  const submit = undo ? spec.submit : req.submit;
  const choices = undo ? lines.map(() => ({ kind: "accept" as const })) : req.choices;
  if (choices.length !== lines.length) throw new Error("Invalid selection");
  const selected: string[] = [];
  const fields = choices.map(c => c.kind === "edit" ? "edited" : c.kind === "reject" ? "rejected" : "accepted");
  const check = (value: string): AutomationFieldIssue | null => {
    if (bytes(value) > 4000) return "length";
    if (auditText(value) === "[redacted]") return "sensitive";
    if ([spec.stop_phrase, spec.trigger.kind === "output" && spec.trigger.phrase]
      .some(p => p && value.toLowerCase().includes(p.toLowerCase()))) return "trigger";
    return null;
  };
  const rows = choices.map((c, i) => {
    const value = c.kind === "reject" ? "" : c.kind === "edit" ? c.text : lines[i]!;
    if (c.kind !== "reject") selected.push(value);
    const issue: AutomationFieldIssue | null = c.kind === "edit" && !value.trim() ? "empty"
      // eslint-disable-next-line no-control-regex -- Reject control bytes in edited values.
      : c.kind === "edit" && /[\x00-\x1f\x7f]/.test(value) ? "format" : check(value);
    return { bytes: bytes(value), confidence: 50, accepted: 0, misses: 0, issue };
  });
  const text = selected.join("\n");
  const safety = undo ? source.safety : mockSafety(text, spec.writer?.policy, submit, events, false);
  if (safety?.action === "auto") safety.action = "approve";
  const issue = rows.find(r => r.issue)?.issue ?? check(text) ?? (!text.trim() ? "empty"
    : submit && !spec.submit ? "submit" : safety && safety.action !== "approve" ? "policy" : null);
  const report: AutomationFieldReport = { rows, text: issue ? null : text, issue, submit, bytes: bytes(text), limit: 4000,
    confirmation: safety ? safety.reason !== "policy" : !!source.risk_confirmation_required };
  return { report, fields, safety };
}
