import { expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { defaultSafety, validSafety, validDecision, safetyExplanation } from "./executionSafety";
import type { TFunc } from "../schedule/scheduleText";
import { maskReview, maskEntry } from "./auditMask";
import { mockSafety } from "../daemon/mockSafety";
import { captureDraft } from "./AutomationDraftReview";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";

it("차단된 초안은 목록 복원 후 적용 대상으로 열지 않고 정상 초안은 유지한다", () => {
  const policy = { base_url: "", model: "test", threshold: "always" as const, safety: { ...defaultSafety, low: "block" as const } };
  const safety = mockSafety("pwd", policy, false, [], false);
  expect(safety?.action).toBe("block");
  const target = { session_id: "s", reason_code: "cli-draft", phase: "paused", fires: 0,
    draft_id: "draft", draft_preview: "pwd" } as const;
  const rule = { rule_id: "r", rule_revision: "1", status: "paused", targets: [
    { ...target, safety }, { ...target, session_id: "other", draft_id: "other-draft" },
  ] } as AutomationRuleSnapshot;
  const restored = maskReview(rule);
  expect(captureDraft(restored, "s")).toBeNull();
  expect(restored.targets[0].reason_code).toBe("ai-policy-blocked");
  expect(restored.targets[0].draft_preview).toBeUndefined();
  expect(captureDraft(restored, "other")?.original).toBe("pwd");
});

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
