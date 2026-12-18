import { describe, expect, it, vi } from "vitest";
import { HostClientManager, placementSnapshot, placementTransportStatus, type HostDescriptor } from "./hostClients";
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
  it("ignores a queued event from a previous registration of the same client without interrupting another host", async () => {
    const subscriptions: Array<{ emit: (event: DaemonEvent) => void; dispose: () => void }> = [];
    const factory = () => ({ events: { subscribe: (emit: (event: DaemonEvent) => void) => {
      const subscription = { emit, dispose: vi.fn() };
      subscriptions.push(subscription);
      return subscription;
    } } } as unknown as DaemonClient);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipcWith([host("a"), host("b")]), factory);
    try {
      await manager.ready;
      const received = vi.fn();
      manager.subscribeEvents(received);
      const original = manager.get("a");
      const [old, other] = subscriptions;
      await manager.add({ host_id: "a", direct_addr: "127.0.0.1:47391", pairing_code: "code" });
      expect(manager.get("a")).toBe(original);
      const event = { kind: "queue.changed", payload: { queue: [], revision: 1 } } as DaemonEvent;
      old.emit(event);
      expect(received).not.toHaveBeenCalled();
      expect(old.dispose).toHaveBeenCalledTimes(1);
      expect(other.dispose).not.toHaveBeenCalled();
      await manager.refresh();
      expect(subscriptions).toHaveLength(3);
      other.emit(event);
      subscriptions[2].emit(event);
      expect(received.mock.calls).toEqual([[event, "b"], [event, "a"]]);
    } finally { manager.dispose(); }
  });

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

  it.each(["snapshot", "transport"] as const)("isolates pending placement %s probes across registrations", async kind => {
    const read = kind === "snapshot" ? placementSnapshot : placementTransportStatus;
    const method = kind === "snapshot" ? "systemSnapshot" : "transportStatus";
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let finishCurrent!: () => void;
    const fresh = new Promise<void>(resolve => { finishCurrent = resolve; });
    const probe = vi.fn().mockReturnValueOnce(pending).mockReturnValueOnce(fresh);
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { [method]: probe });
    const other = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { [method]: () => pending });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }),
      ipcWith([host("a"), host("b")]), id => id === "a" ? remote : other);
    try {
      await manager.ready;
      const previous = read(manager.get("a"));
      const unaffected = read(manager.get("b"));
      await manager.add({ host_id: "a", direct_addr: host("a").direct_addr, pairing_code: "code" });
      expect(manager.get("a")).toBe(remote);
      const current = read(manager.get("a"));
      await Promise.resolve();
      expect(probe).toHaveBeenCalledTimes(2);
      expect(current).not.toBe(previous);
      expect(read(remote)).toBe(current);
      expect(read(other)).toBe(unaffected);
      finish();
      await previous;
      expect(read(remote)).toBe(current);
      finishCurrent();
      await current;
    } finally { finish(); finishCurrent(); manager.dispose(); }
  });

  it("changes the placement registration only when a listed host disappears and returns", async () => {
    const saved = [host("a")];
    const remote = {} as DaemonClient;
    const manager = new HostClientManager({} as DaemonClient, ipcWith(saved), () => remote);
    try {
      await manager.ready;
      const original = manager.registrationToken("a");
      await manager.refresh();
      expect(manager.registrationToken("a")).toBe(original);
      saved.pop();
      await manager.refresh();
      saved.push(host("a"));
      await manager.refresh();
      expect(manager.get("a")).toBe(remote);
      expect(manager.registrationToken("a")).not.toBe(original);
    } finally { manager.dispose(); }
  });

  it("isolates pending status probes when a registration reuses its client", async () => {
    const alive = { controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 };
    let finish!: () => void;
    const pending = new Promise<typeof alive>(resolve => { finish = () => resolve(alive); });
    const probe = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ...alive, dataAlive: false, generation: 2 });
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: probe });
    const other = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: async () => alive });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }),
      ipcWith([host("a"), host("b")]), id => id === "a" ? remote : other);
    try {
      await manager.ready;
      const first = manager.statuses();
      await Promise.resolve();
      expect(probe).toHaveBeenCalledTimes(1);
      await manager.add({ host_id: "a", direct_addr: host("a").direct_addr, pairing_code: "code" });
      expect(manager.get("a")).toBe(remote);
      const second = manager.statuses();
      await Promise.resolve();
      expect(probe).toHaveBeenCalledTimes(2);
      const current = await second;
      expect(current.find(s => s.hostId === "a")).toMatchObject({ dataAlive: false, generation: 2 });
      expect(current.find(s => s.hostId === "b")).toMatchObject({ dataAlive: true, generation: 1 });
      finish();
      const previous = await first;
      expect(previous.find(s => s.hostId === "a")).toMatchObject({ controlAlive: false, dataAlive: false, error: expect.any(String) });
      expect(previous.find(s => s.hostId === "b")).toMatchObject({ dataAlive: true, generation: 1 });
    } finally { finish(); manager.dispose(); }
  });

  it("invalidates an early status if its host re-registers while another probe is pending", async () => {
    const alive = { controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 };
    let finish!: () => void;
    const slow = new Promise<typeof alive>(resolve => { finish = () => resolve(alive); });
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: vi.fn().mockResolvedValueOnce(alive).mockResolvedValue({ ...alive, generation: 2 }),
    });
    const other = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: () => slow });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }),
      ipcWith([host("a"), host("b")]), id => id === "a" ? remote : other);
    try {
      await manager.ready;
      let received!: () => void;
      const early = new Promise<void>(resolve => { received = resolve; });
      const pending = manager.statuses(status => {
        if (status.hostId === "a" && status.controlAlive) received();
      });
      await early;
      await manager.add({ host_id: "a", direct_addr: host("a").direct_addr, pairing_code: "code" });
      expect(manager.get("a")).toBe(remote);
      finish();
      const batch = await pending;
      expect(batch.find(s => s.hostId === "a")).toMatchObject({
        controlAlive: false, dataAlive: false, error: expect.any(String),
      });
      expect(batch.find(s => s.hostId === "a")?.generation).toBeUndefined();
      expect(batch.find(s => s.hostId === "b")).toMatchObject({ controlAlive: true, generation: 1 });
      expect((await manager.statuses()).find(s => s.hostId === "a")).toMatchObject({ controlAlive: true, generation: 2 });
    } finally { finish(); manager.dispose(); }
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
      await vi.advanceTimersByTimeAsync(2_000);
      // The status bar polls again before the shared probe's five-second deadline.
      const streamed = vi.fn();
      const overlapping = manager.statuses(streamed);
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await first;
      expect(result.find((entry) => entry.hostId === "stalled")).toMatchObject({ controlAlive: false, dataAlive: false });
      expect(result.find((entry) => entry.hostId === "healthy")).toMatchObject({ controlAlive: true, dataAlive: true });
      const afterTimeout = manager.statuses();
      expect(probe).toHaveBeenCalledTimes(1);
      finish(ok);
      const late = await overlapping;
      const expired = { hostId: "stalled", controlAlive: false, dataAlive: false, error: "Host status timed out" };
      expect(streamed).toHaveBeenCalledWith(expect.objectContaining(expired));
      expect(late).toContainEqual(expect.objectContaining(expired));
      expect(await afterTimeout).toContainEqual(expect.objectContaining(expired));
      expect(probe).toHaveBeenCalledTimes(1);
      expect(late.find(entry => entry.hostId === "healthy")).toMatchObject(ok);
      const recovered = await manager.statuses();
      expect(recovered.find((entry) => entry.hostId === "stalled")?.controlAlive).toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      manager.dispose();
      vi.useRealTimers();
    }
  });
  it("호스트 새로고침은 시간 초과된 상태 조회가 끝나지 않아도 연결 상태를 다시 확인한다", async () => {
    const ok = { controlAlive: true, dataAlive: true, daemonOutdated: false };
    const probe = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(ok);
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), { transportStatus: probe });
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }),
      ipcWith([host("remote")]), () => remote);
    await manager.ready;
    vi.useFakeTimers();
    try {
      const first = manager.statuses();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await first).toContainEqual(expect.objectContaining({ hostId: "remote", error: "Host status timed out" }));

      // 연결 진단과 목록 새로고침 뒤에는 구독자가 즉시 상태를 다시 읽는다.
      let refreshed!: ReturnType<typeof manager.statuses>;
      manager.subscribe(() => { refreshed = manager.statuses(); });
      await manager.refresh();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await refreshed).toContainEqual(expect.objectContaining({ hostId: "remote", ...ok, error: null }));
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

  it.each(["removed", "replaced", "reused"])("ignores a delayed rename from an earlier registration (%s)", async scenario => {
    const ipc = ipcWith([host("a"), host("b")]);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc,
      () => new MockDaemonClient({ resourceIntervalMs: 0 }));
    try {
      await manager.ready;
      const invoke = ipc.invoke;
      let finish!: () => void;
      ipc.invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
        command === "hosts_rename" && args?.hostId === "a"
          ? new Promise<T>(resolve => { finish = () => resolve({ ...host("a"), name: "Old" } as T); })
          : invoke<T>(command, args);

      const delayed = manager.rename("a", "Old");
      const original = manager.get("a");
      const readded = scenario !== "removed";
      if (scenario !== "reused") await manager.remove("a");
      if (readded) await manager.add({ host_id: "a", direct_addr: host("a").direct_addr, pairing_code: "code" });
      if (scenario === "reused") expect(manager.get("a")).toBe(original);
      await manager.rename("b", "Other");
      const snapshot = manager.hosts();
      const notify = vi.fn();
      manager.subscribe(notify);
      finish();
      await delayed;

      expect(manager.hosts().find(item => item.host_id === "a")).toEqual(readded ? host("a") : undefined);
      expect(manager.has("a")).toBe(readded);
      expect(manager.hosts().find(item => item.host_id === "b")?.name).toBe("Other");
      expect(manager.hosts()).toBe(snapshot);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it.each(["rename", "remove"])("reports a delayed %s error only for its original registration", async action => {
    const ipc = ipcWith([host("a")]);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc,
      () => new MockDaemonClient({ resourceIntervalMs: 0 }));
    try {
      await manager.ready;
      const invoke = ipc.invoke;
      const error = new Error("host update failed");
      let fail!: () => void;
      ipc.invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
        command === `hosts_${action}`
          ? new Promise<T>((_, reject) => { fail = () => reject(error); })
          : invoke<T>(command, args);
      const update = () => action === "rename" ? manager.rename("a", "Old") : manager.remove("a");
      const register = (id: string) => manager.add({ host_id: id, direct_addr: host(id).direct_addr, pairing_code: "code" });
      const current = update();
      await register("b");
      fail();
      await expect(current).rejects.toBe(error);

      const old = update();
      await register("a");
      const snapshot = manager.hosts();
      fail();
      await expect(old).resolves.toBeUndefined();
      expect(manager.hosts()).toBe(snapshot);
      expect(manager.has("a")).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it.each(["same", "replaced", "other"])("scopes a delayed removal to its original registration (%s)", async scenario => {
    const saved = [host("a"), host("b")];
    const ipc = ipcWith(saved);
    const factory = () => ({ dispose: vi.fn() } as unknown as DaemonClient);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc, factory);
    try {
      await manager.ready;
      const original = manager.get("a");
      const invoke = ipc.invoke;
      let finish!: () => void;
      ipc.invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
        command === "hosts_remove"
          ? new Promise<T>(resolve => { finish = () => resolve(true as T); })
          : invoke<T>(command, args);

      const removing = manager.remove("a");
      if (scenario === "replaced") {
        saved.shift();
        await manager.refresh();
        expect(original.dispose).toHaveBeenCalledTimes(1);
      }
      const id = scenario === "other" ? "c" : "a";
      await manager.add({ host_id: id, direct_addr: host(id).direct_addr, pairing_code: "code" });
      const registered = manager.get(id);
      const notify = vi.fn();
      manager.subscribe(notify);
      finish();
      await removing;

      expect(manager.has("a")).toBe(scenario !== "other");
      expect(manager.get(id)).toBe(registered);
      expect(registered.dispose).not.toHaveBeenCalled();
      expect(manager.hosts().map(item => item.host_id).sort()).toEqual([id, "b"].sort());
      expect(notify).toHaveBeenCalledTimes(scenario === "other" ? 1 : 0);
      if (scenario === "other") expect(original.dispose).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it.each(["refresh", "add"])("ignores an old list error after a successful %s but reports a current failure", async action => {
    const ipc = ipcWith([]);
    const manager = new HostClientManager(new MockDaemonClient({ resourceIntervalMs: 0 }), ipc,
      () => new MockDaemonClient({ resourceIntervalMs: 0 }));
    try {
      await manager.ready;
      const invoke = ipc.invoke;
      let fail!: () => void;
      const error = new Error("host list unavailable");
      ipc.invoke = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
        command === "hosts_list"
          ? new Promise<T>((_, reject) => { fail = () => reject(error); })
          : invoke<T>(command, args);
      const older = manager.refresh();
      if (action === "refresh") {
        ipc.invoke = ipcWith([host("new")]).invoke;
        await manager.refresh();
      } else {
        await manager.add({ host_id: "new", direct_addr: host("new").direct_addr, pairing_code: "code" });
      }
      const snapshot = manager.hosts();
      fail();
      await expect(older).resolves.toBeUndefined();
      expect(manager.hosts()).toBe(snapshot);
      expect(manager.has("new")).toBe(true);
      ipc.invoke = async () => { throw error; };
      await expect(manager.refresh()).rejects.toBe(error);
    } finally {
      manager.dispose();
    }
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
