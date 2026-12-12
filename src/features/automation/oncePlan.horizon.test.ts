import { expect, it } from "vitest";
import { MAX_HORIZON_MS, fromLocalInputValue, toLocalInputValue } from "../schedule/scheduleText";
import { defaultForm, oncePlan, type LiveTerminal } from "./automationForm";

it("rejects an out-of-range one-time command before sending it to multiple terminals", () => {
  const now = new Date(2026, 0, 15, 12, 0, 0).getTime();
  const targets: LiveTerminal[] = ["a", "b"].map((id) => ({
    leafId: id, sessionId: `session-${id}`, tabId: id, tabName: id, title: id, agent: null, cwd: null,
  }));
  const form = { ...defaultForm(targets[0], now), trigger: "once" as const,
    targetKind: "all" as const, text: "cargo test" };
  const atLimit = toLocalInputValue(now + MAX_HORIZON_MS);
  const tooFar = toLocalInputValue(now + MAX_HORIZON_MS + 1_000);
  expect(fromLocalInputValue(atLimit)).toBe(now + MAX_HORIZON_MS);
  expect(oncePlan({ ...form, onceAt: atLimit }, targets, now)).toEqual({
    sessionIds: ["session-a", "session-b"], command: "cargo test", fireAtMs: now + MAX_HORIZON_MS,
  });
  expect(oncePlan({ ...form, onceAt: tooFar }, targets, now)).toEqual({ error: "schedule.error.tooFar" });
});
