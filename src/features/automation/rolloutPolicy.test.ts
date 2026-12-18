import { expect, it } from "vitest";
import type { AutomationRolloutDecision } from "../../generated/AutomationRolloutDecision";
import { defaultPolicy, safeDecision, validPolicy } from "./rolloutPolicy";

it("accepts inclusive rollout boundaries and rejects missing or fractional thresholds", () => {
  expect(validPolicy(defaultPolicy)).toBe(true);
  expect(validPolicy({ ...defaultPolicy, min_samples: 1, max_error_pct: 0 })).toBe(true);
  expect(validPolicy({ ...defaultPolicy, min_samples: 1000, max_approval_drop_pp: 100 })).toBe(true);
  for (const patch of [
    { min_samples: 0 }, { min_samples: 1001 }, { min_approval_pct: 101 },
    { max_error_increase_pp: -1 }, { max_rejection_pct: 1.5 }, { max_rejection_increase_pp: NaN },
  ]) expect(validPolicy({ ...defaultPolicy, ...patch })).toBe(false);
  expect(validPolicy({} as typeof defaultPolicy)).toBe(false);
});

it("only exposes typed decision codes, valid dates and numeric cohort counts", () => {
  const row = { version: 1, approved: 1, rejected: 0, errors: 0, executed: 1 };
  const d: AutomationRolloutDecision = {
    candidate: { ...row, version: 2 }, control: row, policy: defaultPolicy, observe_seconds: 30,
    max_errors: 2, max_rejections: 2, elapsed_seconds: 31, reason: "samples", phase: "observing", at_ms: 1000,
  };
  expect(safeDecision(d)).toBe(true);
  expect(safeDecision({ ...d, observe_seconds: 1, max_errors: 1, max_rejections: 1 })).toBe(true);
  expect(safeDecision({ ...d, observe_seconds: 86400, max_errors: 20, max_rejections: 20 })).toBe(true);
  for (const patch of [
    { observe_seconds: 0 }, { observe_seconds: 86401 },
    { max_errors: 0 }, { max_errors: 21 },
    { max_rejections: 0 }, { max_rejections: 21 },
  ]) expect.soft(safeDecision({ ...d, ...patch }), JSON.stringify(patch)).toBe(false);
  for (const patch of [
    { reason: "token=private" }, { phase: "unknown" }, { control: null },
    { candidate: { ...row, errors: "private" } }, { at_ms: Number.MAX_SAFE_INTEGER },
  ]) expect(safeDecision({ ...d, ...patch } as AutomationRolloutDecision)).toBe(false);
});
