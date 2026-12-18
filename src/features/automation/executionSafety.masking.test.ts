import { expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSafetyDecision as Decision } from "../../generated/AutomationSafetyDecision";
import { maskReview } from "./auditMask";
import { validDecision } from "./executionSafety";

const baseline: Decision = {
  risk: "low", action: "auto", reason: "policy", successes: 2, confidence: 75, min_confidence: 75,
};

function review(safety: Decision) {
  return { targets: [{ session_id: "s", phase: "paused", fires: 0, pending_text: "pwd",
    review_id: "review", review_status: "pending", safety }] } as AutomationRule;
}

const invalid: Decision[] = [
  { ...baseline, risk: "high" },
  { ...baseline, risk: "medium" },
  { ...baseline, min_confidence: 76 },
  { ...baseline, successes: 1 },
  { ...baseline, reason: "threshold" },
  { ...baseline, action: "approve", risk: "high" },
  { ...baseline, action: "approve", reason: "sensitive" },
  { ...baseline, action: "approve", reason: "low_confidence" },
  { ...baseline, action: "approve", confidence: 60 },
  { ...baseline, action: "preview", reason: "duplicate" },
];

it.each(invalid)("masks inconsistent review decisions %#", safety => {
  const target = maskReview(review(safety)).targets[0];
  expect(target).toMatchObject({ pending_text: null, review_id: null, review_status: null });
  expect(target.safety).toBeUndefined();
});

it("preserves valid approvals and recognizes automatic delivery at the confidence boundary", () => {
  expect(validDecision(baseline)).toBe(true);
  const approval: Decision = { ...baseline, action: "approve" };
  const allowed: Decision[] = [
    approval, { ...approval, risk: "medium" }, { ...approval, risk: "high", reason: "high_risk" },
    { ...approval, reason: "low_confidence", confidence: 60 }, { ...approval, reason: "interrupted" },
    { ...approval, reason: "duplicate" }, { ...approval, reason: "threshold" }, { ...approval, action: "preview" },
  ];
  for (const safety of allowed) {
    const rule = review(safety);
    expect(maskReview(rule)).toBe(rule);
  }
});

it("recognizes FULL ACCESS delivery while masking sensitive text", () => {
  const sensitive: Decision = { ...baseline, risk: "sensitive", reason: "sensitive", successes: 0, confidence: 50 };
  expect(validDecision(sensitive)).toBe(true);
  expect(maskReview(review(sensitive)).targets[0].pending_text).toBeNull();
});
