import { describe, expect, it } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { defaultForm, oncePlan, type LiveTerminal } from "./automationForm";
import { toLocalInputValue } from "../schedule/scheduleText";

const now = new Date(2026, 0, 1, 12, 0, 0).getTime();
const terminal: LiveTerminal = {
  leafId: "leaf", sessionId: "session", tabId: "tab", tabName: "Tab",
  title: "Shell", agent: null, cwd: null,
};
const form = { ...defaultForm(terminal, now), trigger: "once" as const, onceAt: toLocalInputValue(now + 60_000) };

describe("scheduled command control characters", () => {
  it.each(["\t", "\u0003", "\u001b", "\u007f"])("rejects %j before scheduling", (control) => {
    const text = `echo a${control}b`;
    expect(oncePlan({ ...form, text }, [terminal], now)).toEqual({ error: "automation.error.onceControl" });
    expect(text).toBe(`echo a${control}b`);
  });

  it.each(["\r", "\n", "\r\n"])("preserves a command with %j line endings", (separator) => {
    const text = `echo 한글${separator}echo next`;
    expect(oncePlan({ ...form, text }, [terminal], now)).toMatchObject({ command: text, sessionIds: ["session"] });
  });

  it("provides the error in both supported languages", () => {
    const previous = useI18nStore.getState().language;
    try {
      for (const language of ["ko", "en"] as const) {
        useI18nStore.setState({ language });
        expect(t("automation.error.onceControl")).not.toBe("automation.error.onceControl");
      }
    } finally {
      useI18nStore.setState({ language: previous });
    }
  });
});
