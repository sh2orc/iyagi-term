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

it("only switches terminals on a single-finger horizontal swipe, ignoring vertical, multi-touch and cancelled gestures", async () => {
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
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[0].click());
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    act(() => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[1].click());
    const terminal = () => container.querySelector('[data-testid="terminal"]')?.textContent;
    const fingers = new Map<number, { identifier: number; clientX: number; clientY: number }>();
    const touch = (type: string, x: number, y: number, target = ".mobile-app", identifier = 1) => act(() => {
      const point = { identifier, clientX: x, clientY: y };
      if (type === "touchstart") fingers.set(identifier, point);
      else fingers.delete(identifier);
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", { value: [point] });
      Object.defineProperty(event, "touches", { value: [...fingers.values()] });
      container.querySelector(target)!.dispatchEvent(event);
    });

    // Neither finger moves. Lifting the right finger first must not combine two taps into a swipe.
    touch("touchstart", 220, 80);
    touch("touchstart", 80, 80, ".mobile-app", 2);
    touch("touchend", 220, 80);
    touch("touchend", 80, 80, ".mobile-app", 2);
    expect(terminal()).toContain("two");

    // A second finger moving horizontally is still part of a multi-touch gesture.
    touch("touchstart", 220, 80);
    touch("touchstart", 80, 80, ".mobile-app", 2);
    touch("touchend", 170, 80, ".mobile-app", 2);
    touch("touchend", 220, 80);
    expect(terminal()).toContain("two");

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
