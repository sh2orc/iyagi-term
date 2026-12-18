import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useAutomationStore } from "../automation/automationStore";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { HandoffContext } from "../daemon/client";
import type { SessionController } from "./sessionController";
import type { HandoffCandidate, HandoffSource } from "./handoff";
import { HandoffDialog } from "./HandoffDialog";
import { useHandoffRules } from "./autoHandoff";

vi.mock("./handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./handoff")>()),
  handoffCandidates: async (): Promise<HandoffCandidate[]> => [
    { program: "/bin/codex", interpreter: null, kind: "codex", provider: "codex", selection: { model: "", effort: "" }, quota: "available" },
  ],
}));

// The shape of 2026-12-15: a Kimi terminal an AI rule drove until the CLI quota held it.
const context: HandoffContext = {
  recent: "", first_seq: "1", last_seq: "1", reader_argv: [], source_pid: 42, cwd: "/work", children: [],
};
const source: HandoffSource = { leafId: "leaf-1", sessionId: "s-1", agent: "kimi", pid: 42, conversation: null, cwd: "/work" };
const controller = { readHandoff: async () => context, toast: () => {} } as unknown as SessionController;

function rule(id: string, patch: Record<string, unknown> = {}): AutomationRule {
  return {
    rule_id: id, status: "active", spec: { name: id, writer: { goal: "ship" } },
    targets: [{ session_id: "s-1", phase: "held", fires: 5, reason_code: "cli-quota" }],
    ...patch,
  } as unknown as AutomationRule;
}
const withRule = () => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.textContent === t("handoff.withRule"));

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useWorkbenchStore.setState({
    panes: { "leaf-1": { leafId: "leaf-1", sessionId: "s-1", phase: "live", cwd: "/work", agent: { agent: "kimi", pid: 42 } } } as never,
  });
});

afterEach(() => {
  act(() => root.unmount());
  act(() => useWorkbenchStore.getState().closeModal());
  useWorkbenchStore.setState({ panes: {}, homeDir: null });
  useAutomationStore.setState({ rules: [] });
  useHandoffRules.setState({ rules: {} });
  host.remove();
  vi.unstubAllGlobals();
});

async function open(props: { automationRuleId?: string } = {}) {
  await act(async () => {
    root.render(<ControllerContext.Provider value={controller}><HandoffDialog source={source} {...props} /></ControllerContext.Provider>);
  });
}

describe("HandoffDialog · a terminal an auto-input rule drives", () => {
  const manual = rule("manual", {
    spec: { name: "Review", trigger: { kind: "manual_context" }, protected: true, writer: { goal: "review" } },
    targets: [{ session_id: "s-1", phase: "watching", fires: 0 }],
  });

  it("does not advertise automatic input for a manual context rule", async () => {
    useAutomationStore.setState({ rules: [manual] });
    await open();
    expect(host.textContent).not.toContain(t("handoff.drivingRule"));
    expect(withRule()).toBeUndefined();
  });

  it("still offers the automatic rule when a manual context rule watches the same terminal", async () => {
    const automatic = rule("auto", {
      spec: { name: "Loop", trigger: { kind: "idle", quiet_ms: 300_000 }, writer: { goal: "ship" } },
      targets: [{ session_id: "s-1", phase: "watching", fires: 0 }],
    });
    useAutomationStore.setState({ rules: [manual, automatic] });
    await open();
    expect(withRule()?.disabled).toBe(false);
    act(() => withRule()!.click());
    expect(useWorkbenchStore.getState().modal).toEqual({ kind: "handoff", source, automationRuleId: "auto" });
  });

  it("says the one-shot launch leaves the rule behind and opens the rule’s own switch", async () => {
    useAutomationStore.setState({ rules: [rule("rule-1", { spec: { name: "Kimi loop", writer: { goal: "ship" } } })] });
    await open();
    expect(host.textContent).toContain(t("handoff.drivingRule"));
    // The one-shot launch stays as it was.
    expect(host.querySelectorAll('[role="group"]').length).toBe(1);
    const button = withRule()!;
    expect(button.disabled).toBe(false);
    act(() => button.click());
    expect(useWorkbenchStore.getState().modal).toEqual({ kind: "handoff", source, automationRuleId: "rule-1" });
  });

  it("offers nothing when no AI rule drives the terminal", async () => {
    const text = rule("text", { spec: { name: "text" } });
    const exited = rule("exited", { targets: [{ session_id: "s-1", phase: "done", fires: 2, reason_code: "session-exited" }] });
    for (const rules of [[], [text], [exited], [text, exited]]) {
      useAutomationStore.setState({ rules });
      await open();
      expect(host.textContent).not.toContain(t("handoff.drivingRule"));
      expect(withRule()).toBeUndefined();
      act(() => root.unmount());
      root = createRoot(host);
    }
  });

  it("does not repeat itself when it was opened from the rule", async () => {
    useAutomationStore.setState({ rules: [rule("rule-1")] });
    await open({ automationRuleId: "rule-1" });
    expect(host.textContent).not.toContain(t("handoff.drivingRule"));
    expect(withRule()).toBeUndefined();
  });

  it("keeps the shortcut disabled once the source terminal is gone", async () => {
    useAutomationStore.setState({ rules: [rule("rule-1")] });
    useWorkbenchStore.setState({ panes: {} });
    await open();
    expect(withRule()?.disabled).toBe(true);
  });
});
