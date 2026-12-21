// Browser fixture. Production validation and authorization run in the daemon.
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationFieldIssue } from "../../generated/AutomationFieldIssue";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import type { AutomationFieldReport } from "../../generated/AutomationFieldReport";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { auditText } from "../automation/auditMask";
import { AUTOMATION_LIMITS, specFullAccess } from "../automation/automationSpec";
import { hasInvalidFieldControl, wireBytes as bytes } from "../automation/fieldReport";
import { mockSafety } from "./mockSafety";

export function mockFieldReport(spec: AutomationSpec, source: AutomationTargetState,
  req: AutomationFieldRequest, events: AutomationChangedPayload[]) {
  const original = source.pending_text!;
  const lines = original.split("\n").length > 32 ? [original] : original.split("\n");
  const undo = req.action === "undo";
  // 데몬(fields::prepare)은 Enter 전송 허용 여부를 규칙이 아니라 검토 대기 중인 작업에서 본다.
  const allowed = source.pending_submit ?? (spec.submit || specFullAccess(spec));
  const submit = undo ? allowed : req.submit;
  const choices = undo ? lines.map(() => ({ kind: "accept" as const })) : req.choices;
  if (choices.length !== lines.length) throw new Error("Invalid selection");
  const selected: string[] = [];
  const fields = choices.map(c => c.kind === "edit" ? "edited" : c.kind === "reject" ? "rejected" : "accepted");
  // 데몬 fields::check와 같은 순서 — 검토 본문은 목록·검토 응답 한 프레임에 실려야 하므로
  // 전송 상한을 넘는 글만 길이 오류로 거절한다(검토 없이 바로 치는 경로에는 상한이 없다).
  const check = (value: string, edited: boolean): AutomationFieldIssue | null => {
    if (bytes(value) > AUTOMATION_LIMITS.REVIEW_TEXT_MAX_BYTES) return "length";
    if (hasInvalidFieldControl(value, edited)) return "format";
    if (edited && !value.trim()) return "empty";
    if (auditText(value) === "[redacted]") return "sensitive";
    if ([spec.stop_phrase, spec.trigger.kind === "output" && spec.trigger.phrase]
      .some(p => p && value.toLowerCase().includes(p.toLowerCase()))) return "trigger";
    return null;
  };
  const rows = choices.map((c, i) => {
    const value = c.kind === "reject" ? "" : c.kind === "edit" ? c.text : lines[i]!;
    if (c.kind !== "reject") selected.push(value);
    return { bytes: bytes(value), confidence: 50, accepted: 0, misses: 0, issue: check(value, c.kind === "edit") };
  });
  const text = selected.join("\n");
  const safety = undo ? source.safety : mockSafety(text, spec.writer?.policy, submit, events, false);
  if (safety?.action === "auto") safety.action = "approve";
  const issue = rows.find(r => r.issue)?.issue ?? check(text, false) ?? (!text.trim() ? "empty"
    : submit && !allowed ? "submit" : safety && safety.action !== "approve" ? "policy" : null);
  const report: AutomationFieldReport = { rows, text: issue ? null : text, issue, submit, bytes: bytes(text),
    limit: AUTOMATION_LIMITS.REVIEW_TEXT_MAX_BYTES,
    confirmation: safety ? safety.reason !== "policy" : !!source.risk_confirmation_required };
  return { report, fields, safety };
}
