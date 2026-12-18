import type { AutomationRolloutPolicy as Policy } from "../../generated/AutomationRolloutPolicy";
import type { AutomationRolloutDecision as Decision } from "../../generated/AutomationRolloutDecision";

export const defaultPolicy: Policy = {
  min_samples: 10, min_approval_pct: 90, max_error_pct: 5, max_rejection_pct: 10,
  max_approval_drop_pp: 5, max_error_increase_pp: 3, max_rejection_increase_pp: 5,
};
export const fields = Object.keys(defaultPolicy) as (keyof Policy)[];
export const bounds = (key: keyof Policy) => key === "min_samples" ? { min: 1, max: 1000 } : { min: 0, max: 100 };

export function validField(key: keyof Policy, value: number) {
  return Number.isInteger(value) && value >= bounds(key).min && value <= bounds(key).max;
}

export function validPolicy(policy: Policy) {
  return fields.every(key => validField(key, policy[key]));
}

const reasons: ReadonlySet<Decision["reason"]> = new Set([
  "observing", "samples", "outcomes", "pending", "paused", "retry", "passed",
  "approval", "error", "rejection", "control_approval", "control_error",
  "control_rejection", "errors", "rejections", "manual", "restart",
]);

// Never interpolate untrusted RPC strings into a translation key or metric.
export function safeDecision(d: Decision) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return reasons.has(d.reason) && ["observing", "stopped", "promoted", "rolled_back"].includes(d.phase)
    && !!d.policy && validPolicy(d.policy) && count(d.at_ms) && d.at_ms <= 8640000000000000
    && count(d.elapsed_seconds)
    // Match the daemon's rollout plan limits (versions/rollout.rs).
    && count(d.observe_seconds) && d.observe_seconds >= 1 && d.observe_seconds <= 86400
    && [d.max_errors, d.max_rejections].every(n => count(n) && n >= 1 && n <= 20)
    && [d.candidate, d.control].every(row => row &&
      [row.version, row.approved, row.rejected, row.errors, row.executed].every(count));
}
