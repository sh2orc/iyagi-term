import { describe, expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { drivingRule } from "./handoffRule";

function rule(id: string, patch: Record<string, unknown> = {}): AutomationRule {
  return {
    rule_id: id, status: "active", spec: { name: id, writer: { goal: "ship" } },
    targets: [{ session_id: "s-1", phase: "watching", fires: 0 }],
    ...patch,
  } as unknown as AutomationRule;
}

describe("drivingRule", () => {
  it("finds the one active AI rule whose target on this terminal is not done", () => {
    const ai = rule("ai");
    const text = rule("text", { spec: { name: "text" } });
    const otherTerminal = rule("other", { targets: [{ session_id: "s-2", phase: "watching", fires: 0 }] });
    expect(drivingRule([text, otherTerminal, ai], "s-1")).toBe(ai);
  });

  it("answers nothing when no AI rule drives the terminal", () => {
    expect(drivingRule([], "s-1")).toBeUndefined();
    expect(drivingRule([rule("text", { spec: { name: "text" } })], "s-1")).toBeUndefined();
    expect(drivingRule([rule("paused", { status: "paused" })], "s-1")).toBeUndefined();
    expect(drivingRule([rule("ended", { status: "ended" })], "s-1")).toBeUndefined();
    expect(drivingRule([rule("other", { targets: [{ session_id: "s-2", phase: "watching", fires: 0 }] })], "s-1")).toBeUndefined();
    // A terminal the rule already gave up on (it ended) is not driven any more.
    const exited = rule("exited", { targets: [{ session_id: "s-1", phase: "done", fires: 2, reason_code: "session-exited" }] });
    expect(drivingRule([exited], "s-1")).toBeUndefined();
  });

  it("does not choose between two rules driving the same terminal", () => {
    expect(drivingRule([rule("a"), rule("b")], "s-1")).toBeUndefined();
  });

  it("keeps a held target (CLI quota) under its rule", () => {
    const held = rule("held", { targets: [{ session_id: "s-1", phase: "held", fires: 5, reason_code: "cli-quota" }] });
    expect(drivingRule([held], "s-1")).toBe(held);
  });
});
