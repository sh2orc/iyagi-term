import { expect, it } from "vitest";
import { terminalLabels, type LiveTerminal } from "./automationForm";

it("distinguishes target names even when a title matches another tab and title combination", () => {
  const terminal = (sessionId: string, tabName: string, title: string): LiveTerminal => ({
    leafId: `leaf-${sessionId}`, sessionId, tabId: `tab-${sessionId}`, tabName, title, agent: null, cwd: null,
  });
  const labels = terminalLabels([
    terminal("a", "api", "claude"),
    terminal("b", "web", "claude"),
    terminal("c", "other", "api · claude"),
    terminal("d", "other", "api · claude #1"),
  ]);
  expect(Object.fromEntries(labels)).toEqual({
    a: "api · claude #2",
    b: "web · claude",
    c: "api · claude #3",
    d: "api · claude #1",
  });
  expect(new Set(labels.values()).size).toBe(labels.size);
});
