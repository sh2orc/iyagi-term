import { describe, expect, it, vi } from "vitest";
import { HostClientManager, type HostDescriptor } from "./hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import type { IpcAdapter } from "./ipc";
import { scopedSessionKey } from "./hostKeys";
import type { DaemonClient, DaemonEvent } from "../daemon/client";

function host(hostId: string): HostDescriptor {
  return { host_id: hostId, name: hostId, direct_addr: "127.0.0.1:47391", color: "#5b8def", control_alive: false, data_alive: false };
}

function ipcWith(hosts: HostDescriptor[]): IpcAdapter & { calls: Array<{ command: string; args?: Record<string, unknown> }> } {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  return {
    calls,
    invoke: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
      calls.push({ command, args });
      if (command === "hosts_list") return hosts as T;
      if (command === "hosts_add") return host(String(args?.hostId)) as T;
      if (command === "hosts_remove") return true as T;
      if (command === "hosts_rename") return { ...host(String(args?.hostId)), name: String(args?.name) } as T;
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  };
}

describe("HostClientManager", () => {
  it("discards an event queued by an old client after a host is removed and re-added", async () => {
    const callbacks: Array<(event: DaemonEvent) => void> = [];
    const factory = () => ({ events: { subscribe: (callback: (event: DaemonEvent) => void) => {
      callbacks.push(callback);
      return { dispose: () => undefined };
    } }, dispose: () => undefined } as unknown as DaemonClient);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipcWith([host("remote")]), factory);
    await manager.ready;
    const received = vi.fn();
    const event = { kind: "queue.changed", payload: { queue: [], revision: 1 } } as DaemonEvent;
    try {
      manager.subscribeEvents(received);
      await manager.remove("remote");
      await manager.add({ host_id: "remote", direct_addr: "127.0.0.1:47391", pairing_code: "code" });
      expect(callbacks).toHaveLength(2);
      callbacks[0](event);
      expect(received).not.toHaveBeenCalled();
      callbacks[1](event);
      expect(received).toHaveBeenCalledTimes(1);
    } finally { manager.dispose(); }
  });

  it("rejects an old client's status after a host is removed and re-added", async () => {
    let finish!: (value: { controlAlive: boolean; dataAlive: boolean; daemonOutdated: boolean; generation: number }) => void;
    const pending = new Promise<{ controlAlive: boolean; dataAlive: boolean; daemonOutdated: boolean; generation: number }>((resolve) => { finish = resolve; });
    const alive = { controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 };
    const oldClient = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: vi.fn(() => pending) });
    const newClient = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: vi.fn(async () => alive) });
    let count = 0;
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipcWith([host("remote")]), () => count++ === 0 ? oldClient : newClient);
    try {
      await manager.ready;
      const first = manager.statuses();
      await Promise.resolve();
      await manager.remove("remote");
      await manager.add({ host_id: "remote", direct_addr: "127.0.0.1:47391", pairing_code: "code" });
      finish(alive);
      expect((await first).find((entry) => entry.hostId === "remote")).toMatchObject({ controlAlive: false, dataAlive: false, error: expect.any(String) });
      expect((await manager.statuses()).find((entry) => entry.hostId === "remote")).toMatchObject({ controlAlive: true, dataAlive: true, error: null });
    } finally { finish(alive); manager.dispose(); }
  });

  it("marks remote hosts with missing or incomplete transport status unavailable", async () => {
    const missing = new MockDaemonClient({ resourceIntervalMs: 0 });
    const incomplete = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: vi.fn(async () => ({ controlAlive: true })),
    });
    const healthy = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: vi.fn(async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 })),
    });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipcWith([host("missing"), host("incomplete"), host("healthy")]),
      (id) => (id === "missing" ? missing : id === "incomplete" ? incomplete : healthy) as unknown as DaemonClient);
    try {
      await manager.ready;
      const statuses = await manager.statuses();
      expect(statuses.find((entry) => entry.hostId === "missing")).toMatchObject({ controlAlive: false, dataAlive: false, error: expect.any(String) });
      expect(statuses.find((entry) => entry.hostId === "incomplete")).toMatchObject({ controlAlive: false, dataAlive: false, error: expect.any(String) });
      expect(statuses.find((entry) => entry.hostId === "healthy")).toMatchObject({ controlAlive: true, dataAlive: true, error: null });
    } finally { manager.dispose(); }
  });

  it("preserves each client's transport generation in host status", async () => {
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: vi.fn(async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 42 })),
    });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipcWith([host("remote")]), () => remote);
    try {
      await manager.ready;
      expect((await manager.statuses()).find((entry) => entry.hostId === "remote")).toMatchObject({ generation: 42 });
    } finally {
      manager.dispose();
    }
  });

  it("does not block healthy hosts on a stalled status probe and recovers when it resolves", async () => {
    const ipc = ipcWith([host("stalled"), host("healthy")]);
    const ok = { controlAlive: true, dataAlive: true, daemonOutdated: false };
    let finish!: (status: typeof ok) => void;
    const pending = new Promise<typeof ok>((resolve) => { finish = resolve; });
    const probe = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(ok);
    const stalled = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: probe });
    const healthy = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: vi.fn(async () => ok) });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc,
      (id) => id === "stalled" ? stalled : healthy);
    await manager.ready;
    vi.useFakeTimers();
    try {
      const first = manager.statuses();
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await first;
      expect(result.find((entry) => entry.hostId === "stalled")).toMatchObject({ controlAlive: false, dataAlive: false });
      expect(result.find((entry) => entry.hostId === "healthy")).toMatchObject({ controlAlive: true, dataAlive: true });
      const second = manager.statuses();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await second).find((entry) => entry.hostId === "stalled")?.controlAlive).toBe(false);
      expect(probe).toHaveBeenCalledTimes(1);
      finish(ok);
      await Promise.resolve();
      await Promise.resolve();
      const recovered = await manager.statuses();
      expect(recovered.find((entry) => entry.hostId === "stalled")?.controlAlive).toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      manager.dispose();
      vi.useRealTimers();
    }
  });
  it("restores each saved host once and creates an independent client", async () => {
    const ipc = ipcWith([host("host-a"), host("host-b")]);
    const factory = vi.fn((_hostId: string) => new MockDaemonClient({ resourceIntervalMs: 0 }));
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc, factory);
    await manager.ready;
    expect(factory.mock.calls.map((call) => call[0])).toEqual(["host-a", "host-b"]);
    expect(manager.get("host-a")).not.toBe(manager.get("host-b"));
    await manager.refresh();
    expect(factory).toHaveBeenCalledTimes(2);
    await manager.remove("host-a");
    expect(manager.hostIds()).toEqual(["local", "host-b"]);
    expect(manager.hosts().map((host) => host.host_id)).toEqual(["host-b"]);
  });

  it("keeps local cache keys unchanged and prefixes remote keys", () => {
    expect(scopedSessionKey(undefined, "session")).toBe("session");
    expect(scopedSessionKey("local", "session")).toBe("session");
    expect(scopedSessionKey("host-a", "session")).toBe("host-a:session");
  });

  it.each(["add", "rename", "remove"] as const)("does not undo a completed %s with an older host list", async (action) => {
    const ipc = ipcWith([host("host-a")]);
    const factory = vi.fn((_hostId: string) => new MockDaemonClient({ resourceIntervalMs: 0 }));
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc, factory);
    await manager.ready;
    const invoke = ipc.invoke;
    let finish!: (hosts: HostDescriptor[]) => void;
    ipc.invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
      command === "hosts_list"
        ? new Promise<T>((resolve) => { finish = (hosts) => resolve(hosts as T); })
        : invoke<T>(command, args);

    const refresh = manager.refresh();
    if (action === "add") await manager.add({ host_id: "host-b", direct_addr: "127.0.0.1:47391", pairing_code: "code" });
    else if (action === "rename") await manager.rename("host-a", "Renamed");
    else await manager.remove("host-a");
    finish([host("host-a")]);
    await refresh;

    if (action === "add") {
      expect(manager.hosts().map((entry) => entry.host_id)).toEqual(["host-a", "host-b"]);
      expect(manager.has("host-b")).toBe(true);
    } else if (action === "rename") {
      expect(manager.hosts().map((entry) => entry.name)).toEqual(["Renamed"]);
    } else {
      expect(manager.hosts()).toEqual([]);
      expect(manager.has("host-a")).toBe(false);
      expect(factory).toHaveBeenCalledTimes(1);
    }
    manager.dispose();
  });

  it("keeps the latest host list when refresh responses arrive out of order", async () => {
    const ipc = ipcWith([]);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc,
      () => new MockDaemonClient({ resourceIntervalMs: 0 }));
    await manager.ready;
    const responses: Array<(hosts: HostDescriptor[]) => void> = [];
    ipc.invoke = <T>(): Promise<T> => new Promise<T>((resolve) => {
      responses.push((hosts) => resolve(hosts as T));
    });
    const older = manager.refresh();
    const newer = manager.refresh();
    responses[1]([host("new")]);
    await newer;
    responses[0]([host("old")]);
    await older;
    expect(manager.hosts().map((entry) => entry.host_id)).toEqual(["new"]);
    expect(manager.hostIds()).toEqual(["local", "new"]);
    manager.dispose();
  });
});
