import { expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { defaultSafety, validSafety, validDecision, safetyExplanation } from "./executionSafety";
import type { TFunc } from "../schedule/scheduleText";
import { maskReview, maskEntry } from "./auditMask";
import { mockSafety } from "../daemon/mockSafety";

it("rejects unsafe auto settings and fractional scores", () => {
  expect(validSafety({ ...defaultSafety, low: "auto", min_confidence: 70 })).toBe(true);
  for (const min_confidence of [69, 95.5, 96, NaN]) expect(validSafety({ ...defaultSafety, min_confidence })).toBe(false);
  expect(validSafety({ ...defaultSafety, high: "auto" })).toBe(false);
  expect(validSafety({ ...defaultSafety, medium: "auto" })).toBe(false);
});

it("hides legacy sensitive reviews, including the credential, and blocked audit text", () => {
  const rule = { targets: [{ pending_text: "token=private", review_id: "write-id", detail: "secret" }] } as AutomationRule;
  expect(JSON.stringify(maskReview(rule))).not.toMatch(/private|write-id/);
  const safety = mockSafety("password=value", undefined, false, [], false)!;
  expect(safety.action).toBe("block");
  expect(validDecision(safety)).toBe(true);
  expect(validDecision({ ...safety, confidence: -1 })).toBe(false);
  const masked = maskEntry({ rule_id: "a", change: "paused", at_ms: 1, text: "private", detail: "private",
    audit: { submit: false, trigger: "manual", proposal_id: "a", safety } });
  expect(JSON.stringify(masked)).not.toContain("private");
});

it("tells a sensitive input that FULL ACCESS delivered apart from one it blocked", () => {
  const t: TFunc = key => key;
  const blocked = mockSafety("password=value", undefined, false, [], false)!;
  expect(blocked.action).toBe("block");
  expect(safetyExplanation(blocked, t)).toBe("automation.reason.ai-sensitive");
  expect(safetyExplanation({ ...blocked, action: "auto" }, t)).toBe("automation.reason.ai-sensitive.sent");
});

it("keeps credential-free authentication guidance while hiding any appended value", () => {
  const message = "HTTP 401 Unauthorized: invalid api key provided for this organization";
  const rule = { targets: [{detail: message}, {detail: message + " token=hidden"}] } as AutomationRule;
  const masked = maskReview(rule);
  expect(masked.targets[0].detail).toBe(message);
  expect(masked.targets[1].detail).toBe("[redacted]");
});
