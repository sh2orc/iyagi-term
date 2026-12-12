import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { AutomationBadge } from "./AutomationBadge";
import { useAutomationStore } from "./automationStore";

it("does not attribute local automation to a remote pane with the same session ID", () => {
  const previousPanes = useWorkbenchStore.getState().panes;
  const previousRules = useAutomationStore.getState().rules;
  const pane = (leafId: string, hostId?: string): PaneMeta => ({
    leafId, viewId: `view-${leafId}`, hostId, sessionId: "shared", workloadId: null,
    title: "shell", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  });
  const rule: AutomationRule = {
    rule_id: "rule-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true },
    targets: [{ session_id: "shared", phase: "paused", fires: 0, reason_code: "cli-draft" }],
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    useWorkbenchStore.setState({ panes: { local: pane("local", "local"), remote: pane("remote", "host-2"), legacy: pane("legacy") } });
    useAutomationStore.setState({ rules: [rule] });
    act(() => root.render(<>
      <div data-pane="local"><AutomationBadge leafId="local" sessionId="shared" /></div>
      <div data-pane="remote"><AutomationBadge leafId="remote" sessionId="shared" /></div>
      <div data-pane="legacy"><AutomationBadge leafId="legacy" sessionId="shared" /></div>
    </>));

    expect(container.querySelector('[data-pane="local"] .pane-automation.held')).not.toBeNull();
    expect(container.querySelector('[data-pane="remote"] .pane-automation')).toBeNull();
    expect(container.querySelector('[data-pane="legacy"] .pane-automation.held')).not.toBeNull();

    act(() => useWorkbenchStore.setState({ panes: { local: pane("local", "host-2"), remote: pane("remote", "local"), legacy: pane("legacy") } }));
    expect(container.querySelector('[data-pane="local"] .pane-automation')).toBeNull();
    expect(container.querySelector('[data-pane="remote"] .pane-automation.held')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState({ panes: previousPanes });
    useAutomationStore.setState({ rules: previousRules });
    container.remove();
  }
});
