import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { INTERVENTION_CONTEXT_LENGTH } from "./interventionPatterns";
import { SessionController } from "./sessionController";
import type { TerminalRegistry } from "./registry";

function pane(id: string): PaneMeta {
  return {
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`,
    workloadId: null, title: "shell", cwd: null, phase: "live",
    error: null, usage: null, flowBlocked: false,
  };
}

function setup() {
  const registry = { setVisibilityListener: () => undefined } as unknown as TerminalRegistry;
  const controller = new SessionController({ client: {} as DaemonClient, registry, platform: "darwin" });
  useWorkbenchStore.setState({ panes: { a: pane("a"), b: pane("b") } });
  usePreferences.setState({ interventionTextBadge: true });
  return controller as unknown as {
    handleOutputText(leafId: string, sessionId: string, text: string): void;
    patternTails: Map<string, string>;
  };
}

afterEach(() => {
  usePreferences.setState({ interventionTextBadge: false });
  useWorkbenchStore.setState({ panes: {} });
});

describe("SessionController intervention output context", () => {
  it("keeps split prompts independent for each session", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", "waiting for your ");
    controller.handleOutputText("b", "session-b", "Do you want to ");
    controller.handleOutputText("a", "session-a", "input");
    expect(useWorkbenchStore.getState().panes.a.interventionBadge).toBe(true);
    expect(useWorkbenchStore.getState().panes.b.interventionBadge).toBeUndefined();
    controller.handleOutputText("b", "session-b", "proceed?");
    expect(useWorkbenchStore.getState().panes.b.interventionBadge).toBe(true);
  });

  it("detects a long approval prompt across chunks while bounding retained context", () => {
    const controller = setup();
    controller.handleOutputText("a", "session-a", `allow ${".".repeat(700)}`);
    expect(useWorkbenchStore.getState().panes.a.interventionBadge).toBeUndefined();
    controller.handleOutputText("a", "session-a", "?");
    expect(useWorkbenchStore.getState().panes.a.interventionBadge).toBe(true);
    controller.handleOutputText("b", "session-b", ".".repeat(INTERVENTION_CONTEXT_LENGTH * 2));
    expect(controller.patternTails.get("session-b")).toHaveLength(INTERVENTION_CONTEXT_LENGTH);
  });
});
