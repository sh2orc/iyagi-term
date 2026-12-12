import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import { TerminalRegistry } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";

const saved = useWorkbenchStore.getState();
afterEach(() => {
  useWorkbenchStore.setState({ tabs: saved.tabs, panes: saved.panes, activeTabId: saved.activeTabId,
    focusedLeafId: saved.focusedLeafId, toast: saved.toast });
});

function setup(kind: "occupied" | "empty" | "mission" | "none") {
  const pane: PaneMeta = { leafId: "leaf", viewId: "view", sessionId: "session-0", workloadId: "workload",
    title: "shell", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false };
  const terminal: TabState = { kind: "terminal", id: "terminal", title: "Terminal", root: makeLeaf("leaf", "view", "session-0") };
  const empty: TabState = { kind: "terminal", id: "empty", title: "Empty", root: null };
  const mission: TabState = { kind: "mission", id: "mission", title: "Mission", missionId: "mission-id" };
  const tabs = kind === "none" ? [] : kind === "occupied" ? [terminal] : [terminal, kind === "empty" ? empty : mission];
  useWorkbenchStore.setState({ tabs, panes: kind === "none" ? {} : { leaf: pane },
    activeTabId: kind === "none" ? null : kind === "occupied" ? "terminal" : kind, focusedLeafId: kind === "occupied" ? "leaf" : null, toast: null });
  const uuid = vi.fn(() => "new-id");
  const cancel = vi.fn();
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("must not create a terminal"); } });
  const controller = new SessionController({ client: { workloadCancel: cancel } as unknown as DaemonClient, registry, platform: "darwin", uuid });
  const internal = controller as unknown as { liveSessions: Set<string>; newTerminalAt(cwd: string): boolean };
  for (let i = 0; i < 32; i += 1) internal.liveSessions.add(`session-${i}`);
  return { controller, internal, uuid, cancel };
}

it.each(["occupied", "empty", "mission", "none"] as const)("rejects terminal creation at the session limit without altering %s state", (kind) => {
  const { controller, internal, uuid, cancel } = setup(kind);
  const before = useWorkbenchStore.getState();
  try {
    expect(controller.newTerminal()).toBe(false);
    const after = useWorkbenchStore.getState();
    expect(after.tabs).toBe(before.tabs);
    expect(after.panes).toBe(before.panes);
    expect(after.activeTabId).toBe(before.activeTabId);
    expect(after.focusedLeafId).toBe(before.focusedLeafId);
    expect(after.toast).toBe(t("terminal.session.limit", { count: 32 }));
    expect(internal.liveSessions).toEqual(new Set(Array.from({ length: 32 }, (_, i) => `session-${i}`)));
    expect(uuid).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  } finally { controller.dispose(); }
});

it.each(["mission", "none"] as const)("does not create a tab for cwd-specific creation at capacity (%s)", (kind) => {
  const { controller, internal, uuid } = setup(kind);
  const before = useWorkbenchStore.getState();
  try {
    expect(internal.newTerminalAt("/work")).toBe(false);
    expect(useWorkbenchStore.getState().tabs).toBe(before.tabs);
    expect(useWorkbenchStore.getState().panes).toBe(before.panes);
    expect(uuid).not.toHaveBeenCalled();
  } finally { controller.dispose(); }
});

it("applies the limit to direct first-pane and cwd-specific creation", () => {
  const { controller, internal, uuid, cancel } = setup("empty");
  const before = useWorkbenchStore.getState();
  try {
    expect(controller.createFirstPane("empty")).toBe(false);
    expect(internal.newTerminalAt("/work")).toBe(false);
    expect(useWorkbenchStore.getState().tabs).toBe(before.tabs);
    expect(useWorkbenchStore.getState().panes).toBe(before.panes);
    expect(uuid).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  } finally { controller.dispose(); }
});

it("allows the first pane below the limit", () => {
  const { controller, internal } = setup("empty");
  internal.liveSessions.delete("session-31");
  try {
    expect(controller.createFirstPane("empty", undefined, { deferLaunch: true })).toBe(true);
    expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(2);
  } finally { controller.dispose(); }
});
