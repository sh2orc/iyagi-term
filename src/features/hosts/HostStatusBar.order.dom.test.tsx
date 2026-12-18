import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { HostClientManager, type HostDescriptor, type HostTransportStatus } from "../bridge/hostClients";
import { HostStatusBar } from "./HostStatusBar";
import { HostsPanel } from "./HostsPanel";

it("does not replace a newer host status with an older polling response", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host: HostDescriptor = {
    host_id: "host-a", name: "Server", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  };
  const hosts = [host];
  const pending: Array<(status: HostTransportStatus[]) => void> = [];
  const manager = {
    hosts: () => hosts,
    subscribe: () => () => {},
    statuses: () => new Promise<HostTransportStatus[]>((resolve) => pending.push(resolve)),
  } as unknown as HostClientManager;
  const status = (connected: boolean): HostTransportStatus => ({
    hostId: "host-a", controlAlive: connected, dataAlive: connected,
    daemonOutdated: false, error: null,
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostStatusBar manager={manager} />));
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(pending).toHaveLength(2);
    expect(container.textContent).toContain(`Server · ${t("hosts.loading")}`);
    expect(container.querySelector(".host-connected, .host-disconnected")).toBeNull();
    await act(async () => { pending[1]([status(true)]); });
    expect(container.textContent).not.toContain(t("hosts.loading"));
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    await act(async () => { pending[0]([status(false)]); });
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    expect(container.querySelector(".host-disconnected")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    await act(async () => { pending[2]([status(false)]); });
    expect(container.querySelector(".host-disconnected")?.textContent).toContain("Server");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([false, true])("host polling cost over one minute (remote registered: %s)", async registered => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const remote: HostDescriptor = {
    host_id: "remote", name: "Server", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  };
  let hosts = registered ? [remote] : [];
  let connected = true;
  const listeners = new Set<() => void>();
  const statuses = vi.fn(async () => ["local", ...hosts.map(host => host.host_id)].map(hostId => ({
    hostId, controlAlive: true, dataAlive: hostId === "local" || connected, daemonOutdated: false, error: null,
  })));
  const manager = {
    hosts: () => hosts, statuses,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as HostClientManager;
  const changeHosts = (next: HostDescriptor[]) => act(async () => {
    hosts = next;
    listeners.forEach(listener => listener());
  });
  const commits = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <Profiler id="status" onRender={commits}><HostStatusBar manager={manager} /></Profiler>,
    ));
    commits.mockClear();
    // Separate ticks so React does not batch a whole minute into one commit.
    for (let i = 0; i < 30; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    }
    expect.soft(statuses).toHaveBeenCalledTimes(registered ? 31 : 0);
    expect.soft(commits).toHaveBeenCalledTimes(0);

    if (!registered) await changeHosts([remote]);
    expect(container.querySelectorAll(".host-connected")).toHaveLength(2);
    connected = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(container.querySelector(".host-disconnected")?.textContent).toContain("Server");

    statuses.mockClear();
    await changeHosts([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(container.querySelector(".hosts-status")).toBeNull();
    expect(statuses).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("forgets only the removed host's status before the same ID is registered again", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const remote: HostDescriptor = {
    host_id: "a", name: "Alpha", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  };
  const other = { ...remote, host_id: "b", name: "Beta" };
  let hosts = [remote, other];
  const listeners = new Set<() => void>();
  const pending: Array<(statuses: HostTransportStatus[]) => void> = [];
  const manager = {
    hosts: () => hosts,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    statuses: () => new Promise<HostTransportStatus[]>(resolve => pending.push(resolve)),
  } as unknown as HostClientManager;
  const changeHosts = (next: HostDescriptor[]) => act(async () => {
    hosts = next;
    listeners.forEach(listener => listener());
  });
  const connected = ["local", "a", "b"].map(hostId => ({
    hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null,
  }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostStatusBar manager={manager} />));
    await act(async () => { pending[0](connected); });
    expect(container.querySelectorAll(".host-connected")).toHaveLength(3);
    await act(async () => { vi.advanceTimersByTime(2000); });
    await changeHosts([other]);
    await changeHosts([{ ...remote, name: "New Alpha" }, other]);
    await act(async () => { pending[1](connected); });
    expect(container.querySelector('[aria-busy="true"]')?.textContent).toContain("New Alpha");
    expect(container.querySelectorAll(".host-connected")).toHaveLength(2);
    expect(container.textContent).toContain(`Beta · ${t("hosts.connected")}`);
    await act(async () => {
      pending[3](connected.map(status => status.hostId === "a" ? { ...status, dataAlive: false } : status));
      pending[2](connected.filter(status => status.hostId !== "a"));
    });
    expect(container.querySelector(".host-disconnected")?.textContent).toContain("New Alpha");
    expect(container.querySelectorAll(".host-connected")).toHaveLength(2);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("clears a displayed connection immediately when the same host is registered again without removal", async () => {
  const remote = {
    host_id: "mini", name: "Mini", direct_addr: "127.0.0.1:1234", color: "#123456",
    control_alive: true, data_alive: true,
  };
  const online = { controlAlive: true, dataAlive: true, daemonOutdated: false };
  let finish!: () => void;
  const pending = new Promise<typeof online>(resolve => {
    finish = () => resolve({ ...online, dataAlive: false });
  });
  const transportStatus = vi.fn().mockResolvedValue(online);
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string) => {
      if (command === "hosts_list") return [remote] as T;
      if (command === "hosts_add") return remote as T;
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => ({ transportStatus }) as unknown as DaemonClient);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await manager.ready;
    await act(async () => root.render(<>
      <HostStatusBar manager={manager} />
      <HostsPanel manager={manager} client={manager.get()} allowLocalRemote={false} />
    </>));
    const panelState = () => container.querySelector('[data-host-id="mini"] .host-state');
    expect(panelState()?.textContent).toBe(t("hosts.connected"));
    expect(container.textContent).toContain(`Mini · ${t("hosts.connected")}`);
    transportStatus.mockReturnValue(pending);
    await act(async () => {
      await manager.add({ host_id: "mini", direct_addr: remote.direct_addr, pairing_code: "code" });
    });
    expect(container.querySelector('[aria-busy="true"]')?.textContent).toContain("Mini");
    expect(panelState()?.textContent).toBe(t("hosts.loading"));
    expect(panelState()?.getAttribute("data-active")).toBe("false");
    expect(container.querySelectorAll(".host-connected")).toHaveLength(1);
    expect(container.querySelector(".host-connected")?.textContent).toContain(t("hosts.local"));
    await act(async () => finish());
    expect(container.textContent).toContain(`Mini · ${t("hosts.notConnected")}`);
    expect(panelState()?.textContent).toBe(t("hosts.notConnected"));
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  } finally {
    finish();
    act(() => root.unmount());
    manager.dispose();
    container.remove();
  }
});

it("updates a responsive host before another host times out and keeps the newer result", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hosts = ["Slow", "Fast"].map(name => ({
    host_id: name, name, direct_addr: "127.0.0.1:1234", color: "#123456",
    control_alive: false, data_alive: false,
  }));
  let online = true;
  const stalled = vi.fn(() => new Promise<never>(() => {}));
  const responsive = async () => ({ controlAlive: true, dataAlive: online, daemonOutdated: false });
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>() => hosts as T,
    channel: () => { throw new Error("unused"); },
  }, id => ({ transportStatus: id === "Slow" ? stalled : responsive }) as unknown as DaemonClient);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await manager.ready;
    await act(async () => root.render(<HostStatusBar manager={manager} />));
    const slow = container.querySelector('[aria-busy="true"]');
    expect(slow?.getAttribute("role")).toBe("status");
    expect(slow?.textContent).toBe(`Slow · ${t("hosts.loading")}`);
    expect(container.querySelector(".host-connected[title=Fast][role=status]")?.textContent).toBe(`Fast · ${t("hosts.connected")}`);
    online = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(container.textContent).toContain(`Fast · ${t("hosts.notConnected")}`);
    expect(container.textContent).toContain(`Slow · ${t("hosts.loading")}`);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(container.querySelector('[title="Host status timed out"]')).toBe(slow);
    expect(slow?.matches('[role="status"]:not([aria-busy="true"])')).toBe(true);
    expect(slow?.textContent).toBe(`Slow · ${t("hosts.statusFailed")}`);
    expect(container.textContent).toContain(`Fast · ${t("hosts.notConnected")}`);
    expect(container.querySelectorAll(".host-connected")).toHaveLength(1);
    expect(stalled).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    manager.dispose();
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
