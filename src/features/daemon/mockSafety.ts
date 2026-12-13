// Browser fixtures only. Production decisions come from the daemon.
import type { AutomationChangedPayload as Event } from "../../generated/AutomationChangedPayload";
import type { AutomationPolicy } from "../../generated/AutomationPolicy";
import type { AutomationSafetyDecision as Decision } from "../../generated/AutomationSafetyDecision";
import { auditText } from "../automation/auditMask";
import { defaultSafety, validSafety } from "../automation/executionSafety";

export function mockSafety(text: string, policy: AutomationPolicy | null | undefined, submit: boolean,
  samples: Event[], duplicate: boolean): Decision | undefined {
  const risk = auditText(text) === "[redacted]" ? "sensitive"
    : ["pwd", "git status", "git status --short", "git diff --stat", "git diff --name-only"].includes(text) ? "low"
    : /[\r\n;|&<>$`]|\b(?:rm|deploy|delete|push|sudo|reset|drop|truncate|curl|wget)\b|삭제|배포|결제|초기화/i.test(text) ? "high" : "medium";
  if (!policy?.safety && risk !== "high" && risk !== "sensitive") return;
  const p = policy?.safety ?? defaultSafety;
  const ids = new Set<string>(), sent = new Set<string>(), failed = new Set<string>();
  for (const e of [...samples].reverse()) {
    if (e.audit?.submit !== submit || e.text !== text) continue;
    const id = e.audit.proposal_id;
    if (e.reason_code === "approved") ids.add(id);
    if (e.change === "fired" && ids.has(id)) sent.add(id);
    if (e.change === "failed" || e.reason_code === "rejected") failed.add(id);
  }
  const successes = sent.size;
  const confidence = Math.floor(100 * (successes + 1) / (successes + failed.size + 2));
  const result = (action: Decision["action"], reason: Decision["reason"]): Decision =>
    ({ action, reason, risk, successes, confidence, min_confidence: p.min_confidence });
  if (risk === "sensitive") return result("block", "sensitive");
  if (!validSafety(p) || p[risk] === "block") return result("block", "policy");
  if (p[risk] === "preview") return result("preview", "policy");
  if (risk === "high") return result("approve", "high_risk");
  if (duplicate) return result("approve", "duplicate");
  if (policy?.threshold === "always" || (policy?.threshold === "submit" && submit)) return result("approve", "threshold");
  if (successes < 2 || confidence < p.min_confidence) return result("approve", "low_confidence");
  return result(p[risk], "policy");
}
