import { expect, it } from "vitest";
import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";
import { mockQuality } from "../daemon/mockQuality";

it("counts a suppressed AI proposal once per session even when its hold is reported twice", () => {
  const held: Entry = {
    rule_id: "rule", session_id: "s1", change: "held", reason_code: "ai-duplicate", at_ms: 4,
    audit: { proposal_id: "held", submit: true, trigger: "manual" },
  };
  const audit = { proposal_id: "sent", submit: true, trigger: "manual" };
  const rows = mockQuality([
    { ...held, session_id: "s2", at_ms: 6 },
    { ...held, at_ms: 5 },
    held,
    { ...held, audit, change: "fired", reason_code: null, at_ms: 3 },
    { ...held, audit, change: "updated", reason_code: "approved", at_ms: 2 },
    { ...held, audit, change: "paused", reason_code: "ai-approval", at_ms: 1 },
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ proposed: 1, delivered: 1, duplicates: 2, suppressed: 2, score: 40 });
});

it("ranks rules using unique decisions, confirmed attempts and reported false positives", () => {
  const events: Entry[] = [];
  function record(rule: string, id: string, ...steps: string[]) {
    for (const step of steps) events.unshift({
      at_ms: events.length, rule_id: rule, session_id: "s", reason_code: step,
      change: step === "ai-approval" ? "paused" : step === "ai-duplicate" ? "held"
        : step === "failed" || step === "fired" ? step : "updated",
      text: "private", audit: { proposal_id: id, submit: true, trigger: "manual",
        feedback: step === "rejected" ? "duplicate" : undefined },
    });
  }
  record("a", "p", "ai-approval", "approved", "failed", "approved", "fired", "fired");
  record("a", "q", "ai-approval", "rejected");
  record("a", "held", "ai-duplicate");
  record("a", "expired", "approved", "fired");
  record("b", "p", "ai-approval", "approved", "fired");
  record("c", "p", "ai-approval", "approved");
  const rows = mockQuality(events);
  expect(rows.map(row => row.rule_id)).toEqual(["b", "a", "c"]);
  expect(rows[1]).toMatchObject({ proposed: 2, approved: 1, rejected: 1, sent: 1, failed: 1, duplicate_reports: 1,
    approval_rate: 50, rejection_rate: 50, failure_rate: 50, false_positive_rate: 50, suppressed: 1, score: 29 });
  expect(rows[2]).toMatchObject({ unresolved: 1, score: null, failure_rate: null });
  expect(JSON.stringify(rows)).not.toContain("private");
});
