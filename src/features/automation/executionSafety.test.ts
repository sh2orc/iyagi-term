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

it("keeps the daemon's keychain-failure sentence, and still hides anything that is not exactly it", () => {
  const sentence = "the saved API key could not be read from the OS credential store (credential_denied -25293)";
  const unavailable = "the OS credential store is unavailable, so the API key cannot be saved or read (credential_unavailable)";
  const forged = ["token=hidden " + sentence, sentence + " token=hidden", sentence.replace("(credential", "sk-live-12345678 (credential"),
    "the API key is hidden (credential_denied -25293)"];
  const masked = maskReview({ targets: [sentence, unavailable, ...forged].map(detail => ({ detail })) } as AutomationRule);
  expect(masked.targets.map(target => target.detail)).toEqual([sentence, unavailable, ...forged.map(() => "[redacted]")]);

  const entry = { rule_id: "r", change: "failed", at_ms: 1, reason_code: "ai-error", name: "driver", detail: sentence } as const;
  expect(maskEntry(entry).detail).toBe(sentence);
  expect(maskEntry({ ...entry, detail: forged[1] }).detail).toBe("[redacted]");
  // A secret prompt hides every field, whatever the sentence says.
  expect(maskEntry({ ...entry, reason_code: "secret-prompt" }).detail).toBe("[redacted]");
});

it("hides only the reason in the daemon's asked-to-wait sentence, never the fact that the AI is waiting", () => {
  const hold = (reason: string) => `the AI asked to wait for the user (${reason}) — asking again later`;
  // What the daemon sends when the agent lacks a password: prose, no value in it.
  const needsPassword = "The agent needs the production database password to run the migration";
  const hidden = hold("[redacted]");
  const shown = [hold("Which database should I migrate?")];
  const reasonHidden = [hold(needsPassword), hold("password=hunter2"), hold("the password for admin is hunter2"),
    hold("run it with ghp_0123456789abcdef"), hold(`done) — asking again later token=hidden (${needsPassword}`)];
  // Anything outside the fixed words is not the daemon's sentence: the whole line stays hidden.
  const allHidden = [needsPassword, `${hold(needsPassword)} token=hidden`, `token=hidden ${hold(needsPassword)}`,
    `the AI asked to wait for the user (${needsPassword})`];
  const masked = maskReview({ targets: [...shown, ...reasonHidden, ...allHidden].map(detail => ({ detail })) } as AutomationRule);
  expect(masked.targets.map(target => target.detail))
    .toEqual([...shown, ...reasonHidden.map(() => hidden), ...allHidden.map(() => "[redacted]")]);

  const entry = { rule_id: "r", change: "failed", at_ms: 1, reason_code: "ai-error", name: "driver", detail: hold(needsPassword) } as const;
  expect(maskEntry(entry).detail).toBe(hidden);
  expect(maskEntry({ ...entry, detail: shown[0] }).detail).toBe(shown[0]);
  expect(maskEntry({ ...entry, detail: allHidden[1] }).detail).toBe("[redacted]");
  expect(maskEntry({ ...entry, reason_code: "secret-prompt" }).detail).toBe("[redacted]");
  // Text the daemon already hid, and rules that need no masking, keep their identity.
  const untouched = { targets: [{ detail: "[redacted]" }, { detail: shown[0] }] } as AutomationRule;
  expect(maskReview(untouched)).toBe(untouched);
});
