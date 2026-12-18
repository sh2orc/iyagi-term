import type { AutomationSafetyDecision as Decision } from "../../generated/AutomationSafetyDecision";
import type { AutomationSafetyPolicy as Policy } from "../../generated/AutomationSafetyPolicy";
import type { TFunc } from "../schedule/scheduleText";

export const levels = ["low", "medium", "high"] as const;
export const dispositions = ["approve", "preview", "block", "auto"] as const;
export const defaultSafety: Policy = { min_confidence: 80, low: "approve", medium: "approve", high: "approve" };

export function validSafety(p: Policy) {
  return Number.isInteger(p.min_confidence) && p.min_confidence >= 70 && p.min_confidence <= 95 &&
    levels.every(key => dispositions.includes(p[key]) && (key === "low" || p[key] !== "auto"));
}

export function validDecision(d: Decision) {
  return [...levels, "sensitive"].includes(d.risk) && dispositions.includes(d.action) &&
    ["policy", "sensitive", "high_risk", "low_confidence", "threshold", "duplicate", "interrupted"].includes(d.reason) &&
    [d.confidence, d.min_confidence, d.successes].every(n => Number.isSafeInteger(n) && n >= 0) &&
    d.confidence <= 100 && d.min_confidence >= 70 && d.min_confidence <= 95 &&
    (d.risk === "sensitive" || validNonSensitiveDecision(d));
}

// Mirror the daemon's decision order, including approvals restored after interrupted delivery.
function validNonSensitiveDecision(d: Decision) {
  if (d.action === "block" || d.action === "preview") return d.reason === "policy";
  const trusted = d.successes >= 2 && d.confidence >= d.min_confidence;
  if (d.action === "auto") return d.risk === "low" && d.reason === "policy" && trusted;
  if (d.reason === "interrupted") return true;
  if (d.risk === "high") return d.reason === "high_risk";
  if (d.reason === "duplicate" || d.reason === "threshold") return true;
  return d.reason === (trusted ? "policy" : "low_confidence");
}

export function policySummary(policy: Policy, t: TFunc) {
  if (!validSafety(policy)) return t("automation.ver.version_safety");
  return [t("automation.safe.limit", { n: policy.min_confidence }),
    ...levels.map(key => t(`automation.safe.${key}`) + " · " + t(`automation.safe.${policy[key]}`))].join(" / ");
}

export function safetyExplanation(d: Decision, t: TFunc) {
  if (!validDecision(d)) return t("automation.ver.version_safety");
  // FULL ACCESS로 보낸 민감 입력은 차단이 아니다 — 같은 문구를 쓰면 이력이 틀리게 보인다.
  if (d.risk === "sensitive") {
    return d.action === "auto" ? t("automation.reason.ai-sensitive.sent") : t("automation.reason.ai-sensitive");
  }
  return [t(`automation.safe.${d.risk}`), t(`automation.safe.${d.action}`),
    t("automation.safe.score", { actual: d.confidence, limit: d.min_confidence, count: d.successes }),
    t(`automation.safe.reason.${d.reason}`)].join(" · ");
}
