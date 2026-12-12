import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "./sessionController";
import { TerminalPane } from "./TerminalPane";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

it("distinguishes same-named terminal hosts by address and identical addresses by id", () => {
  const host = (id: string, address: string): HostDescriptor => ({
    host_id: id, name: "build", direct_addr: address, color: "#123456", control_alive: true, data_alive: true,
  });
  const hosts = [host("one", "a.example:443"), host("two", "b.example:443"), host("three", "b.example:443")];
  const manager = { hosts: () => hosts, subscribe: () => () => undefined } as unknown as HostClientManager;
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, hostId: id, sessionId: `session-${id}`, workloadId: `work-${id}`,
    title: "shell", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  });
  useWorkbenchStore.setState({ panes: { one: pane("one"), two: pane("two"), three: pane("three") }, tabs: [], focusedLeafId: null });
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    act(() => root.render(<ControllerContext.Provider value={{ hostManager: manager } as unknown as SessionController}>
      <TerminalPane leafId="one" /><TerminalPane leafId="two" /><TerminalPane leafId="three" />
    </ControllerContext.Provider>));
    const badges = [...element.querySelectorAll(".host-badge")];
    expect(badges.map((badge) => badge.textContent)).toEqual([
      "a.example:443 · build", "two · b.example:443 · build", "three · b.example:443 · build",
    ]);
    expect(badges[0].getAttribute("title")).toBe("build · a.example:443 · one");
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null });
    element.remove();
  }
});
