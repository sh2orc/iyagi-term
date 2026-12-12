import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));
vi.mock("./MobileTerminal", () => ({
  MobileTerminal: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <section data-testid="terminal">{title}<button onClick={onClose}>home</button><div className="mobile-aux" /></section>
  ),
}));

it("does not switch terminals on vertical or cancelled gestures, but still accepts a horizontal swipe", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [
    { workload_id: "w1", session_id: "s1", title: "one", state: "RUNNING", agent: null },
    { workload_id: "w2", session_id: "s2", title: "two", state: "RUNNING", agent: null },
  ] }) };
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local, subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    act(() => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[0].click());
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    act(() => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[1].click());
    const terminal = () => container.querySelector('[data-testid="terminal"]')?.textContent;
    const touch = (type: string, x: number, y: number, target = ".mobile-app") => act(() => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", { value: [{ clientX: x, clientY: y }] });
      container.querySelector(target)!.dispatchEvent(event);
    });

    // Sliding the key row scrolls it.
    touch("touchstart", 100, 10, ".mobile-aux");
    touch("touchend", 180, 10, ".mobile-aux");
    expect(terminal()).toContain("two");
    touch("touchstart", 100, 10);
    touch("touchend", 180, 160);
    expect(terminal()).toContain("two");
    touch("touchstart", 100, 10);
    touch("touchend", 180, 20);
    expect(terminal()).toContain("one");
    touch("touchstart", 180, 20);
    touch("touchcancel", 180, 20);
    touch("touchend", 100, 20);
    expect(terminal()).toContain("one");
    touch("touchstart", 180, 20);
    touch("touchend", 100, 20);
    expect(terminal()).toContain("two");
  } finally {
    await act(async () => { root.unmount(); });
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});
