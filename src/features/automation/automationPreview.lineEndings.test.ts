import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import { outgoingFullText, outgoingPreview, textPreview } from "./automationSpec";

function spec(overrides: Partial<AutomationSpec>): AutomationSpec {
  return {
    name: "", target: { kind: "all" }, agents: null,
    trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true,
    stop_phrase: null, max_fires: null, pause_on_user_input: true, ...overrides,
  };
}

describe("automation preview line endings", () => {
  it.each(["\r", "\n", "\r\n"])("shows the full command when lines use %j", (separator) => {
    const text = `first${separator}second`;
    const rule = spec({ text });
    expect(textPreview(text, t)).toBe("first ⏎…");
    expect(outgoingPreview(rule, t)).toBe("first ⏎…");
    expect(outgoingFullText(rule)).toBe(text);
  });

  it.each(["\r", "\n", "\r\n"])("exposes the remaining AI goal when lines use %j", (separator) => {
    const goal = `first${separator}second`;
    const rule = spec({ writer: { goal } });
    expect(outgoingPreview(rule, t)).toBe(t("automation.list.aiGoal", { goal: "first" }));
    expect(outgoingFullText(rule)).toBe(goal);
  });
});
