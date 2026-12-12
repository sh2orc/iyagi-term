import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

it("announces only the pane whose connection becomes detached", () => {
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `work-${id}`,
    title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  });
  useWorkbenchStore.setState({ panes: { build: pane("build"), logs: pane("logs") }, tabs: [], focusedLeafId: null });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(<ControllerContext.Provider value={{} as SessionController}>
      <TerminalPane leafId="build" /><TerminalPane leafId="logs" />
    </ControllerContext.Provider>));
    const notices = [...host.querySelectorAll(".pane-detached-announcement")];
    expect(notices).toHaveLength(2);
    expect(notices.map((notice) => notice.textContent)).toEqual(["", ""]);
    expect(notices[0].getAttribute("role")).toBe("status");
    expect(notices[0].getAttribute("aria-atomic")).toBe("true");

    act(() => useWorkbenchStore.getState().panePhase("build", "detached"));
    expect(notices[0].textContent).toBe(`${t("terminal.pane.aria", { title: "build" })}: ${t("monitor.phase.detached")}`);
    expect(notices[1].textContent).toBe("");
    act(() => useWorkbenchStore.getState().panePhase("logs", "detached"));
    expect(notices[1].textContent).toBe(`${t("terminal.pane.aria", { title: "logs" })}: ${t("monitor.phase.detached")}`);

    // A real reconnect replays first; its own status must not clear another pane's notice.
    act(() => useWorkbenchStore.getState().panePhase("build", "replaying"));
    expect(host.querySelector('[data-leaf-id="build"] .pane-detached-announcement')).toBe(notices[0]);
    expect(notices[0].textContent).toBe("");
    expect(host.querySelector('[data-leaf-id="build"] .pane-overlay-replay')?.getAttribute("role")).toBe("status");
    expect(notices[1].textContent).toContain(t("monitor.phase.detached"));
    act(() => useWorkbenchStore.getState().panePhase("build", "live"));
    expect(notices[0].textContent).toBe("");
    expect(host.querySelector('[data-leaf-id="build"] .pane-overlay-replay')).toBeNull();
    expect(notices[1].textContent).toContain(t("monitor.phase.detached"));
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null });
    host.remove();
  }
});
