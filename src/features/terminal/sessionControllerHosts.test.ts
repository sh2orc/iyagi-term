import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionController } from "./sessionController";
import * as activity from "./activity";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import type { DaemonClient } from "../daemon/client";
import { HostClientManager, type HostDescriptor } from "../bridge/hostClients";
import type { IpcAdapter } from "../bridge/ipc";
import { MockDaemonClient } from "../daemon/mockClient";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { makeLeaf } from "./splitTree";
import { SHELL_CPU_SLOTS, SHELL_RESERVATION_BYTES } from "./hostPlacement";
import { RpcClientError } from "../daemon/client";
import { decodeWorkspace, encodeWorkspace, WORKSPACE_STORAGE_KEY_V3 } from "../../store/workspaceStorage";
import { t } from "../../i18n";
import { workloadHostId } from "../../store/workloadMemory";
import { useNotificationStore } from "../notifications/notificationStore";

function terminalLike(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => callback?.(),
    resize: () => undefined,
    reset: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

function registry(): TerminalRegistry {
  return new TerminalRegistry({
    createTerminal: () => terminalLike(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe("SessionController multi-host routing", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
  });
  afterEach(() => {
    useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [], remoteHostSamples: {} });
    vi.unstubAllGlobals();
  });

  it.each([
    ["replacement", true], ["re-registration", true],
    ["replacement", false], ["re-registration", false],
  ] as const)("does not send a launch after %s during host lookup (reserved: %s)", async (change, reserved) => {
    let finish!: (value: { os: string; home_dir: string }) => void;
    const info = new Promise<{ os: string; home_dir: string }>((resolve) => { finish = resolve; });
    const oldLaunch = vi.fn();
    const newLaunch = vi.fn();
    const oldClient = { hostInfo: () => info, workloadLaunch: oldLaunch, workloadLaunchReservedShell: oldLaunch } as unknown as DaemonClient;
    const replacement = { workloadLaunch: newLaunch, workloadLaunchReservedShell: newLaunch } as unknown as DaemonClient;
    let current = oldClient;
    let registration = Symbol();
    const hosts = { get: () => current, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: new MockDaemonClient({ resourceIntervalMs: 0 }), hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote", reserved);
      if (change === "replacement") current = replacement;
      else registration = Symbol();
      finish({ os: "linux", home_dir: "/home/remote" });
      await flush();
      expect(oldLaunch).not.toHaveBeenCalled();
      expect(newLaunch).not.toHaveBeenCalled();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBeUndefined();
    } finally { controller.dispose(); }
  });

  it.each(["replacement", "re-registration"])("does not attach a late ordinary shell to a new host after %s", async change => {
    let finish!: () => void;
    const launch = vi.fn(() => new Promise(resolve => {
      finish = () => resolve({ workload_id: "old-workload", session_id: "old-session", state: "RUNNING" });
    }));
    const attach = vi.fn();
    let current = { hostInfo: async () => ({ os: "linux", home_dir: "/remote" }),
      workloadLaunch: launch, sessionAttach: attach } as unknown as DaemonClient;
    let registration = Symbol();
    const hosts = { get: () => current, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: new MockDaemonClient({ resourceIntervalMs: 0 }), hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote");
      await flush();
      expect(launch).toHaveBeenCalledTimes(1);
      if (change === "replacement") current = { sessionAttach: attach } as unknown as DaemonClient;
      else registration = Symbol();
      finish();
      await flush();
      expect(attach).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ phase: "failed", sessionId: null });
    } finally { controller.dispose(); }
  });

  it.each(["replacement", "re-registration"])("marks an in-flight reserved launch uncertain on %s", async change => {
    let finish!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => { finish = resolve; });
    const launch = vi.fn(() => pending);
    const cancelReplacement = vi.fn();
    const oldClient = { hostInfo: async () => ({ os: "linux", home_dir: "/home/remote" }),
      workloadLaunchReservedShell: launch, workloadCancel: cancelReplacement } as unknown as DaemonClient;
    const replacement = { workloadCancel: cancelReplacement } as unknown as DaemonClient;
    let current = oldClient;
    let registration = Symbol();
    const hosts = { get: () => current, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: new MockDaemonClient({ resourceIntervalMs: 0 }), hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote", true);
      await flush();
      expect(launch).toHaveBeenCalledTimes(1);
      if (change === "replacement") current = replacement;
      else registration = Symbol();
      finish({ workload_id: "w", session_id: "s", state: "RUNNING", effective_policy: { reservation_bytes: "0", cpu_slots: 0 } });
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBe(true);
      expect(pane.sessionId).toBeNull();
      expect(cancelReplacement).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(["unchanged", "reconnected", "unavailable"] as const)("checks the selected transport generation after host lookup (%s)", async (state) => {
    let finish!: (value: { os: string; home_dir: string }) => void;
    const info = new Promise<{ os: string; home_dir: string }>((resolve) => { finish = resolve; });
    let generation = 4;
    const launch = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [] }));
    const remote = {
      hostInfo: () => info,
      transportStatus: state === "unavailable" ? undefined : async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation }),
      workloadLaunchReservedShell: launch,
      sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })),
    } as unknown as DaemonClient;
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: new MockDaemonClient({ resourceIntervalMs: 0 }), hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote", true, undefined, undefined, false, undefined, undefined, 4);
      if (state === "reconnected") generation += 1;
      finish({ os: "linux", home_dir: "/home/remote" });
      await flush();
      expect(launch).toHaveBeenCalledTimes(state === "unchanged" ? 1 : 0);
      // The client binds the launch to the placement's connection (daemon-checked).
      if (state === "unchanged") expect(launch).toHaveBeenCalledWith(expect.anything(), 4);
      if (state !== "unchanged") {
        const pane = Object.values(useWorkbenchStore.getState().panes)[0];
        expect(pane.phase).toBe("failed");
        expect(pane.reservedLaunchUncertain).toBeUndefined();
        if (state === "reconnected") expect(pane.error).toContain(t("hosts.reservationConnectionChanged"));
      }
    } finally { controller.dispose(); }
  });

  it("treats a daemon-side connection mismatch as a definite failure without replay", async () => {
    const launch = vi.fn(async () => {
      throw new RpcClientError("INVALID_STATE", "the connection changed since placement", false, { reason_code: "connection_changed" });
    });
    const remote = {
      hostInfo: async () => ({ os: "linux", home_dir: "/home/remote" }),
      transportStatus: async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 4 }),
      workloadLaunchReservedShell: launch,
    } as unknown as DaemonClient;
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote", true, undefined, undefined, false, undefined, undefined, 4);
      await flush();
      expect(launch).toHaveBeenCalledTimes(1);
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      // Rejected before any side effect: nothing to reconcile, so not uncertain.
      expect(pane).toMatchObject({ phase: "failed", reservedLaunchUncertain: false, sessionId: null });
      expect(pane.error).toContain(t("hosts.reservationConnectionChanged"));
    } finally { controller.dispose(); local.dispose(); }
  });

  it("sends the placement CPU and memory requirements to the selected host's reserved RPC", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const ordinary = vi.fn();
    const reserved = vi.fn(async (request: LaunchRequest) => ({
      workload_id: "reserved", session_id: "reserved-session", state: "RUNNING" as const,
      effective_policy: request.policy, missing_capabilities: [],
    }));
    const remote = {
      hostInfo: async () => ({ os: "linux", home_dir: "/home/remote" }),
      workloadLaunch: ordinary, workloadLaunchReservedShell: reserved,
      sessionAttach: vi.fn(async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })),
    } as unknown as DaemonClient;
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      expect(controller.newTerminal({ program: "/bin/bash", argv: [], label: "bash" }, "remote", true)).toBe(true);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(reserved.mock.calls[0][0].policy).toMatchObject({
        reservation_bytes: String(SHELL_RESERVATION_BYTES), cpu_slots: SHELL_CPU_SLOTS,
      });
      expect(ordinary).not.toHaveBeenCalled();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.workloadId).toBe("reserved");
      expect(pane.reservedLaunchUncertain).toBe(false);
    } finally {
      controller.dispose();
      local.dispose();
    }
  });

  it("sends the selected CPU slots to the reserved launch and remembers them", async () => {
    const reserved = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [] }));
    const client = { workloadLaunchReservedShell: reserved, sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2)).toBe(true);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(reserved.mock.calls[0][0].policy.cpu_slots).toBe(2);
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.reservedCpuSlots).toBe(2);
    } finally { controller.dispose(); }
  });

  it("sends the requested memory to the atomic reservation and keeps it with CPU and GPU requirements", async () => {
    const gpu = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [], gpu_device_id: "mock-gpu" }));
    const client = { workloadLaunchReservedShellGpu: gpu, sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, true, 4 * 1024 ** 3)).toBe(true);
      await flush();
      expect(gpu).toHaveBeenCalledTimes(1);
      expect(gpu.mock.calls[0][0].policy).toMatchObject({ reservation_bytes: String(4 * 1024 ** 3), cpu_slots: 2 });
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.reservedMemoryBytes).toBe(4 * 1024 ** 3);
      expect(pane.reservedGpu).toBe(true);
    } finally { controller.dispose(); }
  });

  it("does not bypass a memory reservation rejection", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn(async () => { throw new RpcClientError("BUSY", "insufficient memory", true); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, false, 4 * 1024 ** 3);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].phase).toBe("failed");
    } finally { controller.dispose(); }
  });

  it("sends combined memory, CPU, GPU and journal disk requirements to the resources RPC", async () => {
    const ordinary = vi.fn();
    const gpuOnly = vi.fn();
    const resources = vi.fn(async (request: LaunchRequest, disk: number, _gpu: boolean, _arch?: string) => ({
      workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy,
      missing_capabilities: [], gpu_device_id: "mock-gpu", disk_reservation: { mount: "/journal", bytes: String(disk) },
    }));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellGpu: gpuOnly, workloadLaunchReservedShellResources: resources, sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, "aarch64", 2, true, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(resources.mock.calls[0][0].policy).toMatchObject({ cpu_slots: 2, reservation_bytes: String(4 * 1024 ** 3) });
      // No placement generation: the launch is not bound to a connection.
      expect(resources.mock.calls[0].slice(1)).toEqual([1024 ** 3, true, "aarch64", undefined]);
      expect(ordinary).not.toHaveBeenCalled();
      expect(gpuOnly).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].reservedDiskBytes).toBe(1024 ** 3);
    } finally { controller.dispose(); }
  });

  it.each(["request", "reply"] as const)("recovers a lost combined-reservation %s with one execution", async (lost) => {
    const ordinary = vi.fn();
    const executions = new Set<string>();
    let calls = 0;
    const resources = vi.fn(async (request: LaunchRequest, disk: number, _gpu: boolean, _architecture?: string) => {
      const first = ++calls === 1;
      if (!(first && lost === "request")) executions.add(request.request_id);
      if (first) throw new RpcClientError("DAEMON_UNAVAILABLE", "transport lost", true);
      return { workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy,
        missing_capabilities: [], gpu_device_id: "mock-gpu", disk_reservation: { mount: "/journal", bytes: String(disk) } };
    });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellResources: resources, sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, "aarch64", 2, true, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledTimes(2);
      expect(resources.mock.calls[1]).toEqual(resources.mock.calls[0]);
      expect(executions.size).toBe(1);
      expect(ordinary).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ workloadId: "w", reservedLaunchUncertain: false });
    } finally { controller.dispose(); }
  });

  it.each(["replacement", "re-registration"])("does not replay a lost combined reservation after %s", async change => {
    let reject!: (reason: unknown) => void;
    const resources = vi.fn(() => new Promise<never>((_resolve, fail) => { reject = fail; }));
    const replacementResources = vi.fn();
    const remote = { hostInfo: async () => ({ os: "linux", home_dir: "/tmp" }),
      transportStatus: async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 }),
      workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    let current = remote;
    let registration = Symbol();
    const hosts = { get: () => current, registrationToken: () => registration } as unknown as HostClientManager;
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "remote", true, undefined, 2, false, 4 * 1024 ** 3, 1024 ** 3, 1);
      await flush();
      if (change === "replacement") current = { workloadLaunchReservedShellResources: replacementResources } as unknown as DaemonClient;
      else registration = Symbol();
      reject(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true));
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(replacementResources).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].reservedLaunchUncertain).toBe(true);
    } finally { controller.dispose(); local.dispose(); }
  });

  it("does not replay a lost remote reservation when the transport generation is unknown", async () => {
    const resources = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true))
      .mockResolvedValueOnce({ workload_id: "different-daemon", session_id: "s", state: "RUNNING" });
    // The client object can survive a transport reconnect to a different daemon.
    const remote = { hostInfo: async () => ({ os: "linux", home_dir: "/tmp" }), workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "remote", true, undefined, 2, false, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ phase: "failed", reservedLaunchUncertain: true });
    } finally { controller.dispose(); local.dispose(); }
  });

  it("does not replay a lost combined reservation after the transport generation changes", async () => {
    let generation = 1;
    const resources = vi.fn(async () => {
      generation = 2;
      throw new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true);
    });
    const client = {
      transportStatus: async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false, generation }),
      workloadLaunchReservedShellResources: resources,
    } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, false, 4 * 1024 ** 3, 1024 ** 3, 1);
      await flush();
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ phase: "failed", reservedLaunchUncertain: true });
    } finally { controller.dispose(); }
  });

  it("keeps a combined reservation uncertain when replay is rejected and never tries a different shell", async () => {
    const ordinary = vi.fn();
    const resources = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true))
      .mockRejectedValueOnce(new RpcClientError("CWD_UNAVAILABLE", "cwd unavailable"));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, false, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(resources).toHaveBeenCalledTimes(2);
      expect(resources.mock.calls[1]).toEqual(resources.mock.calls[0]);
      expect(pane).toMatchObject({ phase: "failed", reservedLaunchUncertain: true });
      controller.retryPane(pane.leafId);
      await flush();
      expect(resources).toHaveBeenCalledTimes(2);
      expect(ordinary).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("does not cancel a combined reservation replay that is still starting", async () => {
    const cancel = vi.fn();
    const resources = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true))
      .mockResolvedValueOnce({ workload_id: "w", session_id: "s", state: "STARTING" });
    const client = { workloadLaunchReservedShellResources: resources, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, false, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledTimes(2);
      expect(cancel).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ phase: "failed", reservedLaunchUncertain: true });
    } finally { controller.dispose(); }
  });

  it("does not fall back when the journal disk reservation is unsupported or insufficient", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn();
    const resources = vi.fn(async () => { throw new RpcClientError("BUSY", "insufficient disk", true); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, false, undefined, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
      expect(reserved).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].phase).toBe("failed");
    } finally { controller.dispose(); }
  });

  it.each([
    ["WAIT_CPU_SLOTS", "hosts.reasonCpuFull"],
    ["WAIT_MEMORY_HEADROOM", "hosts.reasonMemoryFull"],
    ["PLACEMENT_GPU_INSUFFICIENT", "hosts.reasonGpuFull"],
    ["PLACEMENT_DISK_INSUFFICIENT", "hosts.reasonDiskFull"],
  ] as const)("shows reservation rejection %s without launching an ordinary shell", async (reason, key) => {
    const ordinary = vi.fn();
    const resources = vi.fn(async () => { throw new RpcClientError("BUSY", "internal admission error", true, { reason_code: reason }); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, true, 4 * 1024 ** 3, 1024 ** 3);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toContain(t(key));
      expect(pane.reservedLaunchUncertain).toBe(false);
      expect(resources).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("keeps a combined reservation uncertain after a post-spawn journal failure", async () => {
    const ordinary = vi.fn();
    const resources = vi.fn(async () => { throw new RpcClientError("JOURNAL_LIMIT", "journal open failed"); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellResources: resources } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2, true, 4 * 1024 ** 3, 1024 ** 3)).toBe(true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBe(true);
      expect(pane).toMatchObject({ reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 });
      expect(decodeWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY_V3))?.panes[pane.leafId]?.reservedLaunchUncertain).toBe(true);
      controller.retryPane(pane.leafId);
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(["rejected", "unconfirmed"] as const)("keeps an ordinary terminal attached when termination is %s and closes it on retry", async outcome => {
    const cancel = vi.fn();
    if (outcome === "rejected") cancel.mockRejectedValueOnce(new Error("offline"));
    else cancel.mockResolvedValueOnce({ state: "RUNNING" });
    cancel.mockResolvedValueOnce({ state: "STOPPING" });
    const detach = vi.fn(async () => undefined);
    const unsubscribe = vi.fn();
    const client = { workloadCancel: cancel, sessionDetach: detach, sessionUnsubscribe: unsubscribe } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "terminal", root: makeLeaf("leaf", "view", "session", "local") }],
      panes: { leaf: { leafId: "leaf", viewId: "view", sessionId: "session", workloadId: "workload",
        title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false } },
      activeTabId: "tab", focusedLeafId: "leaf", toast: null,
    });
    try {
      await controller.confirmClosePanes(["leaf"], true, "tab");
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ viewId: "view", phase: "live" });
      expect(useWorkbenchStore.getState().activeTabId).toBe("tab");
      expect(useWorkbenchStore.getState().toast).toContain(t("terminal.close.unconfirmed"));
      if (outcome === "rejected") expect(useWorkbenchStore.getState().toast).toContain("offline");
      expect(detach).not.toHaveBeenCalled();
      expect(unsubscribe).not.toHaveBeenCalled();

      await controller.confirmClosePanes(["leaf"], true, "tab");
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(detach).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
    } finally { controller.dispose(); }
  });

  it.each([["accepted", true], ["failed", true], ["accepted", false], ["failed", false]] as const)("shares a pending reserved-pane cancellation when it is %s (terminate: %s)", async (outcome, terminateAgain) => {
    let resolve!: (value: { state: "STOPPING" }) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<{ state: "STOPPING" }>((ok, fail) => { resolve = ok; reject = fail; });
    const cancel = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ state: "STOPPING" });
    const detach = vi.fn(async () => undefined);
    const client = { workloadCancel: cancel, sessionDetach: detach, sessionUnsubscribe: vi.fn() } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "terminal", root: makeLeaf("leaf", "view", "session", "local") }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "local", sessionId: "session", workloadId: "workload", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    const first = controller.closePane("leaf", true);
    let secondFinished = false;
    const second = controller.closePane("leaf", terminateAgain).then(() => { secondFinished = true; });
    try {
      await flush();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(secondFinished).toBe(false);
      expect(detach).not.toHaveBeenCalled();
      if (outcome === "accepted") resolve({ state: "STOPPING" });
      else reject(new Error("cancel unavailable"));
      await Promise.all([first, second]);
      if (outcome === "accepted") {
        expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
      } else {
        expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ workloadId: "workload", reservedGpu: true, reservedDiskBytes: 1024 ** 3 });
        await controller.closePane("leaf", true);
        expect(cancel).toHaveBeenCalledTimes(2);
        expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
      }
    } finally {
      resolve({ state: "STOPPING" });
      await Promise.allSettled([first, second]);
      controller.dispose();
    }
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["missing state", {}],
    ["running", { state: "RUNNING" }],
    ["queued", { state: "QUEUED" }],
    ["starting", { state: "STARTING" }],
  ])("keeps a memory-and-disk reservation when cancellation returns %s", async (_kind, response) => {
    const cancel = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce({ state: "STOPPING" });
    const detach = vi.fn(async () => undefined);
    const client = { workloadCancel: cancel, sessionDetach: detach, sessionUnsubscribe: vi.fn() } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "terminal", root: makeLeaf("leaf", "view", "session", "local") }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "local", sessionId: "session", workloadId: "workload", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.closePane("leaf", true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ workloadId: "workload", reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 });
      expect(detach).not.toHaveBeenCalled();
      await controller.closePane("leaf", true);
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
    } finally { controller.dispose(); }
  });

  it.each(["STOPPING", "DRAINING", "SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"] as const)("accepts confirmed cancellation state %s for a memory-and-disk reservation", async (state) => {
    const cancel = vi.fn(async () => ({ state }));
    const client = { workloadCancel: cancel, sessionDetach: vi.fn(async () => undefined), sessionUnsubscribe: vi.fn() } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "terminal", root: makeLeaf("leaf", "view", "session", "local") }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "local", sessionId: "session", workloadId: "workload", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.closePane("leaf", true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
    } finally { controller.dispose(); }
  });

  it("keeps a combined-resource pane open when cancellation fails so it can be retried", async () => {
    const cancel = vi.fn().mockRejectedValueOnce(new Error("cancel unavailable")).mockResolvedValueOnce({ state: "STOPPING" });
    const detach = vi.fn(async () => undefined);
    const unsubscribe = vi.fn();
    const client = { workloadCancel: cancel, sessionDetach: detach, sessionUnsubscribe: unsubscribe } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "terminal", root: makeLeaf("leaf", "view", "session", "local") }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "local", sessionId: "session", workloadId: "workload", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.closePane("leaf", true);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ workloadId: "workload", reservedGpu: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 });
      expect(detach).not.toHaveBeenCalled();
      expect(unsubscribe).not.toHaveBeenCalled();

      await controller.closePane("leaf", true);
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(useWorkbenchStore.getState().panes.leaf).toBeUndefined();
    } finally { controller.dispose(); }
  });

  it.each([
    { mount: "/journal", bytes: "1" },
    { mount: "   ", bytes: String(1024 ** 3) },
    { mount: "/journal\0other", bytes: String(1024 ** 3) },
  ])("cancels a resources launch whose returned disk reservation differs or has an invalid mount (%j)", async diskReservation => {
    const cancel = vi.fn(async () => ({ state: "STOPPING" as const }));
    const resources = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [], disk_reservation: diskReservation }));
    const client = { workloadLaunchReservedShellResources: resources, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, false, undefined, 1024 ** 3);
      await flush();
      expect(resources).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "w" }));
      expect(Object.values(useWorkbenchStore.getState().panes)[0].reservedLaunchUncertain).toBe(true);
    } finally { controller.dispose(); }
  });

  it("keeps a mismatched reservation uncertain when cancellation never replies", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const cancel = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const resources = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [], disk_reservation: { mount: "/journal", bytes: "1" } }));
    const client = { workloadLaunchReservedShellResources: resources, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, false, undefined, 1024 ** 3);
      await flush();
      expect(cancel).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBe(true);
      controller.retryPane(pane.leafId);
      await flush();
      expect(resources).toHaveBeenCalledTimes(1);
      finish();
      await flush();
      expect(useWorkbenchStore.getState().panes[pane.leafId].reservedLaunchUncertain).toBe(true);
      expect(resources).toHaveBeenCalledTimes(1);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it("uses the GPU-specific RPC and never falls back to an ordinary shell", async () => {
    const ordinary = vi.fn();
    const gpu = vi.fn(async (request: LaunchRequest, _architecture?: string) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [], gpu_device_id: "mock-gpu-0" }));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShellGpu: gpu, sessionAttach: vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 })) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, "aarch64", 2, true)).toBe(true);
      await flush();
      expect(gpu).toHaveBeenCalledTimes(1);
      expect(gpu.mock.calls[0][0].policy.cpu_slots).toBe(2);
      expect(gpu.mock.calls[0][1]).toBe("aarch64");
      expect(ordinary).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].reservedGpu).toBe(true);
    } finally { controller.dispose(); }
  });

  it("does not use an older daemon's ordinary or CPU-only launch for a GPU requirement", async () => {
    const ordinary = vi.fn();
    const cpu = vi.fn();
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: cpu } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, true);
      await flush();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].phase).toBe("failed");
      expect(ordinary).not.toHaveBeenCalled();
      expect(cpu).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each([undefined, "", "   ", "gpu\0other"])("cancels a GPU launch if the reserved device ID is unusable (%j)", async deviceId => {
    const cancel = vi.fn(async () => ({ state: "STOPPING" as const }));
    const gpu = vi.fn(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [], gpu_device_id: deviceId }));
    const client = { workloadLaunchReservedShellGpu: gpu, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, undefined, true);
      await flush();
      expect(gpu).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "w" }));
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBe(true);
    } finally { controller.dispose(); }
  });

  it("rejects invalid or unreserved CPU requirements before creating a pane", () => {
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    try {
      const shell = { program: "/bin/sh", argv: [], label: "sh" };
      expect(controller.newTerminal(shell, "local", false, undefined, 2)).toBe(false);
      for (const slots of [0, -1, 1.5, 1025, NaN]) {
        expect(controller.newTerminal(shell, "local", true, undefined, slots)).toBe(false);
      }
      expect(Object.values(useWorkbenchStore.getState().panes)).toHaveLength(0);
    } finally { controller.dispose(); }
  });

  it("sends the requested architecture to the guarded RPC without falling back", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn();
    const guarded = vi.fn(async (_request: LaunchRequest, _architecture: string) => { throw new RpcClientError("CAPABILITY_UNAVAILABLE", "architecture mismatch"); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadLaunchReservedShellArch: guarded } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, "aarch64", 2)).toBe(true);
      await flush();
      expect(guarded).toHaveBeenCalledTimes(1);
      expect(guarded.mock.calls[0][0].policy.cpu_slots).toBe(2);
      expect(guarded.mock.calls[0][1]).toBe("aarch64");
      expect(ordinary).not.toHaveBeenCalled();
      expect(reserved).not.toHaveBeenCalled();
      expect(Object.values(useWorkbenchStore.getState().panes)[0].phase).toBe("failed");
    } finally {
      controller.dispose();
    }
  });

  it.each([false, true])("does not bypass a CPU headroom rejection (architecture required: %s)", async (guarded) => {
    const ordinary = vi.fn();
    const reject = () => { throw new RpcClientError("BUSY", "current CPU headroom is required", true); };
    const reserved = vi.fn(async () => reject());
    const reservedArch = vi.fn(async () => reject());
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadLaunchReservedShellArch: reservedArch } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, guarded ? "aarch64" : undefined);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedLaunchUncertain).toBe(false);
      expect(pane.error).toContain("CPU headroom");
      expect(ordinary).not.toHaveBeenCalled();
      expect(reserved).toHaveBeenCalledTimes(guarded ? 0 : 1);
      expect(reservedArch).toHaveBeenCalledTimes(guarded ? 1 : 0);
    } finally {
      controller.dispose();
    }
  });

  it.each(["missing", "old"])("does not drop an architecture requirement when support is %s", async (kind) => {
    const ordinary = vi.fn();
    const reserved = vi.fn();
    const guarded = vi.fn(async () => { throw new RpcClientError("INVALID_ARGUMENT", "unknown method workload.launch_reserved_shell_arch"); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, ...(kind === "old" ? { workloadLaunchReservedShellArch: guarded } : {}) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, "aarch64");
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedArchitecture).toBe("aarch64");
      expect(ordinary).not.toHaveBeenCalled();
      expect(reserved).not.toHaveBeenCalled();
      expect(guarded).toHaveBeenCalledTimes(kind === "old" ? 1 : 0);
      controller.retryPane(pane.leafId);
      await flush();
      expect(reserved).not.toHaveBeenCalled();
      expect(ordinary).not.toHaveBeenCalled();
      expect(guarded).toHaveBeenCalledTimes(kind === "old" ? 2 : 0);
    } finally {
      controller.dispose();
    }
  });

  it.each(["missing", "old"])("fails without ordinary launch when reservation support is %s", async (kind) => {
    const ordinary = vi.fn();
    const reserved = vi.fn(async () => { throw new RpcClientError("INVALID_ARGUMENT", "unknown method workload.launch_reserved_shell"); });
    const client = { workloadLaunch: ordinary, ...(kind === "old" ? { workloadLaunchReservedShell: reserved } : {}) } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2)).toBe(true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.reservedCpuSlots).toBe(2);
      expect(pane.error).toMatch(kind === "old" ? /unknown method/ : /reservation is unavailable/);
      expect(ordinary).not.toHaveBeenCalled();
      controller.retryPane(pane.leafId);
      await flush();
      expect(ordinary).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().panes[pane.leafId].phase).toBe("failed");
    } finally {
      controller.dispose();
    }
  });

  it("keeps the reserved RPC and resource policy when retrying a rejected cwd", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("CWD_UNAVAILABLE", "missing"))
      .mockImplementationOnce(async (request: LaunchRequest) => ({
        workload_id: "w", session_id: "s", state: "RUNNING", effective_policy: request.policy, missing_capabilities: [],
      }));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      launchInAvailableCwd(request: LaunchRequest, fallback: string[], host: string, reserved: boolean): Promise<unknown>;
    };
    const request = { request_id: "first", cwd: "/missing", policy: {
      reservation_bytes: String(SHELL_RESERVATION_BYTES), cpu_slots: 2,
    } } as unknown as LaunchRequest;
    try {
      await internal.launchInAvailableCwd(request, ["/tmp"], "local", true);
      expect(reserved).toHaveBeenCalledTimes(2);
      expect(reserved.mock.calls[1][0]).toMatchObject({ cwd: "/tmp", policy: request.policy });
      expect(reserved.mock.calls[1][0].request_id).not.toBe("first");
      expect(ordinary).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("keeps the architecture guard when retrying a rejected cwd", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn();
    const guarded = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("CWD_UNAVAILABLE", "missing"))
      .mockImplementationOnce(async (request: LaunchRequest) => ({ workload_id: "w", session_id: "s", state: "RUNNING", effective_policy: request.policy, missing_capabilities: [] }));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadLaunchReservedShellArch: guarded } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { launchInAvailableCwd(request: LaunchRequest, fallback: string[], host: string, reserved: boolean, architecture: "aarch64"): Promise<unknown> };
    const request = { request_id: "first", cwd: "/missing", policy: { reservation_bytes: String(SHELL_RESERVATION_BYTES), cpu_slots: SHELL_CPU_SLOTS } } as unknown as LaunchRequest;
    try {
      await internal.launchInAvailableCwd(request, ["/tmp"], "local", true, "aarch64");
      expect(guarded).toHaveBeenCalledTimes(2);
      expect(guarded.mock.calls[1][0]).toMatchObject({ cwd: "/tmp", policy: request.policy });
      expect(guarded.mock.calls[1][1]).toBe("aarch64");
      expect(reserved).not.toHaveBeenCalled();
      expect(ordinary).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it.each(["memory", "cpu"] as const)("rejects and cancels a reserved launch whose effective %s differs", async (resource) => {
    const cancel = vi.fn(async () => ({ state: "STOPPING" as const }));
    const ordinary = vi.fn();
    const reserved = vi.fn(async (request: LaunchRequest) => ({
      workload_id: "mismatched", session_id: "session", state: "RUNNING" as const,
      effective_policy: { ...request.policy, ...(resource === "memory" ? { reservation_bytes: "1" } : { cpu_slots: 1 }) }, missing_capabilities: [],
    }));
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true, undefined, 2);
      await flush();
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "mismatched" }));
      expect(ordinary).not.toHaveBeenCalled();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toMatch(/did not match/);
      controller.retryPane(pane.leafId);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
    }
  });

  it("does not start another shell after an ambiguous reserved launch response", async () => {
    const ordinary = vi.fn();
    const reserved = vi.fn(async () => { throw new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true); });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toMatch(/outcome.*unknown/i);
      controller.retryPane(pane.leafId);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("does not retry a reserved shell when a spawn error may follow process creation", async () => {
    const reserved = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("SPAWN_FAILED", "pty spawn failed", false, { reason_code: "spawn_program_failed" }))
      .mockImplementation(async (request: LaunchRequest) => ({ workload_id: "second", session_id: "second-session", state: "RUNNING", effective_policy: request.policy, missing_capabilities: [] }));
    const ordinary = vi.fn();
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/opt/custom-shell", argv: [], label: "custom" }, "local", true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(pane.reservedLaunchUncertain).toBe(true);
      controller.retryPane(pane.leafId);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("records a pending reserved launch before sending and clears it on definite rejection", async () => {
    let rejectRequest!: (reason: unknown) => void;
    const reserved = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectRequest = reject; }));
    const client = { workloadLaunch: vi.fn(), workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      const restored = decodeWorkspace(encodeWorkspace(useWorkbenchStore.getState()));
      expect(restored?.panes[pane.leafId]?.reservedLaunchUncertain).toBe(true);
      rejectRequest(new RpcClientError("BUSY", "no slot", true));
      await flush();
      expect(useWorkbenchStore.getState().panes[pane.leafId].reservedLaunchUncertain).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it.each(["terminate", "detach", "ungroup", "close-all"] as const)("keeps a pending reservation and its recovery record during %s", async (action) => {
    let rejectRequest!: (reason: unknown) => void;
    const reserved = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectRequest = reject; }));
    const client = { workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      const initial = useWorkbenchStore.getState();
      const pane = Object.values(initial.panes)[0];
      const tabId = initial.activeTabId!;
      if (action === "ungroup") await controller.ungroupTab(tabId);
      else if (action === "close-all") await controller.confirmClosePanes([pane.leafId], true, undefined, true);
      else await controller.closePane(pane.leafId, action === "terminate");
      const current = useWorkbenchStore.getState();
      expect(current.panes[pane.leafId]?.reservedLaunchUncertain).toBe(true);
      expect(decodeWorkspace(encodeWorkspace(current))?.panes[pane.leafId]?.reservedLaunchUncertain).toBe(true);
      expect(decodeWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY_V3) ?? "")?.panes[pane.leafId]?.reservedLaunchUncertain).toBe(true);
      expect(current.tabs.some((tab) => tab.id === tabId)).toBe(true);
      rejectRequest(new RpcClientError("BUSY", "no slot", true));
      await flush();
      expect(useWorkbenchStore.getState().panes[pane.leafId]?.reservedLaunchUncertain).toBe(false);
      await controller.closePane(pane.leafId);
      expect(useWorkbenchStore.getState().panes[pane.leafId]).toBeUndefined();
    } finally { controller.dispose(); }
  });

  it("does not send a reserved launch when the pending state cannot be saved", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    const reserved = vi.fn();
    const ordinary = vi.fn();
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toMatch(/workspace storage is unavailable/);
      expect(pane.reservedLaunchUncertain).toBe(false);
      expect(reserved).not.toHaveBeenCalled();
      expect(ordinary).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it.each(["missing-id", "missing-session", "cancel-failed"])("retains an uncertain result when %s", async (kind) => {
    const ordinary = vi.fn();
    const cancel = vi.fn(async () => { throw new Error("connection lost"); });
    const reserved = vi.fn(async (request: LaunchRequest) => kind === "missing-id"
      ? { session_id: "session", state: "RUNNING", effective_policy: request.policy }
      : { workload_id: "reserved", session_id: kind === "missing-session" ? null : "session", state: "RUNNING", effective_policy: { ...request.policy, cpu_slots: 0 } });
    const client = { workloadLaunch: ordinary, workloadLaunchReservedShell: reserved, workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/tmp" } });
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local", true);
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.reservedLaunchUncertain).toBe(true);
      expect(pane.error).toMatch(/outcome.*unknown/i);
      expect(cancel).toHaveBeenCalledTimes(kind === "missing-id" ? 0 : 1);
      controller.retryPane(pane.leafId);
      await flush();
      expect(reserved).toHaveBeenCalledTimes(1);
      expect(ordinary).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("isolates and expires remote resource samples independently", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await client.systemSnapshot();
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const localHost = snapshot.host;
    const remoteA = { ...localHost, monotonic_ms: 101 };
    const remoteB = { ...localHost, monotonic_ms: 202 };
    const sample = (host: typeof localHost) => ({ kind: "resource.snapshot", payload: { host, usage: [], revision: 1, pressure: host.pressure, cpu_pressure: host.cpu_pressure } });
    vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ host: localHost, remoteHostSamples: {} });
      internal.handleEventForHost(sample(remoteA), "a");
      internal.handleEventForHost(sample(remoteB), "b");
      expect(useWorkbenchStore.getState().host).toBe(localHost);
      expect(useWorkbenchStore.getState().remoteHostSamples).toEqual({ a: remoteA, b: remoteB });
      vi.advanceTimersByTime(7_000);
      internal.handleEventForHost(sample(remoteA), "a");
      vi.advanceTimersByTime(4_000);
      expect(useWorkbenchStore.getState().remoteHostSamples).toEqual({ a: remoteA });
      vi.advanceTimersByTime(6_000);
      expect(useWorkbenchStore.getState().remoteHostSamples).toEqual({});
      internal.handleEventForHost(sample(remoteA), "a");
      controller.stop();
      expect(useWorkbenchStore.getState().remoteHostSamples).toEqual({});
    } finally {
      controller.dispose();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("expires only the stale host's workload and pane usage and accepts a fresh sample", async () => {
    const previous = useWorkbenchStore.getState();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await client.systemSnapshot();
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void; clearRemoteSample(hostId: string): void };
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `session-${hostId}`, workloadId: "same", title: hostId, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false });
    const workload = (hostId: string) => ({ workload_id: "same", hostId, mode: "managed", state: "RUNNING", usage: null }) as unknown as WorkloadSummary;
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    const sample = (cpu: number) => ({ kind: "resource.snapshot", payload: { host: snapshot.host, revision: 1, usage: [{ workload_id: "same", cpu_cores: metric(cpu), resident_bytes: metric("1024") }] } });
    vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ workloads: [], panes: { local: pane("local"), a: pane("a"), b: pane("b") }, remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
      for (const host of ["local", "a", "b"]) useWorkbenchStore.getState().upsertWorkload(workload(host));
      internal.handleEventForHost(sample(1), "local");
      internal.handleEventForHost(sample(2), "a");
      internal.handleEventForHost(sample(3), "b");
      vi.advanceTimersByTime(7_000);
      internal.handleEventForHost(sample(4), "b");
      vi.advanceTimersByTime(4_000);
      let state = useWorkbenchStore.getState();
      expect(state.remoteHostSamples.a).toBeUndefined();
      expect(state.workloads.find((item) => workloadHostId(item) === "a")?.usage).toBeNull();
      expect(state.panes.a.usage).toBeNull();
      expect(state.panes.local.usage?.cpuCores).toBe(1);
      expect(state.panes.b.usage?.cpuCores).toBe(4);
      internal.handleEventForHost(sample(5), "a");
      state = useWorkbenchStore.getState();
      expect(state.panes.a.usage?.cpuCores).toBe(5);
      internal.clearRemoteSample("a");
      expect(useWorkbenchStore.getState().panes.a.usage).toBeNull();
      expect(useWorkbenchStore.getState().panes.b.usage?.cpuCores).toBe(4);
    } finally { controller.dispose(); client.dispose(); useWorkbenchStore.setState(previous); vi.useRealTimers(); }
  });

  it("updates the matching remote pane when remote workload telemetry arrives", async () => {
    const previous = useWorkbenchStore.getState();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await client.systemSnapshot();
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const pane = (id: string, hostId: string) => ({ leafId: id, viewId: `view-${id}`, hostId, sessionId: `session-${id}`, workloadId: `workload-${id}`, title: id, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false });
    const workload = (id: string, hostId: string) => ({ workload_id: `workload-${id}`, hostId, mode: "managed", state: "RUNNING", usage: null }) as unknown as WorkloadSummary;
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    try {
      useWorkbenchStore.setState({ workloads: [], panes: { local: pane("local", "local"), remote: pane("remote", "remote") } });
      useWorkbenchStore.getState().upsertWorkload(workload("local", "local"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote", "remote"));
      internal.handleEventForHost({ kind: "resource.snapshot", payload: { host: snapshot.host, revision: 1, usage: [{ workload_id: "workload-remote", cpu_cores: metric(2), resident_bytes: metric("1024") }] } }, "remote");
      expect(useWorkbenchStore.getState().panes.remote.usage).toEqual({ cpuCores: 2, residentBytes: 1024 });
      expect(useWorkbenchStore.getState().panes.local.usage).toBeNull();
    } finally { controller.dispose(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["DAEMON_UNAVAILABLE", "BUSY"] as const)("연속 생성 중 첫 셸의 응답이 유실돼도 재시도는 기존 세션만 연결한다 (%s)", async code => {
    const previous = useWorkbenchStore.getState();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const launch = client.workloadLaunch.bind(client);
    const requests = vi.spyOn(client, "workloadLaunch").mockImplementationOnce(async request => {
      await launch(request);
      throw new RpcClientError(code, "reply lost", true, code === "BUSY" ? { reason_code: "rpc_deadline" } : undefined);
    });
    const panes = () => Object.values(useWorkbenchStore.getState().panes);
    try {
      expect(controller.newTerminal()).toBe(true);
      expect(controller.newTerminal()).toBe(true);
      await flush();
      const failed = panes().find(p => p.phase === "failed")!;
      const before = (await client.systemSnapshot()).workloads.map(w => w.session_id).sort();
      expect(new Set(before).size).toBe(2);
      controller.retryPane(failed.leafId);
      controller.retryPane(failed.leafId);
      await flush();
      expect(requests).toHaveBeenCalledTimes(3);
      expect((await client.systemSnapshot()).workloads.map(w => w.session_id).sort()).toEqual(before);
      expect(panes().map(p => p.sessionId).sort()).toEqual(before);
      expect(requests.mock.calls[2][0]).toEqual(requests.mock.calls[0][0]);
    } finally { controller.dispose(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("재생 재시도 시 다른 호스트의 동명 작업이 종료돼도 기존 세션에 다시 붙는다", async () => {
    const previous = useWorkbenchStore.getState();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const launch = vi.spyOn(client, "workloadLaunch");
    const attach = vi.spyOn(client, "sessionAttach");
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "local");
      await flush();
      const pane = Object.values(useWorkbenchStore.getState().panes)[0];
      expect(pane.sessionId).toBeTruthy();
      const local = (await client.systemSnapshot()).workloads.find(w => w.workload_id === pane.workloadId)!;
      const remote = { ...local, hostId: "remote", session_id: "remote-session", state: "SUCCEEDED" as const };
      useWorkbenchStore.setState({ workloads: [remote, local] });
      useWorkbenchStore.getState().panePhase(pane.leafId, "replaying");
      launch.mockClear();
      attach.mockClear();
      controller.retryPane(pane.leafId);
      await flush();
      expect(launch).not.toHaveBeenCalled();
      expect(attach).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().panes[pane.leafId]).toMatchObject({
        sessionId: pane.sessionId, workloadId: pane.workloadId,
      });
    } finally { controller.dispose(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("matches duplicate workload IDs by event host without changing another host", async () => {
    const previous = useWorkbenchStore.getState();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await client.systemSnapshot();
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `session-${hostId}`, workloadId: "same", title: hostId, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false });
    const workload = (hostId: string) => ({ workload_id: "same", hostId, mode: "managed", state: "RUNNING", usage: null }) as unknown as WorkloadSummary;
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    const event = (cpu: number, bytes: string) => ({ kind: "resource.snapshot", payload: { host: snapshot.host, revision: 1, usage: [{ workload_id: "same", cpu_cores: metric(cpu), resident_bytes: metric(bytes) }] } });
    try {
      useWorkbenchStore.setState({ workloads: [], panes: { local: pane("local"), remote: pane("remote") } });
      useWorkbenchStore.getState().upsertWorkload(workload("local"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote"));
      internal.handleEventForHost(event(2, "1024"), "remote");
      expect(useWorkbenchStore.getState().panes.remote.usage).toEqual({ cpuCores: 2, residentBytes: 1024 });
      expect(useWorkbenchStore.getState().panes.local.usage).toBeNull();
      internal.handleEventForHost(event(1, "512"), "local");
      const state = useWorkbenchStore.getState();
      expect(state.panes.local.usage).toEqual({ cpuCores: 1, residentBytes: 512 });
      expect(state.panes.remote.usage).toEqual({ cpuCores: 2, residentBytes: 1024 });
      expect(state.workloads.map((item) => item.usage?.cpu_cores.value)).toEqual([1, 2]);
    } finally { controller.dispose(); client.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("does not apply workload usage to another host or an ambiguous same-host ID", () => {
    const prior = useWorkbenchStore.getState();
    const local = { workload_id: "same", hostId: "local", state: "RUNNING", usage: null } as unknown as WorkloadSummary;
    const remote = { ...local, hostId: "remote" } as WorkloadSummary;
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    const brief = { workload_id: "same", cpu_cores: metric(4), resident_bytes: metric("1024") };
    try {
      useWorkbenchStore.setState({ workloads: [local], workloadById: new Map([["same", local]]) });
      expect(useWorkbenchStore.getState().applyUsage([brief], "remote")).toBe(false);
      expect(useWorkbenchStore.getState().workloads[0].usage).toBeNull();
      useWorkbenchStore.setState({ workloads: [local, { ...local }, remote] });
      expect(useWorkbenchStore.getState().applyUsage([brief], "local")).toBe(false);
      expect(useWorkbenchStore.getState().workloads.map((item) => item.usage)).toEqual([null, null, null]);
    } finally {
      useWorkbenchStore.setState({ workloads: prior.workloads, workloadById: prior.workloadById, workloadBySession: prior.workloadBySession });
    }
  });

  it.each([
    { os: "linux", cwd: "/srv/작업 폴더", expected: "/srv/작업 폴더" },
    { os: "windows", cwd: "D:/work/app", expected: "D:\\work\\app" },
    { os: "linux", cwd: "D:/work/app", expected: "/home/remote" },
    { os: "linux", cwd: "/srv/app", hostId: "other", expected: "/home/remote" },
    { os: "linux", cwd: "/srv/app", override: "/opt/tools", expected: "/opt/tools" },
  ])("launches a remote split in $expected ($os, source $cwd)", async ({ os, cwd, hostId, override, expected }) => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launch = vi.fn(async (request: LaunchRequest) => ({
      workload_id: "w", session_id: "s", state: "RUNNING" as const, effective_policy: request.policy, missing_capabilities: [],
    }));
    const remote = {
      hostInfo: async () => ({ os, home_dir: os === "windows" ? "C:\\Users\\remote" : "/home/remote" }),
      workloadLaunch: launch,
      sessionAttach: async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    };
    const hosts = { get: (id: string) => id === (hostId ?? "remote") ? remote : undefined } as unknown as HostClientManager;
    const controller = new SessionController({ client, hosts, registry: registry(), platform: "darwin" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "tab", root: makeLeaf("leaf", "view", "session", "remote") }],
      activeTabId: "tab", focusedLeafId: "leaf",
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: null, title: "remote", cwd, phase: "live", error: null, usage: null, flowBlocked: false } },
    });
    try {
      expect(controller.splitFocused("row", override, { hostId })).toBe(true);
      await flush();
      expect(launch.mock.calls.map(([request]) => request.cwd)).toEqual([expected]);
    } finally {
      controller.dispose();
      client.dispose();
    }
  });

  it("does not reuse the remote pane path when a new local shell is selected", () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin", config: { home: "/Users/local" } });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "tab", root: makeLeaf("remote-leaf", "remote-view", "remote-session", "remote") }],
      activeTabId: "tab", focusedLeafId: "remote-leaf",
      panes: { "remote-leaf": { leafId: "remote-leaf", viewId: "remote-view", hostId: "remote", sessionId: "remote-session", workloadId: null, title: "remote", cwd: "/tmp/remote-project", phase: "live", error: null, usage: null, flowBlocked: false } },
    });
    try {
      expect(controller.splitFocused("row", undefined, { hostId: "local", deferLaunch: true })).toBe(true);
      const local = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.hostId === "local");
      expect(local?.cwd).toBe("/Users/local");
    } finally {
      controller.dispose();
      client.dispose();
    }
  });

  it("routes a newly queued managed workload to its host and rejects identity conflicts", async () => {
    const localCancel = vi.fn();
    const remoteCancel = vi.fn(async () => ({ state: "CANCELLED" }));
    const local = { workloadCancel: localCancel } as unknown as DaemonClient;
    const remote = { workloadCancel: remoteCancel } as unknown as DaemonClient;
    const hosts = { get: (id: string) => id === "remote" ? remote : local } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin", uuid: () => "request" });
    try {
      expect(controller.registerWorkloadHost("queued", null, "remote")).toBe(true);
      expect(controller.registerWorkloadHost("queued", null, "local")).toBe(false);
      await controller.cancelWorkload("queued");
      expect(remoteCancel).toHaveBeenCalledWith({ request_id: "request", workload_id: "queued" });
      expect(localCancel).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("reports finished managed workloads per host when IDs collide", () => {
    const previous = useWorkbenchStore.getState();
    const previousNotifications = useNotificationStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `session-${hostId}`, workloadId: "same", title: `${hostId} task`, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false });
    const event = (hostId: string) => ({ kind: "workload.changed", payload: { workload_id: "same", session_id: `session-${hostId}`, state: "SUCCEEDED", mode: "managed", title: `${hostId} task` } });
    try {
      useNotificationStore.setState({ items: [] });
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: { local: pane("local"), remote: pane("remote") }, tabs: ["local", "remote"].map((id) => ({ kind: "terminal" as const, id, title: id, root: makeLeaf(id, `view-${id}`, `session-${id}`, id) })), activeTabId: "local" });
      internal.handleEventForHost(event("remote"), "remote");
      expect(useNotificationStore.getState().items.map((item) => item.hostId)).toEqual(["remote"]);
      internal.handleEventForHost(event("local"), "local");
      expect(useNotificationStore.getState().items).toHaveLength(1);
      useWorkbenchStore.setState({ activeTabId: null });
      internal.handleEventForHost(event("local"), "local");
      internal.handleEventForHost(event("remote"), "remote");
      const items = useNotificationStore.getState().items.filter((item) => item.kind === "workload-finished");
      expect(items).toHaveLength(2);
      expect(new Set(items.map((item) => item.id)).size).toBe(2);
      expect(items.map((item) => item.sessionId).sort()).toEqual(["session-local", "session-remote"]);
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); useNotificationStore.setState(previousNotifications); }
  });

  it("reports automatic guard suspensions separately for matching IDs on different hosts", () => {
    const previous = useWorkbenchStore.getState();
    const previousNotifications = useNotificationStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { rememberGuardStates(items: WorkloadSummary[]): void; handleEventForHost(event: unknown, hostId: string): void };
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `session-${hostId}`, workloadId: "same", title: `${hostId} task`, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false });
    const workload = (hostId: string, suspended: boolean) => ({ workload_id: "same", hostId, session_id: `session-${hostId}`, state: "RUNNING", mode: "shell", title: `${hostId} task`, guard: suspended ? { kind: "SUSPENDED", since_ms: "100", reason: "memory_limit", manual: false, partial: false } : { kind: "NONE" } }) as unknown as WorkloadSummary;
    try {
      useNotificationStore.setState({ items: [] });
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: { local: pane("local"), remote: pane("remote") } });
      internal.rememberGuardStates([workload("local", false), workload("remote", false)]);
      internal.handleEventForHost({ kind: "workload.changed", payload: workload("local", true) }, "local");
      internal.handleEventForHost({ kind: "workload.changed", payload: workload("remote", true) }, "remote");
      internal.handleEventForHost({ kind: "workload.changed", payload: workload("remote", true) }, "remote");
      const items = useNotificationStore.getState().items.filter((item) => item.kind === "resource");
      expect(items).toHaveLength(2);
      expect(new Set(items.map((item) => item.id)).size).toBe(2);
      expect(items.find((item) => item.sessionId === "session-local")?.title).toBe(t("notifications.resource.suspended", { title: "local task" }));
      expect(items.find((item) => item.sessionId === "session-remote")?.title).toBe(t("notifications.resource.suspended", { title: "remote task" }));
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); useNotificationStore.setState(previousNotifications); }
  });

  it("keeps agent status separate for the same workload ID on different hosts", () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { refreshPaneAgents(): void };
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `session-${hostId}`, workloadId: "same", title: hostId, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false, agent: null });
    const workload = (hostId: string, agent: string | null) => ({ workload_id: "same", hostId, state: "RUNNING", mode: "shell", agent: agent ? { agent, pid: 1, detected_at_ms: 1 } : null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: { local: pane("local"), remote: pane("remote") } });
      useWorkbenchStore.getState().upsertWorkload(workload("local", "claude"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote", "codex"));
      internal.refreshPaneAgents();
      expect(useWorkbenchStore.getState().panes.local.agent?.agent).toBe("claude");
      expect(useWorkbenchStore.getState().panes.remote.agent?.agent).toBe("codex");
      const local = useWorkbenchStore.getState().panes.local;
      useWorkbenchStore.getState().upsertWorkload(workload("remote", null));
      internal.refreshPaneAgents();
      expect(useWorkbenchStore.getState().panes.local).toBe(local);
      expect(useWorkbenchStore.getState().panes.remote.agent).toBeNull();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("keeps a newer remote workload event when an older relief response arrives", async () => {
    const previous = useWorkbenchStore.getState();
    let reply!: (value: { relief: { kind: "NONE" }; protected: boolean }) => void;
    const response = new Promise<{ relief: { kind: "NONE" }; protected: boolean }>((resolve) => { reply = resolve; });
    const remote = { sessionRelief: vi.fn(() => response) } as unknown as DaemonClient;
    const controller = new SessionController({ client: {} as DaemonClient, hosts: { has: () => true, get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: { remote: { leafId: "remote", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, protected: false } } });
      const pending = controller.paneRelief("remote", "yield");
      internal.handleEventForHost({ kind: "workload.changed", payload: { workload_id: "workload", session_id: "session", mode: "shell", state: "RUNNING", relief: { kind: "YIELDED", since_ms: "1", manual: false, partial: false }, protected: true } }, "remote");
      expect(useWorkbenchStore.getState().panes.remote.protected).toBe(true);
      reply({ relief: { kind: "NONE" }, protected: false });
      await pending;
      expect(useWorkbenchStore.getState().panes.remote.protected).toBe(true);
      expect(useWorkbenchStore.getState().panes.remote.relief?.kind).toBe("YIELDED");
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("ignores a pane relief response from a replaced remote host client", async () => {
    const previous = useWorkbenchStore.getState();
    let reply!: (value: { relief: { kind: "NONE" }; protected: boolean }) => void;
    const response = new Promise<{ relief: { kind: "NONE" }; protected: boolean }>((resolve) => { reply = resolve; });
    const oldRelief = vi.fn(() => response);
    const newRelief = vi.fn();
    const oldClient = { sessionRelief: oldRelief } as unknown as DaemonClient;
    const newClient = { sessionRelief: newRelief } as unknown as DaemonClient;
    let current = oldClient;
    const controller = new SessionController({ client: {} as DaemonClient, hosts: { get: () => current } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.setState({ panes: { remote: { leafId: "remote", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, protected: false } } });
      const pending = controller.paneRelief("remote", "yield");
      expect(oldRelief).toHaveBeenCalledOnce();
      current = newClient;
      reply({ relief: { kind: "NONE" }, protected: true });
      await pending;
      expect(useWorkbenchStore.getState().panes.remote.protected).toBe(false);
      expect(newRelief).not.toHaveBeenCalled();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("routes pane relief to the pane host even when session IDs collide", async () => {
    const previous = useWorkbenchStore.getState();
    const localRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const remoteRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const local = { sessionRelief: localRelief } as unknown as DaemonClient;
    const remote = { sessionRelief: remoteRelief } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: "same-session", workloadId: `workload-${hostId}`, title: hostId, cwd: "/work", phase: "live" as const, error: null, usage: null, flowBlocked: false, protected: false });
    try {
      useWorkbenchStore.setState({ panes: { local: pane("local"), remote: pane("remote") } });
      await controller.paneRelief("remote", "protect");
      expect(remoteRelief).toHaveBeenCalledWith({ session_id: "same-session", action: "protect" });
      expect(localRelief).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().panes.remote.protected).toBe(true);
      expect(useWorkbenchStore.getState().panes.local.protected).toBe(false);
      await controller.paneRelief("local", "protect");
      expect(localRelief).toHaveBeenCalledWith({ session_id: "same-session", action: "protect" });
      expect(useWorkbenchStore.getState().panes.local.protected).toBe(true);
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("refuses ambiguous protection before changing either host", async () => {
    const previous = useWorkbenchStore.getState();
    const localRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const remoteRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const local = { sessionRelief: localRelief } as unknown as DaemonClient;
    const remote = { sessionRelief: remoteRelief } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const workload = (hostId: string) => ({ workload_id: "shared", hostId, session_id: `session-${hostId}`, state: "RUNNING", mode: "managed", guard: { kind: "NONE" } }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload(workload("local"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote"));
      await controller.protectWorkload("shared");
      expect(localRelief).not.toHaveBeenCalled();
      expect(remoteRelief).not.toHaveBeenCalled();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("routes protection using the workload host before a session route is registered", async () => {
    const previous = useWorkbenchStore.getState();
    const localRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const remoteRelief = vi.fn(async () => ({ relief: { kind: "NONE" }, protected: true }));
    const controller = new SessionController({ client: { sessionRelief: localRelief } as unknown as DaemonClient, hosts: { get: () => ({ sessionRelief: remoteRelief }) } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-work", hostId: "remote", session_id: "remote-session", state: "RUNNING", mode: "managed", guard: { kind: "NONE" } } as unknown as WorkloadSummary);
      await controller.protectWorkload("remote-work");
      expect(remoteRelief).toHaveBeenCalledWith({ session_id: "remote-session", action: "protect" });
      expect(localRelief).not.toHaveBeenCalled();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each([null, "remote-session"])("keeps the remote host and cwd when recovering a finished shell (session: %s)", async (sessionId) => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      findRecoveryTarget: (...args: unknown[]) => Promise<{ kind: "shell" }>;
      newTerminalAt: (cwd: string, options?: { hostId?: string }) => boolean;
    };
    vi.spyOn(internal, "findRecoveryTarget").mockResolvedValue({ kind: "shell" });
    const create = vi.spyOn(internal, "newTerminalAt").mockReturnValue(false);
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => undefined);
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-finished", hostId: "remote", session_id: sessionId, state: "SUCCEEDED", mode: "shell", cwd: "/remote/project" } as unknown as WorkloadSummary);
      expect(await controller.attachWorkloadTerminal("remote-finished")).toBe(false);
      if (sessionId) expect(attach).toHaveBeenCalledWith(sessionId, "remote-finished", "remote");
      else expect(create).toHaveBeenCalledWith("/remote/project", { hostId: "remote" });
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("reports successful finished-shell recovery after a new pane is created", async () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      findRecoveryTarget: (...args: unknown[]) => Promise<{ kind: "shell" }>;
      newTerminalAt: (cwd: string, options?: { hostId?: string }) => boolean;
    };
    vi.spyOn(internal, "findRecoveryTarget").mockResolvedValue({ kind: "shell" });
    vi.spyOn(internal, "newTerminalAt").mockImplementation(() => {
      useWorkbenchStore.setState({ panes: { restored: { leafId: "restored", viewId: "view", hostId: "remote", sessionId: null, workloadId: null, title: "shell", cwd: "/remote", phase: "starting", error: null, usage: null, flowBlocked: false } } });
      return true;
    });
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-finished", hostId: "remote", session_id: null, state: "SUCCEEDED", mode: "shell", cwd: "/remote" } as unknown as WorkloadSummary);
      expect(await controller.attachWorkloadTerminal("remote-finished")).toBe(true);
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("attaches the selected host instead of another host's recovered pane for the same workload ID", async () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { recoveredWorkloadPanes: Map<string, string>; focusLeaf(leafId: string): void };
    const focus = vi.spyOn(internal, "focusLeaf");
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation((sessionId, workloadId, hostId) => {
      useWorkbenchStore.setState(state => ({ panes: { ...state.panes, remote: {
        leafId: "remote", viewId: "view-remote", hostId, sessionId, workloadId, title: "remote", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
      } } }));
    });
    const workload = (hostId: string) => ({ workload_id: "shared", hostId, session_id: `session-${hostId}`, state: "RUNNING", mode: "shell", usage: null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [workload("local"), workload("remote")], panes: { local: {
        leafId: "local", viewId: "view-local", hostId: "local", sessionId: "session-local", workloadId: "shared", title: "local", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
      } } });
      internal.recoveredWorkloadPanes.set("shared", "local");
      await expect(controller.attachWorkloadTerminal("shared", { expectedHostId: "remote" })).resolves.toBe(true);
      expect(attach).toHaveBeenCalledWith("session-remote", "shared", "remote");
      expect(focus).not.toHaveBeenCalledWith("local");
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("passes the remote workload host to attachment without a registered session route", async () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => undefined);
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-work", hostId: "remote", session_id: "remote-session", state: "RUNNING", mode: "shell" } as unknown as WorkloadSummary);
      await controller.attachWorkloadTerminal("remote-work");
      expect(attach).toHaveBeenCalledWith("remote-session", "remote-work", "remote");
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("does not focus another host's pane when a session ID is shared", () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const focus = vi.spyOn(controller, "focusSessionPane");
    try {
      useWorkbenchStore.setState({ panes: { local: { leafId: "local", viewId: "view", hostId: "local", sessionId: "shared-session", workloadId: "local-work", title: "local", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false } } });
      controller.attachSessionToNewPane("shared-session", "remote-work", "remote");
      expect(focus).not.toHaveBeenCalled();
      expect(Object.keys(useWorkbenchStore.getState().panes)).toEqual(["local"]);
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("reuses the remote activity key across a burst of live output", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = {
      sessionAttach: async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionAck: vi.fn(),
      sessionUnsubscribe: vi.fn(),
      sessionDetach: async () => ({ detached: true }),
    };
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const key = activity.activitySessionKey("remote", "burst");
    const encode = vi.spyOn(activity, "activitySessionKey");
    try {
      controller.attachSessionToNewPane("burst", null, "remote");
      await flush();
      encode.mockClear();
      for (let seq = 1; seq <= 1000; seq++) {
        controller.handleEvent({ kind: "session.output", payload: {
          session_id: "burst", epoch: "e", seq: String(seq), kind: "output", data_b64: "QQ==", raw_len: 1,
        } }, "remote");
      }
      expect(activity.useTerminalActivity.getState().sessions.has(key)).toBe(true);
      expect(encode).toHaveBeenCalledTimes(0);
    } finally {
      encode.mockRestore();
      controller.dispose();
      activity.clearTerminalActivity(key);
      local.dispose();
    }
  });

  it("does not route another host's matching session events to the local pane", () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const output = vi.fn();
    const internal = controller as unknown as {
      sessionIndex: Map<string, { leafId: string; viewId: string }>;
      sessionHosts: Map<string, string>;
      pipelines: Map<string, unknown>;
      handleEventForHost(event: unknown, hostId: string): void;
    };
    try {
      useWorkbenchStore.setState({ panes: { local: { leafId: "local", viewId: "view", hostId: "local", sessionId: "shared", workloadId: "work", title: "local", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false } } });
      internal.sessionIndex.set("shared", { leafId: "local", viewId: "view" });
      internal.sessionHosts.set("shared", "local");
      internal.pipelines.set("view", { handleOutput: output });
      internal.handleEventForHost({ kind: "session.output", payload: { session_id: "shared", data: "remote" } }, "remote");
      internal.handleEventForHost({ kind: "session.flow_blocked", payload: { session_id: "shared", blocked: true } }, "remote");
      internal.handleEventForHost({ kind: "session.exited", payload: { session_id: "shared", exit_code: 1, reason: "error" } }, "remote");
      expect(output).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().panes.local.flowBlocked).toBe(false);
      expect(useWorkbenchStore.getState().panes.local.phase).toBe("live");
      expect(internal.sessionHosts.get("shared")).toBe("local");
      internal.handleEventForHost({ kind: "session.output", payload: { session_id: "shared", data: "local" } }, "local");
      expect(output).toHaveBeenCalledTimes(1);
      internal.handleEventForHost({ kind: "session.flow_blocked", payload: { session_id: "shared", blocked: true } }, "local");
      expect(useWorkbenchStore.getState().panes.local.flowBlocked).toBe(true);
      useWorkbenchStore.setState(state => ({ panes: { ...state.panes, local: { ...state.panes.local, sessionId: "replacement" } } }));
      internal.handleEventForHost({ kind: "session.output", payload: { session_id: "shared", data: "stale" } }, "local");
      expect(output).toHaveBeenCalledTimes(1);
    } finally {
      internal.pipelines.clear();
      internal.sessionIndex.clear();
      controller.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it("keeps an attached session route when another host reports the same session ID", () => {
    const previous = useWorkbenchStore.getState();
    const local = {} as DaemonClient;
    const controller = new SessionController({ client: local, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      sessionIndex: Map<string, { leafId: string; viewId: string }>;
      sessionHosts: Map<string, string>;
      clientForSession(sessionId: string): DaemonClient;
      handleEventForHost(event: unknown, hostId: string): void;
    };
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: { local: { leafId: "local", viewId: "view", hostId: "local", sessionId: "shared", workloadId: "local-work", title: "local", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false } } });
      internal.sessionIndex.set("shared", { leafId: "local", viewId: "view" });
      internal.sessionHosts.set("shared", "local");
      internal.handleEventForHost({ kind: "workload.changed", payload: { workload_id: "remote-work", session_id: "shared", mode: "shell", state: "RUNNING", title: "remote", usage: null } }, "remote");
      expect(internal.sessionHosts.get("shared")).toBe("local");
      expect(internal.clientForSession("shared")).toBe(local);
      expect(useWorkbenchStore.getState().workloads.some(workload => workload.workload_id === "remote-work" && workloadHostId(workload) === "remote")).toBe(true);
      internal.handleEventForHost({ kind: "workload.changed", payload: { workload_id: "other-work", session_id: "other", mode: "shell", state: "RUNNING", title: "other", usage: null } }, "remote");
      expect(internal.sessionHosts.get("other")).toBe("remote");
    } finally {
      internal.sessionIndex.clear();
      controller.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it.each(["host", "client", "registration"] as const)("does not send a queued resume to a changed %s", async (change) => {
    const previous = useWorkbenchStore.getState();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const oldResume = vi.fn(async () => ({}));
    const replacementResume = vi.fn(async () => ({}));
    const old = { workloadSuspend: vi.fn(() => pending), workloadResume: oldResume } as unknown as DaemonClient;
    const replacement = { workloadResume: replacementResume } as unknown as DaemonClient;
    let firstClient = old;
    let registration = Symbol();
    const hosts = { get: (id: string) => id === "first" ? firstClient : replacement,
      registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: {} as DaemonClient, hosts, registry: registry(), platform: "darwin" });
    const workload = (hostId: string) => ({ workload_id: "shared", hostId, mode: "managed", state: "RUNNING", title: "task" }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ panes: {}, workloads: [workload("first")] });
      const suspend = controller.suspendWorkload("shared");
      await flush();
      expect(old.workloadSuspend).toHaveBeenCalledTimes(1);
      const resume = controller.resumeWorkload("shared");
      if (change === "host") useWorkbenchStore.setState({ workloads: [workload("second")] });
      else if (change === "registration") registration = Symbol();
      else firstClient = replacement;
      finish();
      await Promise.all([suspend, resume]);
      expect(oldResume).not.toHaveBeenCalled();
      expect(replacementResume).not.toHaveBeenCalled();
    } finally {
      finish();
      controller.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it.each(["suspend", "resume"] as const)("starts a fresh %s without waiting for the previous host registration", async action => {
    const previous = useWorkbenchStore.getState();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const suspend = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({});
    const resume = vi.fn().mockResolvedValue({});
    const client = { workloadSuspend: suspend, workloadResume: resume } as unknown as DaemonClient;
    let registration = Symbol();
    const hosts = { get: () => client, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: {} as DaemonClient, hosts, registry: registry(), platform: "darwin" });
    try {
      const workload: WorkloadSummary & { hostId: string } = {
        workload_id: "shared", hostId: "remote", state: "RUNNING", mode: "managed",
        priority: 0, title: "shared", cwd: "/", program: "sh",
        reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
        root_exited: false, cancel_requested: false, connection: "detached",
        relief: { kind: "NONE" }, protected: false, guard: { kind: "NONE" },
      };
      useWorkbenchStore.setState({ panes: {}, workloads: [workload] });
      const first = controller.suspendWorkload("shared", "remote");
      await flush();
      expect(suspend).toHaveBeenCalledTimes(1);
      registration = Symbol();
      const send = () => action === "suspend" ? controller.suspendWorkload("shared", "remote") : controller.resumeWorkload("shared", "remote");
      const second = send();
      const duplicate = send();
      await flush();
      expect(suspend).toHaveBeenCalledTimes(action === "suspend" ? 2 : 1);
      expect(resume).toHaveBeenCalledTimes(action === "resume" ? 1 : 0);
      finish();
      await Promise.all([first, second, duplicate]);
    } finally {
      finish();
      controller.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it("does not attach or recover a workload ID shared by different hosts", async () => {
    const previous = useWorkbenchStore.getState();
    const controller = new SessionController({ client: {} as DaemonClient, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { findRecoveryTarget: (...args: unknown[]) => Promise<{ kind: "shell" }>; recoverShell: (...args: unknown[]) => boolean };
    const find = vi.spyOn(internal, "findRecoveryTarget").mockResolvedValue({ kind: "shell" });
    const recover = vi.spyOn(internal, "recoverShell").mockReturnValue(true);
    const workload = (hostId: string, state: string) => ({ workload_id: "shared", hostId, session_id: `session-${hostId}`, state, mode: "shell", usage: null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map(), panes: {} });
      useWorkbenchStore.getState().upsertWorkload(workload("local", "SUCCEEDED"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote", "RUNNING"));
      expect(await controller.attachWorkloadTerminal("shared")).toBe(false);
      expect(find).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("preserves same-ID workloads on different hosts and refuses ambiguous cancellation", async () => {
    const localCancel = vi.fn();
    const remoteCancel = vi.fn(async () => ({ state: "CANCELLED" }));
    const local = { workloadCancel: localCancel } as unknown as DaemonClient;
    const remote = { workloadCancel: remoteCancel } as unknown as DaemonClient;
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin", uuid: () => "request" });
    const workload = (id: string, hostId: string, state: string) => ({ workload_id: id, hostId, state, mode: "managed", usage: null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.getState().upsertWorkload(workload("shared", "local", "RUNNING"));
      useWorkbenchStore.getState().upsertWorkload(workload("shared", "remote", "RUNNING"));
      useWorkbenchStore.getState().upsertWorkload(workload("shared", "remote", "STOPPING"));
      expect(useWorkbenchStore.getState().workloads.map((item) => [workloadHostId(item), item.state])).toEqual([["local", "RUNNING"], ["remote", "STOPPING"]]);
      await controller.cancelWorkload("shared");
      expect(localCancel).not.toHaveBeenCalled();
      expect(remoteCancel).not.toHaveBeenCalled();
      useWorkbenchStore.getState().upsertWorkload(workload("remote-only", "remote", "RUNNING"));
      await controller.cancelWorkload("remote-only");
      expect(remoteCancel).toHaveBeenCalledWith({ request_id: "request", workload_id: "remote-only" });
    } finally { controller.dispose(); }
  });

  it.each(["local", "remote", "missing"] as const)("preserves same-ID remote workloads when applying a local snapshot (routing: %s)", async (routing) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const controller = new SessionController({ client: local, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { workloadHosts: Map<string, string>; applyLocalSnapshot(snapshot: typeof base): void };
    const workload = (hostId: string, title: string) => ({ workload_id: "shared", hostId, title, mode: "managed", state: "RUNNING", usage: null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [], revision: 0 });
      useWorkbenchStore.getState().upsertWorkload(workload("local", "local-old"));
      useWorkbenchStore.getState().upsertWorkload(workload("remote", "remote"));
      if (routing !== "missing") internal.workloadHosts.set("shared", routing);
      internal.applyLocalSnapshot({ ...base, revision: 1, workloads: [workload("local", "local-new")] });
      expect(useWorkbenchStore.getState().workloads.map((item) => [workloadHostId(item), item.title])).toEqual([["local", "local-new"], ["remote", "remote"]]);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("does not show another host's resource usage on a pane with the same workload ID", () => {
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    useWorkbenchStore.setState({ panes: { remote: { leafId: "remote", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "shared", title: "remote", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } } });
    useWorkbenchStore.getState().upsertWorkload({ workload_id: "shared", state: "RUNNING", mode: "managed", usage: { cpu_cores: metric(2), resident_bytes: metric("1024") } } as unknown as WorkloadSummary);
    expect(useWorkbenchStore.getState().panes.remote.usage).toBeNull();
  });

  it("keeps a uniquely identified remote reprioritization in that host's queue", async () => {
    const local = { workloadReprioritize: vi.fn() } as unknown as DaemonClient;
    const reprioritize = vi.fn(async () => ({ queue: [{ workload_id: "remote-job" }] }));
    const remote = { workloadReprioritize: reprioritize } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const localQueue = (id: string) => ({ kind: "queue.changed", payload: { queue: [{ workload_id: id }] } });
    try {
      internal.handleEventForHost(localQueue("local-job"), "local");
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-job", hostId: "remote", mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      await controller.reprioritize("remote-job", 2);
      internal.handleEventForHost(localQueue("local-updated"), "local");
      expect(reprioritize).toHaveBeenCalledOnce();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["local-updated", "remote-job"]);
    } finally { controller.dispose(); }
  });

  it("preserves the source host on queued entries before workload snapshots arrive", () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client: local, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    try {
      internal.handleEventForHost({ kind: "queue.changed", payload: { queue: [{ workload_id: "same", hostId: "local" }] } }, "remote");
      expect(useWorkbenchStore.getState().queue[0]).toMatchObject({ workload_id: "same", hostId: "remote" });
    } finally { controller.dispose(); local.dispose(); }
  });

  it("does not cancel a different host's workload when the queue row becomes stale", async () => {
    const cancel = vi.fn();
    const local = { workloadCancel: cancel } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote");
      expect(cancel).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("cancels the selected host's queued workload even when another host uses the same ID", async () => {
    const localCancel = vi.fn(async () => ({ state: "CANCELLED" }));
    const remoteCancel = vi.fn(async () => ({ state: "CANCELLED" }));
    const local = { workloadCancelQueued: localCancel } as unknown as DaemonClient;
    const remote = { workloadCancelQueued: remoteCancel } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      for (const hostId of ["local", "remote"]) useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId, mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote");
      expect(remoteCancel).toHaveBeenCalledOnce();
      expect(localCancel).not.toHaveBeenCalled();
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "remote", mode: "managed", state: "RUNNING" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote");
      expect(remoteCancel).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });

  it("resumes suspended workloads with the same ID on their respective hosts", async () => {
    const localResume = vi.fn(async () => ({}));
    const remoteResume = vi.fn(async () => ({}));
    const local = { workloadResume: localResume } as unknown as DaemonClient;
    const remote = { workloadResume: remoteResume } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      for (const hostId of ["local", "remote"]) useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId, mode: "managed", state: "RUNNING", guard: { kind: "SUSPENDED", reason: "manual" } } as unknown as WorkloadSummary);
      await controller.resumeAllSuspended();
      expect(localResume).toHaveBeenCalledOnce();
      expect(remoteResume).toHaveBeenCalledOnce();
      expect(localResume).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "same" }));
      expect(remoteResume).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "same" }));
    } finally { controller.dispose(); }
  });

  it("routes a host-scoped suspend only to the selected host and refuses a stale row", async () => {
    const localSuspend = vi.fn(async () => ({}));
    const remoteSuspend = vi.fn(async () => ({}));
    const local = { workloadSuspend: localSuspend } as unknown as DaemonClient;
    const remote = { workloadSuspend: remoteSuspend } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      for (const hostId of ["local", "remote"]) useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId, mode: "managed", state: "RUNNING" } as unknown as WorkloadSummary);
      await controller.suspendWorkload("same", "remote");
      expect(remoteSuspend).toHaveBeenCalledOnce();
      expect(localSuspend).not.toHaveBeenCalled();
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "remote", mode: "managed", state: "FAILED" } as unknown as WorkloadSummary);
      await controller.suspendWorkload("same", "remote");
      expect(remoteSuspend).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });

  it("does not send a queued host-scoped resume after the workload ends", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const suspend = vi.fn(() => pending);
    const resume = vi.fn(async () => ({}));
    const client = { workloadSuspend: suspend, workloadResume: resume } as unknown as DaemonClient;
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "local", mode: "managed", state: "RUNNING" } as unknown as WorkloadSummary);
      const first = controller.suspendWorkload("same", "local");
      await flush();
      const second = controller.resumeWorkload("same", "local");
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "local", mode: "managed", state: "FAILED" } as unknown as WorkloadSummary);
      finish();
      await Promise.all([first, second]);
      expect(suspend).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(["old daemon", "state changed on server"] as const)("never falls back to an unconditional cancel when %s", async (scenario) => {
    const ordinaryCancel = vi.fn(async () => ({ state: "STOPPING" }));
    const queuedCancel = vi.fn(async () => { throw new RpcClientError("INVALID_STATE", "already starting"); });
    const remote = { workloadCancel: ordinaryCancel, ...(scenario === "state changed on server" ? { workloadCancelQueued: queuedCancel } : {}) } as unknown as DaemonClient;
    const controller = new SessionController({ client: remote, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "remote", mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote");
      expect(ordinaryCancel).not.toHaveBeenCalled();
      expect(queuedCancel).toHaveBeenCalledTimes(scenario === "state changed on server" ? 1 : 0);
    } finally { controller.dispose(); }
  });

  it("cancels only the selected host's running workload when IDs collide", async () => {
    const localCancel = vi.fn(async () => ({ state: "STOPPING" }));
    const remoteCancel = vi.fn(async () => ({ state: "STOPPING" }));
    const local = { workloadCancel: localCancel } as unknown as DaemonClient;
    const remote = { workloadCancel: remoteCancel } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin", uuid: () => "cancel-request" });
    try {
      for (const hostId of ["local", "remote"]) useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId, mode: "managed", state: "RUNNING" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote", "RUNNING");
      expect(remoteCancel).toHaveBeenCalledWith({ request_id: "cancel-request", workload_id: "same" });
      expect(localCancel).not.toHaveBeenCalled();
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "same", hostId: "remote", mode: "managed", state: "STOPPING" } as unknown as WorkloadSummary);
      await controller.cancelWorkload("same", "remote", "RUNNING");
      expect(remoteCancel).toHaveBeenCalledOnce();
    } finally { controller.dispose(); }
  });

  it.each(["state changed", "same-host duplicate", "missing workload", "host unavailable"] as const)("does not reroute a stale host-scoped cancellation when %s", async (scenario) => {
    const previous = useWorkbenchStore.getState();
    const localCancel = vi.fn(async () => ({ state: "STOPPING" }));
    const remoteCancel = vi.fn(async () => ({ state: "STOPPING" }));
    const local = { workloadCancel: localCancel } as unknown as DaemonClient;
    const remote = { workloadCancel: remoteCancel } as unknown as DaemonClient;
    const hosts = { get: () => { if (scenario === "host unavailable") throw new Error("removed"); return remote; } } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const workload = (hostId: string, state: string) => ({ workload_id: "same", hostId, mode: "managed", state } as unknown as WorkloadSummary);
    try {
      const remoteWorkloads = scenario === "missing workload" ? [] : [workload("remote", scenario === "state changed" ? "STOPPING" : "RUNNING")];
      if (scenario === "same-host duplicate") remoteWorkloads.push(workload("remote", "RUNNING"));
      useWorkbenchStore.setState({ workloads: [workload("local", "RUNNING"), ...remoteWorkloads], panes: {} });
      await controller.cancelWorkload("same", "remote", "RUNNING");
      expect(localCancel).not.toHaveBeenCalled();
      expect(remoteCancel).not.toHaveBeenCalled();
    } finally { controller.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("does not overwrite a newer host queue event with a late reprioritization response", async () => {
    let finish!: (value: { queue: Array<{ workload_id: string }> }) => void;
    const pending = new Promise<{ queue: Array<{ workload_id: string }> }>((resolve) => { finish = resolve; });
    const reprioritize = vi.fn(() => pending);
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = { workloadReprioritize: reprioritize } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    try {
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-job", hostId: "remote", mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      const action = controller.reprioritize("remote-job", 2);
      expect(reprioritize).toHaveBeenCalledOnce();
      internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 9, queue: [{ workload_id: "latest" }] } }, "remote");
      finish({ queue: [{ workload_id: "older" }] });
      await action;
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["latest"]);
    } finally { controller.dispose(); local.dispose(); }
  });

  it("accepts a reprioritization response when only another host's queue changes", async () => {
    let finish!: (value: { queue: Array<{ workload_id: string }> }) => void;
    const pending = new Promise<{ queue: Array<{ workload_id: string }> }>((resolve) => { finish = resolve; });
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = { workloadReprioritize: vi.fn(() => pending) } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    try {
      useWorkbenchStore.getState().upsertWorkload({ workload_id: "remote-job", hostId: "remote", mode: "managed", state: "QUEUED" } as unknown as WorkloadSummary);
      const action = controller.reprioritize("remote-job", 2);
      internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 2, queue: [{ workload_id: "other" }] } }, "other");
      finish({ queue: [{ workload_id: "remote-new" }] });
      await action;
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["other", "remote-new"]);
    } finally { controller.dispose(); local.dispose(); }
  });

  it("launches and attaches a remote pane only through that host client", async () => {
    const localLaunch = vi.fn();
    const snapshotClient = new MockDaemonClient({ resourceIntervalMs: 0 });
    const local = {
      workloadLaunch: localLaunch,
      systemSnapshot: () => snapshotClient.systemSnapshot(),
      sessionFocus: vi.fn(async () => ({ focused_session_ids: [] })),
    } as unknown as DaemonClient;
    const remoteLaunch = vi.fn(async (_request: LaunchRequest) => ({
      workload_id: "workload-remote", session_id: "session-remote", state: "RUNNING" as const,
      effective_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe" as const },
      missing_capabilities: [],
    }));
    const remoteAttach = vi.fn(async () => ({ epoch: "epoch-remote", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }));
    let remoteConnected = true;
    let remoteGeneration = 0;
    const remote = {
      hostInfo: async () => ({ host_name: "linux", os: "linux", arch: "x86_64", home_dir: "/home/ec2", daemon_build: "test" }),
      workloadLaunch: remoteLaunch,
      sessionAttach: remoteAttach,
      sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
      sessionAck: vi.fn(),
      sessionFocus: vi.fn(async () => ({ focused_session_ids: [] })),
      systemSnapshot: () => snapshotClient.systemSnapshot(),
      transportStatus: async () => ({ controlAlive: remoteConnected, dataAlive: remoteConnected, generation: remoteGeneration, daemonOutdated: false }),
      reconnectTransport: async () => { remoteConnected = true; remoteGeneration += 1; },
    } as unknown as DaemonClient;
    const descriptor: HostDescriptor = {
      host_id: "remote", name: "remote", direct_addr: "127.0.0.1:47391", color: "#5b8def",
      control_alive: true, data_alive: true,
    };
    const ipc: IpcAdapter = {
      invoke: async <T>(command: string): Promise<T> => {
        if (command !== "hosts_list") throw new Error(`unexpected IPC: ${command}`);
        return [descriptor] as T;
      },
      channel: () => { throw new Error("unused"); },
    };
    const hosts = new HostClientManager(local, ipc, (hostId) => {
      if (hostId !== "remote") throw new Error("unknown host");
      return remote;
    });
    await hosts.ready;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin", uuid: () => crypto.randomUUID() });

    expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "remote")).toBe(true);
    await flush();
    expect(localLaunch).not.toHaveBeenCalled();
    expect(remoteLaunch).toHaveBeenCalledTimes(1);
    expect(remoteLaunch.mock.calls[0][0]).toMatchObject({
      cwd: "/home/ec2", program: "/usr/bin/env", argv: expect.arrayContaining(["/bin/sh"]),
      executor: { kind: "local" },
    });
    expect(remoteAttach).toHaveBeenCalledWith(expect.objectContaining({ session_id: "session-remote" }));
    const pane = Object.values(useWorkbenchStore.getState().panes)[0];
    expect(pane).toMatchObject({ hostId: "remote", sessionId: "session-remote", phase: "live" });
    const remoteWorkload = {
      workload_id: "workload-remote", session_id: "session-remote", hostId: "remote",
      title: "shell", cwd: "/home/ec2", state: "RUNNING", agent: null,
    } as unknown as WorkloadSummary;
    useWorkbenchStore.getState().upsertWorkload(remoteWorkload);
    const internals = controller as unknown as {
      markAttachedPanesFailed(error: unknown): void;
      recoverAttachedPanes(): Promise<void>;
      refetchSnapshot(): Promise<void>;
      checkRemoteTransports(): void;
      handleEventForHost(event: unknown, hostId: string): void;
      eventSub: { dispose(): void } | null;
    };
    for (let i = 0; i < 6; i += 1) internals.markAttachedPanesFailed(new Error("local disconnected"));
    expect(useWorkbenchStore.getState().panes[pane.leafId].phase).toBe("live");
    await internals.recoverAttachedPanes();
    expect(remoteAttach).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().panes[pane.leafId].phase).toBe("live");
    expect(useWorkbenchStore.getState().workloads).toContainEqual(remoteWorkload);
    await internals.refetchSnapshot();
    expect(useWorkbenchStore.getState().workloads).toContainEqual(remoteWorkload);
    internals.eventSub = { dispose: () => undefined };
    internals.checkRemoteTransports();
    await flush();
    const hostSample = (await snapshotClient.systemSnapshot()).host;
    internals.handleEventForHost({ kind: "resource.snapshot", payload: { host: hostSample, usage: [], revision: 1 } }, "remote");
    expect(useWorkbenchStore.getState().remoteHostSamples.remote).toBe(hostSample);
    remoteConnected = false;
    remoteAttach.mockResolvedValueOnce({
      epoch: "epoch-reconnected", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
      owner_view_id: "other-device", owner_label: "other computer",
    } as Awaited<ReturnType<typeof remoteAttach>>);
    internals.checkRemoteTransports();
    await flush();
    expect(useWorkbenchStore.getState().remoteHostSamples.remote).toBeUndefined();
    expect(remoteAttach).toHaveBeenLastCalledWith(expect.objectContaining({ access: "reader" }));
    expect(useWorkbenchStore.getState().panes[pane.leafId]).toMatchObject({
      readOnly: true, ownerViewId: "other-device", ownerLabel: "other computer",
    });
    snapshotClient.dispose();
    controller.scheduleDispose();
  });

  it.each([false, true])("restores healthy host queues when another host's startup snapshot stalls (host replaced: %s)", async (replaced) => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await local.systemSnapshot();
    let finish!: (value: typeof snapshot) => void;
    const stalled = vi.fn(() => new Promise<typeof snapshot>((resolve) => { finish = resolve; }));
    const healthy = vi.fn(async () => ({ ...snapshot, queue: [{ workload_id: "healthy-queued", wait_reason: "WAIT_CPU_SLOTS" }] }));
    const slowClient = { systemSnapshot: stalled } as unknown as DaemonClient;
    const healthyClient = { systemSnapshot: healthy } as unknown as DaemonClient;
    let currentHealthy = healthyClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["slow", "local", "healthy"], get: (id: string) => id === "slow" ? slowClient : currentHealthy } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    vi.useFakeTimers();
    try {
      const restore = controller.restoreWorkspace();
      await flush();
      expect(stalled).toHaveBeenCalledTimes(1);
      expect(healthy).toHaveBeenCalledTimes(1);
      if (replaced) currentHealthy = { systemSnapshot: vi.fn() } as unknown as DaemonClient;
      await vi.advanceTimersByTimeAsync(5_000);
      await restore;
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(replaced ? [] : ["healthy-queued"]);
      finish({ ...snapshot, queue: [{ workload_id: "late", wait_reason: "WAIT_CPU_SLOTS" }] as typeof snapshot.queue });
      await flush();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(replaced ? [] : ["healthy-queued"]);
    } finally { controller.dispose(); local.dispose(); vi.useRealTimers(); }
  });

  it.each(["local", "remote"] as const)("preserves a newer %s queue event while startup waits for policy", async (hostId) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const snapshot = { ...base, queue: [{ workload_id: "old" }] as typeof base.queue };
    const remote = { systemSnapshot: vi.fn(async () => snapshot) } as unknown as DaemonClient;
    const originalSnapshot = local.systemSnapshot.bind(local);
    if (hostId === "local") local.systemSnapshot = vi.fn(async () => snapshot);
    const hosts = { ready: Promise.resolve(), hostIds: () => hostId === "local" ? ["local"] : ["local", "remote"],
      get: (id: string) => id === "local" ? local : remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; handleEventForHost(event: unknown, host: string): void };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: {}, tabs: [] });
      const restoring = controller.restoreWorkspace();
      await flush();
      internal.handleEventForHost({ kind: "queue.changed", payload: { queue: [{ workload_id: "new" }] } }, hostId);
      finish();
      await restoring;
      const queue = useWorkbenchStore.getState().queue as Array<{ workload_id: string; hostId?: string }>;
      expect(queue.find((entry) => entry.hostId === hostId)?.workload_id).toBe("new");
      expect(queue.some((entry) => entry.hostId === hostId && entry.workload_id === "old")).toBe(false);
    } finally { local.systemSnapshot = originalSnapshot; controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["local", "remote"] as const)("preserves newer %s workload events while restoring startup snapshots", async (hostId) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const oldWorkload = { workload_id: "shared", mode: "managed", state: "QUEUED", title: "old", usage: null } as unknown as WorkloadSummary;
    const snapshot = { ...base, workloads: [oldWorkload] };
    local.systemSnapshot = vi.fn(async () => snapshot);
    const remote = { systemSnapshot: vi.fn(async () => snapshot) } as unknown as DaemonClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["local", "remote"], get: (id: string) => id === "local" ? local : remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; handleEventForHost(event: unknown, host: string): void };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: {}, tabs: [], revision: 0 });
      const restoring = controller.restoreWorkspace();
      await flush();
      internal.handleEventForHost({ kind: "workload.changed", payload: { ...oldWorkload, state: "CANCELLED", title: "new" } }, hostId);
      internal.handleEventForHost({ kind: "workload.changed", payload: { ...oldWorkload, workload_id: "added", title: "added" } }, hostId);
      finish();
      await restoring;
      const items = useWorkbenchStore.getState().workloads;
      expect(items.find((item) => workloadHostId(item) === hostId && item.workload_id === "shared")).toMatchObject({ state: "CANCELLED", title: "new" });
      expect(items.find((item) => workloadHostId(item) === hostId && item.workload_id === "added")).toMatchObject({ state: "QUEUED" });
      const otherHost = hostId === "local" ? "remote" : "local";
      expect(items.find((item) => workloadHostId(item) === otherHost && item.workload_id === "shared")).toMatchObject({ state: "QUEUED", title: "old" });
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each([
    ["local", false, "sample"], ["remote", false, "sample"], ["local", true, "sample"], ["remote", true, "sample"],
    ["local", false, "workload"], ["remote", false, "workload"], ["remote", false, "expired"],
    ["local", false, "older-sample"], ["remote", false, "older-sample"],
  ] as const)("restores %s usage received during startup (workload already present: %s, latest: %s)", async (hostId, preExisting, latest) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
    const oldWorkload = { workload_id: "shared", mode: "managed", state: "RUNNING", title: "work", usage: { workload_id: "shared", cpu_cores: metric(0.5), resident_bytes: metric("512") } } as unknown as WorkloadSummary;
    const snapshot = { ...base, host: { ...base.host, monotonic_ms: 10 }, workloads: [oldWorkload] };
    local.systemSnapshot = vi.fn(async () => snapshot);
    const remote = { systemSnapshot: vi.fn(async () => ({ ...snapshot, host: { ...snapshot.host, monotonic_ms: 11 } })) } as unknown as DaemonClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["remote", "local"], get: (id: string) => id === "local" ? local : remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; handleEventForHost(event: unknown, host: string): void };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    const pane = (id: string) => ({ leafId: id, viewId: `view-${id}`, hostId: id, sessionId: null, workloadId: "shared", title: id, cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false });
    if (latest === "expired") vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: { local: pane("local"), remote: pane("remote") }, tabs: [], revision: 0, remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
      if (preExisting) useWorkbenchStore.getState().upsertWorkload({ ...oldWorkload, hostId } as WorkloadSummary);
      const restoring = controller.restoreWorkspace();
      await flush();
      const freshHost = { ...base.host, monotonic_ms: latest === "older-sample" ? 5 : 20 };
      internal.handleEventForHost({ kind: "resource.snapshot", payload: { host: freshHost, revision: base.revision, usage: [{ workload_id: "shared", cpu_cores: metric(2), resident_bytes: metric("2048") }] } }, hostId);
      if (latest === "workload") internal.handleEventForHost({ kind: "workload.changed", payload: { ...oldWorkload, usage: { workload_id: "shared", cpu_cores: metric(3), resident_bytes: metric("3072") } } }, hostId);
      if (latest === "expired") vi.advanceTimersByTime(10_001);
      finish();
      await restoring;
      const state = useWorkbenchStore.getState();
      const target = state.workloads.find((item) => workloadHostId(item) === hostId && item.workload_id === "shared");
      const other = state.workloads.find((item) => workloadHostId(item) !== hostId && item.workload_id === "shared");
      expect(other?.usage?.cpu_cores.value).toBe(0.5);
      if (latest === "expired") {
        expect(target?.usage).toBeNull();
        expect(state.panes[hostId].usage).toBeNull();
        expect(state.remoteHostSamples.remote).toBeUndefined();
      } else if (latest === "older-sample") {
        expect(target?.usage?.cpu_cores.value).toBe(0.5);
        expect(target?.usage?.resident_bytes.value).toBe("512");
        expect(state.panes[hostId].usage).toEqual({ cpuCores: 0.5, residentBytes: 512 });
      } else {
        const cpu = latest === "workload" ? 3 : 2;
        const bytes = latest === "workload" ? 3072 : 2048;
        expect(target?.usage?.cpu_cores.value).toBe(cpu);
        expect(target?.usage?.resident_bytes.value).toBe(String(bytes));
        expect(state.panes[hostId].usage).toEqual({ cpuCores: cpu, residentBytes: bytes });
      }
      if (hostId === "local") {
        expect(state.host?.monotonic_ms).toBe(latest === "older-sample" ? 10 : 20);
        if (latest === "older-sample") expect(state.localHostSampleReceivedAt).toBeNull();
        else expect(state.localHostSampleReceivedAt).not.toBeNull();
      } else {
        expect(state.host?.monotonic_ms).toBe(10);
        if (latest === "older-sample") expect(state.remoteHostSamples.remote).toBeUndefined();
        else if (latest !== "expired") expect(state.remoteHostSamples.remote?.monotonic_ms).toBe(20);
      }
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); if (latest === "expired") vi.useRealTimers(); }
  });

  it("does not restore a replaced host's queue after waiting for policy", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const remote = { systemSnapshot: vi.fn(async () => ({ ...base, queue: [{ workload_id: "old" }] })) } as unknown as DaemonClient;
    let current = remote;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["local", "remote"], get: (id: string) => id === "local" ? local : current } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void> };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: {}, tabs: [] });
      const restoring = controller.restoreWorkspace();
      await flush();
      expect(remote.systemSnapshot).toHaveBeenCalledOnce();
      current = { systemSnapshot: vi.fn() } as unknown as DaemonClient;
      finish();
      await restoring;
      expect(useWorkbenchStore.getState().queue.some((entry) => entry.workload_id === "old")).toBe(false);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["old", "replacement"] as const)("keeps only a %s client's queue event when the host is replaced during startup", async (source) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const oldClient = { systemSnapshot: vi.fn(async () => base) } as unknown as DaemonClient;
    const replacement = { systemSnapshot: vi.fn(async () => base) } as unknown as DaemonClient;
    let current = oldClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["local", "remote"], get: (id: string) => id === "local" ? local : current } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; handleEventForHost(event: unknown, hostId: string): void };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: {}, tabs: [], revision: 0 });
      const restoring = controller.restoreWorkspace();
      await flush();
      if (source === "replacement") current = replacement;
      internal.handleEventForHost({ kind: "queue.changed", payload: { queue: [{ workload_id: `${source}-job` }] } }, "remote");
      current = replacement;
      finish();
      await restoring;
      expect(useWorkbenchStore.getState().queue.map((entry) => entry.workload_id)).toEqual(source === "replacement" ? ["replacement-job"] : []);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("does not restore or attach workloads from a host replaced while startup waits for policy", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const stale = { workload_id: "old-work", session_id: "old-session", mode: "shell", state: "RUNNING", title: "old shell", cwd: "/old", usage: null } as unknown as WorkloadSummary;
    const oldClient = { systemSnapshot: vi.fn(async () => ({ ...base, workloads: [stale] })) } as unknown as DaemonClient;
    const attach = vi.fn();
    const launch = vi.fn();
    const replacement = { sessionAttach: attach, workloadLaunch: launch } as unknown as DaemonClient;
    let current = oldClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["local", "remote"], get: (id: string) => id === "local" ? local : current } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; workloadHosts: Map<string, string> };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], tabs: [], revision: 0, panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "old-session", workloadId: "old-work", title: "saved", cwd: "/old", phase: "replaying", error: null, usage: null, flowBlocked: false } } });
      const restoring = controller.restoreWorkspace();
      await flush();
      expect(oldClient.systemSnapshot).toHaveBeenCalledOnce();
      current = replacement;
      finish();
      await restoring;
      const state = useWorkbenchStore.getState();
      expect(state.workloads.some((workload) => workload.workload_id === "old-work")).toBe(false);
      expect(state.panes.leaf.phase).toBe("failed");
      expect(internal.workloadHosts.has("old-work")).toBe(false);
      expect(attach).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each([false, true])("restores each host's live pane despite a colliding workload ID (remote first: %s)", async (remoteFirst) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const workload = (hostId: string) => ({ workload_id: "shared", session_id: `${hostId}-session`, mode: "shell", state: "RUNNING", title: hostId, cwd: "/work", usage: null }) as unknown as WorkloadSummary;
    local.systemSnapshot = vi.fn(async () => ({ ...base, workloads: [workload("local")] }));
    const remote = { systemSnapshot: vi.fn(async () => ({ ...base, workloads: [workload("remote")] })) } as unknown as DaemonClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => remoteFirst ? ["remote", "local"] : ["local", "remote"], get: (id: string) => id === "local" ? local : remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { findResumableSession: (...args: unknown[]) => Promise<null>; attachPane: (...args: unknown[]) => Promise<void> };
    const find = vi.spyOn(internal, "findResumableSession").mockResolvedValue(null);
    const attach = vi.spyOn(internal, "attachPane").mockResolvedValue();
    const pane = (hostId: string) => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: `${hostId}-session`, workloadId: "shared", title: hostId, cwd: "/work", phase: "replaying" as const, error: null, usage: null, flowBlocked: false });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], tabs: [], revision: 0, panes: { local: pane("local"), remote: pane("remote") } });
      await controller.restoreWorkspace();
      expect(find).not.toHaveBeenCalled();
      expect(attach).toHaveBeenCalledWith("local", "local-session", "shared", false);
      expect(attach).toHaveBeenCalledWith("remote", "remote-session", "shared", true);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("keeps the replacement host's workload event without restoring old-client events", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const oldClient = { systemSnapshot: vi.fn(async () => base) } as unknown as DaemonClient;
    const replacement = { systemSnapshot: vi.fn(async () => base) } as unknown as DaemonClient;
    let current = oldClient;
    const hosts = { ready: Promise.resolve(), hostIds: () => ["local", "remote"], get: (id: string) => id === "local" ? local : current } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    let finish!: () => void;
    const internal = controller as unknown as { gatewayPolicyReady: Promise<void>; handleEventForHost(event: unknown, hostId: string): void; workloadHosts: Map<string, string> };
    internal.gatewayPolicyReady = new Promise<void>((resolve) => { finish = resolve; });
    const workload = (id: string) => ({ workload_id: id, mode: "managed", state: "QUEUED", title: id, usage: null });
    try {
      useWorkbenchStore.setState({ queue: [], workloads: [], panes: {}, tabs: [], revision: 0 });
      const restoring = controller.restoreWorkspace();
      await flush();
      internal.handleEventForHost({ kind: "workload.changed", payload: workload("old-event") }, "remote");
      current = replacement;
      internal.handleEventForHost({ kind: "workload.changed", payload: workload("new-event") }, "remote");
      finish();
      await restoring;
      expect(useWorkbenchStore.getState().workloads.map((item) => [workloadHostId(item), item.workload_id])).toEqual([["remote", "new-event"]]);
      expect(internal.workloadHosts.has("old-event")).toBe(false);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it("removes a deleted host's queue without discarding other hosts' queues or accepting late events", () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    let ids = ["local", "a", "b"];
    let hostListChanged: () => void = () => undefined;
    const hosts = { hostIds: () => ids, has: (id: string) => ids.includes(id), get: () => local,
      subscribeEvents: () => () => undefined,
      subscribe: (listener: () => void) => { hostListChanged = listener; return () => undefined; },
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void; checkRemoteTransports(): void };
    const queueEvent = (id: string) => ({ kind: "queue.changed", payload: { queue: [{ workload_id: id }] } });
    try {
      controller.start();
      internal.handleEventForHost(queueEvent("local-job"), "local");
      internal.handleEventForHost(queueEvent("a-job"), "a");
      internal.handleEventForHost(queueEvent("b-job"), "b");
      expect(useWorkbenchStore.getState().queue.map((entry) => entry.workload_id)).toEqual(["local-job", "a-job", "b-job"]);
      ids = ["local", "b"];
      hostListChanged();
      internal.handleEventForHost(queueEvent("late-a-job"), "a");
      expect(useWorkbenchStore.getState().queue.map((entry) => entry.workload_id)).toEqual(["local-job", "b-job"]);
    } finally { controller.dispose(); local.dispose(); }
  });

  it("removes a deleted host's mirrored workloads while preserving other hosts and saved panes", () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const controller = new SessionController({ client: local, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { workloadHosts: Map<string, string>; pruneRemovedHostState(hosts: ReadonlySet<string>): void };
    const workload = (hostId: string, id: string) => ({ workload_id: id, hostId, mode: "managed", state: "RUNNING", usage: null }) as unknown as WorkloadSummary;
    try {
      useWorkbenchStore.setState({ workloads: [], panes: { gone: { leafId: "gone", viewId: "view", hostId: "gone", sessionId: "session", workloadId: "removed-only", title: "saved", cwd: "/work", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      useWorkbenchStore.getState().upsertWorkload(workload("local", "shared"));
      useWorkbenchStore.getState().upsertWorkload(workload("gone", "shared"));
      useWorkbenchStore.getState().upsertWorkload(workload("gone", "removed-only"));
      useWorkbenchStore.getState().upsertWorkload(workload("keep", "kept"));
      const memory = useWorkbenchStore.getState().workloadMemory;
      internal.workloadHosts.set("shared", "gone");
      internal.workloadHosts.set("removed-only", "gone");
      internal.pruneRemovedHostState(new Set(["keep"]));
      const state = useWorkbenchStore.getState();
      expect(state.workloads.map((item) => [workloadHostId(item), item.workload_id])).toEqual([["local", "shared"], ["keep", "kept"]]);
      expect(state.workloadById.has("removed-only")).toBe(false);
      expect(state.panes.gone.sessionId).toBe("session");
      expect(state.workloadMemory).toBe(memory);
      expect(internal.workloadHosts.has("shared")).toBe(false);
      expect(internal.workloadHosts.has("removed-only")).toBe(false);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["success", "failure"])("continues remote recovery after a closed pane's late attach %s", async outcome => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    let connected = true;
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: async () => ({ controlAlive: connected, dataAlive: connected, generation: 1, daemonOutdated: false }),
      reconnectTransport: async () => { connected = true; },
    });
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void }; checkRemoteTransports(): void };
    try {
      for (const label of ["first", "second"]) {
        controller.newTerminal({ program: "/bin/sh", argv: [], label }, "remote");
        await flush();
      }
      const [first, second] = Object.values(useWorkbenchStore.getState().panes);
      expect(first.sessionId).toBeTruthy();
      expect(second.sessionId).toBeTruthy();
      const original = remote.sessionAttach.bind(remote);
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const attach = vi.spyOn(remote, "sessionAttach").mockImplementationOnce(async params => {
        const reply = await original(params);
        await wait;
        if (outcome === "failure") throw new Error("view detached");
        return reply;
      });
      internal.eventSub = { dispose: () => undefined };
      connected = false;
      internal.checkRemoteTransports();
      await flush();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: first.viewId, access: "reader" }));
      await controller.closePane(first.leafId, false);
      release();
      await flush();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: second.viewId, access: "reader" }));
      expect(useWorkbenchStore.getState().panes[first.leafId]).toBeUndefined();
      expect(useWorkbenchStore.getState().panes[second.leafId]).toMatchObject({ readOnly: true, reconnecting: false });
    } finally {
      controller.dispose();
      remote.dispose();
      local.dispose();
    }
  });

  it.each([
    ["remote", "ready"], ["remote", "BUSY"], ["remote", "INVALID_ARGUMENT"],
    ["other", "ready"], ["other", "BUSY"], ["other", "INVALID_ARGUMENT"],
  ] as const)("isolates re-registration of %s during prepareTerminal (%s)", async (changed, outcome) => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const other = new MockDaemonClient({ resourceIntervalMs: 0 });
    const descriptors = ["remote", "other"].map(host_id => ({
      host_id, name: host_id, direct_addr: "127.0.0.1:47391", color: "#5b8def",
      control_alive: true, data_alive: true,
    }));
    const hosts = new HostClientManager(local, {
      invoke: async <T>(command: string) => {
        if (command === "hosts_list") return descriptors as T;
        if (command === "hosts_add") return descriptors.find(host => host.host_id === changed) as T;
        throw new Error(`unexpected IPC: ${command}`);
      },
      channel: () => { throw new Error("unused"); },
    }, id => id === "remote" ? remote : other);
    await hosts.ready;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.fn(async () => {
      await pending;
      if (outcome !== "ready") throw new RpcClientError(outcome, "delayed preparation failure");
    });
    const terminals = registry();
    vi.spyOn(terminals, "prepareTerminal", "get").mockReturnValue(prepare);
    const controller = new SessionController({ client: local, hosts, registry: terminals, platform: "darwin" });
    const internal = controller as unknown as {
      attachPane(leafId: string, sessionId: string): Promise<void>;
      attachRetries: Map<string, unknown>;
    };
    const info = vi.spyOn(remote, "hostInfo");
    const attach = vi.spyOn(remote, "sessionAttach").mockResolvedValue({
      epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
    });
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: null,
        title: "shell", cwd: "/", phase: "failed", error: "offline", usage: null, flowBlocked: false,
      } } });
      const request = internal.attachPane("leaf", "session");
      expect(prepare).toHaveBeenCalledOnce();
      await hosts.add({ host_id: changed, direct_addr: "127.0.0.1:47391", pairing_code: "123456" });
      expect(hosts.get("remote")).toBe(remote);
      const before = useWorkbenchStore.getState().panes.leaf;
      release();
      await request;
      const pane = useWorkbenchStore.getState().panes.leaf;
      const connects = changed === "other" && outcome === "ready";
      expect(info).toHaveBeenCalledTimes(connects ? 1 : 0);
      expect(attach).toHaveBeenCalledTimes(connects ? 1 : 0);
      expect(internal.attachRetries.has("leaf")).toBe(changed === "other" && outcome === "BUSY");
      if (changed === "remote") expect(pane).toEqual(before);
      else if (outcome === "ready") expect(pane.phase).toBe("live");
      else if (outcome === "BUSY") expect(pane.phase).toBe("replaying");
      else expect(pane.error).toContain("delayed preparation failure");
    } finally {
      release();
      controller.dispose();
      hosts.dispose();
      local.dispose();
    }
  });

  it("ignores a late hostInfo reply after same-client re-registration during pane attach", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const descriptor: HostDescriptor = {
      host_id: "remote", name: "remote", direct_addr: "127.0.0.1:47391", color: "#5b8def",
      control_alive: true, data_alive: true,
    };
    const hosts = new HostClientManager(local, {
      invoke: async <T>(command: string) => {
        if (command === "hosts_list") return [descriptor] as T;
        if (command === "hosts_add") return descriptor as T;
        throw new Error(`unexpected IPC: ${command}`);
      },
      channel: () => { throw new Error("unused"); },
    }, () => remote);
    await hosts.ready;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      attachPane(leafId: string, sessionId: string): Promise<void>;
      hostPlatforms: Map<string, string>;
    };
    const info = await remote.hostInfo();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const hostInfo = vi.spyOn(remote, "hostInfo").mockImplementationOnce(async () => {
      await pending;
      return { ...info, os: "windows", home_dir: "C:\\old" };
    }).mockResolvedValue({ ...info, os: "linux", home_dir: "/home/new" });
    vi.spyOn(remote, "sessionAttach").mockResolvedValue({
      epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
    });
    const pane = (id: string) => ({
      leafId: id, viewId: `view-${id}`, sessionId: id, hostId: "remote", workloadId: null,
      title: id, cwd: "", phase: "replaying" as const, error: null, usage: null, flowBlocked: false,
    });
    try {
      useWorkbenchStore.setState({ panes: { first: pane("first"), second: pane("second") } });
      await internal.attachPane("first", "first");
      expect(hostInfo).toHaveBeenCalledOnce();
      await hosts.add({ host_id: "remote", direct_addr: descriptor.direct_addr, pairing_code: "123456" });
      expect(hosts.get("remote")).toBe(remote);
      await internal.attachPane("second", "second");
      expect(useWorkbenchStore.getState().panes.second.homeDir).toBe("/home/new");
      release();
      await flush();
      const { first, second } = useWorkbenchStore.getState().panes;
      expect([first.homeDir, second.homeDir, internal.hostPlatforms.get("remote")])
        .toEqual([undefined, "/home/new", "linux"]);
    } finally {
      release();
      controller.dispose();
      hosts.dispose();
      local.dispose();
    }
  });

  it.each(["remote", "other"])("checks the host registration before attaching after a pending detach (%s re-registered)", async changed => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const tokens = new Map([["remote", Symbol()], ["other", Symbol()]]);
    const hosts = {
      hostIds: () => ["local", ...tokens.keys()], has: (id: string) => tokens.has(id),
      get: () => remote, registrationToken: (id: string) => tokens.get(id),
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      viewHosts: Map<string, string>;
      detachView(sessionId: string, viewId: string): Promise<void>;
      recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(remote, "sessionDetach").mockImplementationOnce(async () => {
      await pending;
      return { detached: true as const };
    });
    const attach = vi.spyOn(remote, "sessionAttach").mockResolvedValue({
      epoch: "fresh", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
    });
    const info = vi.spyOn(remote, "hostInfo");
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", sessionId: "session", hostId: "remote", workloadId: null,
        title: "shell", cwd: "/", phase: "failed", error: "offline", usage: null, flowBlocked: false,
      } } });
      internal.eventSub = { dispose() {} };
      internal.viewHosts.set("old-view", "remote");
      const detach = internal.detachView("session", "old-view");
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      expect(info).toHaveBeenCalledOnce();
      expect(attach).not.toHaveBeenCalled();
      tokens.set(changed, Symbol());
      release();
      await Promise.all([detach, recovery]);
      if (changed === "remote") {
        expect(attach).not.toHaveBeenCalled();
        await internal.recoverRemoteHost("remote", remote);
      }
      expect(attach).toHaveBeenCalledOnce();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: "view", access: "reader" }));
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ phase: "live", readOnly: true });
    } finally {
      release();
      controller.dispose();
      remote.dispose();
      local.dispose();
    }
  });

  it("ignores a stale reader owner after same-client re-registration during recovery without a pipeline", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    let registration = Symbol();
    const hosts = {
      hostIds: () => ["local", "remote"], has: () => true, get: () => remote,
      registrationToken: () => registration,
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
    };
    const reply = { epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const attach = vi.spyOn(remote, "sessionAttach").mockImplementationOnce(async () => {
      await pending;
      return { ...reply, owner_view_id: "old", owner_label: "old device" };
    }).mockResolvedValue({ ...reply, epoch: "next", owner_view_id: "new", owner_label: "new device" });
    const pane = () => useWorkbenchStore.getState().panes.leaf;
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", sessionId: "session", hostId: "remote", workloadId: null,
        title: "shell", cwd: "/", phase: "failed", error: "offline", usage: null, flowBlocked: false,
      } } });
      internal.eventSub = { dispose() {} };
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: "view", access: "reader" }));
      registration = Symbol();
      release();
      await recovery;
      expect(pane()).toMatchObject({ ownerViewId: null, ownerLabel: null, readOnly: true });
      await internal.recoverRemoteHost("remote", remote);
      expect(pane()).toMatchObject({ ownerViewId: "new", ownerLabel: "new device", readOnly: true });
    } finally {
      release();
      controller.dispose();
      remote.dispose();
      local.dispose();
    }
  });

  it.each([
    ["re-registered", "BUSY"], ["re-registered", "INVALID_ARGUMENT"],
    ["current", "BUSY"], ["current", "INVALID_ARGUMENT"],
  ] as const)("isolates delayed reader attach failures (%s, %s)", async (registrationState, code) => {
    vi.useFakeTimers();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    let registration = Symbol();
    const hosts = {
      hostIds: () => ["local", "remote"], has: () => true, get: () => remote,
      registrationToken: () => registration,
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      attachRetries: Map<string, unknown>;
      recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const attach = vi.spyOn(remote, "sessionAttach").mockImplementationOnce(async () => {
      await pending;
      throw new RpcClientError(code, "delayed rejection");
    }).mockResolvedValue({ epoch: "fresh", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 });
    const pane = () => useWorkbenchStore.getState().panes.leaf;
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", sessionId: "session", hostId: "remote", workloadId: null,
        title: "shell", cwd: "/", phase: "failed", error: "offline", usage: null, flowBlocked: false,
      } } });
      internal.eventSub = { dispose() {} };
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: "view", access: "reader" }));
      if (registrationState === "re-registered") registration = Symbol();
      const before = pane();
      release();
      await recovery;
      const retry = registrationState === "current" && code === "BUSY";
      expect(internal.attachRetries.has("leaf")).toBe(retry);
      if (registrationState === "re-registered") expect(pane()).toEqual(before);
      else if (retry) expect(pane().phase).toBe("replaying");
      else expect(pane()).toMatchObject({ phase: "failed", error: expect.stringContaining("delayed rejection") });
      await vi.advanceTimersByTimeAsync(1000);
      expect(attach).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (retry) expect(pane()).toMatchObject({ phase: "live", readOnly: true });
    } finally {
      release();
      controller.dispose();
      remote.dispose();
      local.dispose();
      vi.useRealTimers();
    }
  });

  it("stops remote recovery on same-client re-registration during pipeline attach", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    let registration = Symbol();
    const hosts = {
      hostIds: () => ["local", "remote"], has: () => true, get: () => remote,
      registrationToken: () => registration,
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
    };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      for (const label of ["first", "second"]) {
        controller.newTerminal({ program: "/bin/sh", argv: [], label }, "remote");
        await flush();
      }
      const [first, second] = Object.values(useWorkbenchStore.getState().panes);
      const original = remote.sessionAttach.bind(remote);
      const attach = vi.spyOn(remote, "sessionAttach").mockImplementationOnce(async params => {
        const reply = await original(params);
        await pending;
        return { ...reply, owner_view_id: "old-owner", owner_label: "old device" };
      });
      internal.eventSub = { dispose() {} };
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: first.viewId, access: "reader" }));
      registration = Symbol();
      release();
      await recovery;
      const views = () => attach.mock.calls.map(([params]) => params.view_id);
      const current = useWorkbenchStore.getState().panes[first.leafId];
      expect({ owner: current.ownerViewId, label: current.ownerLabel, views: views() })
        .toEqual({ owner: first.ownerViewId, label: first.ownerLabel, views: [first.viewId] });

      await internal.recoverRemoteHost("remote", remote);
      expect(views()).toEqual([first.viewId, first.viewId, second.viewId]);
      for (const pane of [first, second]) {
        expect(useWorkbenchStore.getState().panes[pane.leafId].readOnly).toBe(true);
      }
    } finally {
      release();
      controller.dispose();
      remote.dispose();
      local.dispose();
    }
  });

  it("skips a remote session that exited while the preceding pane was reattaching", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    let connected = true;
    const remote = Object.assign(new MockDaemonClient({ resourceIntervalMs: 0 }), {
      transportStatus: async () => ({ controlAlive: connected, dataAlive: connected, generation: 1, daemonOutdated: false }),
      reconnectTransport: async () => { connected = true; },
    });
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      checkRemoteTransports(): void;
      handleEventForHost(event: unknown, hostId: string): void;
    };
    try {
      for (const label of ["first", "second"]) {
        controller.newTerminal({ program: "/bin/sh", argv: [], label }, "remote");
        await flush();
      }
      const [first, second] = Object.values(useWorkbenchStore.getState().panes);
      const original = remote.sessionAttach.bind(remote);
      const attach = vi.spyOn(remote, "sessionAttach").mockImplementationOnce(async params => {
        const reply = await original(params);
        internal.handleEventForHost({ kind: "session.exited", payload: {
          session_id: second.sessionId, exit_code: 1, reason: "error",
        } }, "remote");
        return reply;
      }).mockRejectedValueOnce(new Error("session not found"));
      internal.eventSub = { dispose: () => undefined };
      connected = false;
      internal.checkRemoteTransports();
      await flush();
      const panes = useWorkbenchStore.getState().panes;
      expect(panes[second.leafId]).toMatchObject({ phase: "exited", exit: { code: 1 } });
      expect(panes[first.leafId]).toMatchObject({ readOnly: true, reconnecting: false });
      expect(attach).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledWith(expect.objectContaining({ view_id: first.viewId, access: "reader" }));
    } finally {
      controller.dispose();
      remote.dispose();
      local.dispose();
    }
  });

  it("discards a reconnect snapshot from a replaced host client", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await local.systemSnapshot();
    let finish!: (value: typeof snapshot) => void;
    const old = { systemSnapshot: () => new Promise<typeof snapshot>((resolve) => { finish = resolve; }) } as unknown as DaemonClient;
    let current = old;
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => current } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void } | null; recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void> };
    try {
      useWorkbenchStore.setState({ queue: [] });
      internal.eventSub = { dispose: () => undefined };
      const recovery = internal.recoverRemoteHost("remote", old);
      await flush();
      current = { systemSnapshot: vi.fn() } as unknown as DaemonClient;
      finish({ ...snapshot, queue: [{ workload_id: "old-queue" }] as typeof snapshot.queue });
      await recovery;
      expect(useWorkbenchStore.getState().queue).toEqual([]);
    } finally { controller.dispose(); local.dispose(); }
  });

  it.each(["queue", "workload", "registration"] as const)("does not apply a stale remote recovery snapshot after a %s event", async (changed) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await local.systemSnapshot();
    let finish!: (value: typeof snapshot) => void;
    const remote = { systemSnapshot: () => new Promise<typeof snapshot>((resolve) => { finish = resolve; }) } as unknown as DaemonClient;
    let registration = Symbol();
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void } | null; handleEventForHost(event: unknown, hostId: string): void; recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void> };
    try {
      useWorkbenchStore.setState({ queue: [] });
      internal.eventSub = { dispose: () => undefined };
      if (changed !== "queue") internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 8, queue: [{ workload_id: "new" }] } }, "remote");
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      if (changed === "queue") internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 9, queue: [{ workload_id: "new" }] } }, "remote");
      else if (changed === "registration") registration = Symbol();
      else internal.handleEventForHost({ kind: "workload.changed", payload: { workload_id: "task", mode: "managed", state: "RUNNING", usage: null } }, "remote");
      finish({ ...snapshot, revision: 8, queue: [{ workload_id: "old" }] as typeof snapshot.queue });
      await expect(recovery).rejects.toThrow("Host state changed during recovery");
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["new"]);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); }
  });

  it.each(["disconnected", "error", "pending"])("isolates the previous transport check after same-client re-registration (%s)", async outcome => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const healthy = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
    let registration = Symbol();
    let finish!: () => void;
    const pending = new Promise<typeof healthy>((resolve, reject) => {
      finish = () => outcome === "error" ? reject(new Error("old connection")) : resolve({ ...healthy, dataAlive: false });
    });
    const remote = {
      transportStatus: vi.fn().mockReturnValueOnce(pending).mockResolvedValue(healthy),
      reconnectTransport: vi.fn(),
    };
    const hosts = { hostIds: () => ["local", "remote"], get: () => remote, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void }; checkRemoteTransports(): void };
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload",
        title: "remote", cwd: "/remote", phase: "live", readOnly: false, error: null, usage: null, flowBlocked: false,
      } } });
      internal.eventSub = { dispose() {} };
      internal.checkRemoteTransports();
      await flush();
      expect(remote.transportStatus).toHaveBeenCalledOnce();
      registration = Symbol();
      if (outcome !== "pending") { finish(); await flush(); }
      internal.checkRemoteTransports();
      await flush();
      expect(remote.transportStatus).toHaveBeenCalledTimes(2);
      finish();
      await flush();
      expect(remote.reconnectTransport).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ phase: "live", readOnly: false, error: null });
    } finally {
      finish();
      controller.dispose();
      local.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it.each([
    ["데이터 단절", true, false],
    ["잘못된 제어 상태", "false", true],
    ["잘못된 데이터 상태", true, 1],
  ] as const)("원격 재연결 후 두 채널을 확인할 수 없으면 복구 안내를 표시하고 즉시 재시도할 수 있다 (%s)", async (_reason, controlAlive, dataAlive) => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = {
      transportStatus: async () => ({ controlAlive, dataAlive, generation: 1, daemonOutdated: false }),
      reconnectTransport: vi.fn(async () => undefined),
      systemSnapshot: vi.fn(),
    };
    const hosts = { hostIds: () => ["local", "remote"], get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void }; checkRemoteTransports(): void };
    vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ panes: { leaf: {
        leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload",
        title: "remote", cwd: "/remote", phase: "live", error: null, usage: null, flowBlocked: false,
      } } });
      internal.eventSub = { dispose: () => undefined };
      const pane = () => useWorkbenchStore.getState().panes.leaf;
      for (const delay of [0, 2000, 4000, 8000, 16000, 32000]) {
        vi.advanceTimersByTime(delay);
        internal.checkRemoteTransports();
        await flush();
      }
      expect(remote.reconnectTransport).toHaveBeenCalledTimes(6);
      expect(pane()).toMatchObject({ phase: "failed", reconnecting: true, error: t("hosts.errorUnreachable") });
      controller.retryPane("leaf");
      expect(pane()).toMatchObject({ phase: "replaying", error: null });
      await flush();
      expect(remote.reconnectTransport).toHaveBeenCalledTimes(7);
      expect(remote.systemSnapshot).not.toHaveBeenCalled();
      expect(pane()).toMatchObject({ phase: "failed", error: t("hosts.errorUnreachable") });
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); vi.useRealTimers(); }
  });

  it("retries remote recovery after rejecting a snapshot that raced a queue event", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    let finish!: (value: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => { finish = resolve; });
    const fresh = { ...base, queue: [{ workload_id: "new" }] as typeof base.queue };
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(fresh);
    const remote = { systemSnapshot: read, transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false }), reconnectTransport: vi.fn(), sessionFocus: vi.fn(async () => ({ focused_session_ids: [] })) } as unknown as DaemonClient;
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void } | null; attachPane: ReturnType<typeof vi.fn>; checkRemoteTransports(): void; handleEventForHost(event: unknown, hostId: string): void; remoteHealth: Map<string, { pending: boolean; attempts: number }> };
    internal.attachPane = vi.fn(async () => undefined);
    vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ queue: [], panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      internal.eventSub = { dispose: () => undefined };
      internal.checkRemoteTransports();
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 9, queue: [{ workload_id: "new" }] } }, "remote");
      finish({ ...base, revision: 8, queue: [{ workload_id: "old" }] as typeof base.queue });
      await flush();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["new"]);
      expect(internal.remoteHealth.get("remote")).toMatchObject({ pending: true, attempts: 1 });
      vi.advanceTimersByTime(2_000);
      internal.checkRemoteTransports();
      await flush();
      expect(read).toHaveBeenCalledTimes(2);
      expect(internal.remoteHealth.get("remote")).toMatchObject({ pending: false, attempts: 0 });
      expect(internal.attachPane).toHaveBeenCalledOnce();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["new"]);
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); vi.useRealTimers(); }
  });

  it("times out stalled remote recovery without duplicating the snapshot and resumes after it settles", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    let finish!: (value: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => { finish = resolve; });
    const fresh = { ...base, queue: [{ workload_id: "fresh" }] as typeof base.queue };
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(fresh);
    const remote = { systemSnapshot: read, transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false }), reconnectTransport: vi.fn(), sessionFocus: vi.fn(async () => ({ focused_session_ids: [] })) } as unknown as DaemonClient;
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { eventSub: { dispose(): void } | null; attachPane: ReturnType<typeof vi.fn>; checkRemoteTransports(): void; remoteHealth: Map<string, { busy: boolean; pending: boolean; attempts: number }> };
    internal.attachPane = vi.fn(async () => undefined);
    vi.useFakeTimers();
    try {
      useWorkbenchStore.setState({ queue: [], panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      internal.eventSub = { dispose: () => undefined };
      internal.checkRemoteTransports();
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(internal.remoteHealth.get("remote")).toMatchObject({ busy: false, pending: true, attempts: 1 });
      vi.advanceTimersByTime(2_000);
      internal.checkRemoteTransports();
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      finish({ ...base, queue: [{ workload_id: "stale" }] as typeof base.queue });
      await flush();
      expect(useWorkbenchStore.getState().queue).toEqual([]);
      vi.advanceTimersByTime(4_000);
      internal.checkRemoteTransports();
      await flush();
      expect(read).toHaveBeenCalledTimes(2);
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["fresh"]);
      expect(internal.remoteHealth.get("remote")).toMatchObject({ busy: false, pending: false, attempts: 0 });
      expect(internal.attachPane).toHaveBeenCalledOnce();
    } finally { finish(base); controller.dispose(); local.dispose(); useWorkbenchStore.setState(previous); vi.useRealTimers(); }
  });

  it("retries a remote pane without replacing local resources and other host workloads", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const remoteWorkload = { workload_id: "remote-work", session_id: "remote-session", mode: "shell", state: "RUNNING", title: "remote", cwd: "/remote" } as unknown as WorkloadSummary;
    const localWorkload = { workload_id: "local-work", session_id: "local-session", mode: "shell", state: "RUNNING", title: "local", cwd: "/local" } as unknown as WorkloadSummary;
    const remoteSnapshot = { ...base, revision: 999, host: { ...base.host, monotonic_ms: 12345 }, workloads: [remoteWorkload], queue: [{ workload_id: "remote-queue" }] as typeof base.queue };
    const remote = { systemSnapshot: vi.fn(async () => remoteSnapshot) } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void; reattachWithFreshView: ReturnType<typeof vi.fn> };
    internal.reattachWithFreshView = vi.fn();
    const oldHost = useWorkbenchStore.getState().host;
    try {
      useWorkbenchStore.setState({ host: base.host, revision: 500, panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "remote-session", workloadId: "remote-work", title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      useWorkbenchStore.getState().upsertWorkload(localWorkload);
      internal.handleEventForHost({ kind: "queue.changed", payload: { queue: [{ workload_id: "local-queue" }] } }, "local");
      controller.retryPane("leaf");
      await flush();
      const state = useWorkbenchStore.getState();
      expect(state.host).toBe(base.host);
      expect(state.revision).toBe(500);
      expect(state.workloads.map((item) => [workloadHostId(item), item.workload_id])).toEqual([["local", "local-work"], ["remote", "remote-work"]]);
      expect(state.queue.map((item) => item.workload_id)).toEqual(["local-queue", "remote-queue"]);
      expect(internal.reattachWithFreshView).toHaveBeenCalledOnce();
    } finally { controller.dispose(); local.dispose(); useWorkbenchStore.setState({ host: oldHost }); }
  });

  it("isolates a pending remote retry snapshot from recovery after same-client re-registration", async () => {
    const previous = useWorkbenchStore.getState();
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const snapshot = (id: string) => ({ ...base, queue: [{ workload_id: id }] as typeof base.queue });
    let finish!: (value: typeof base) => void;
    const pending = new Promise<typeof base>(resolve => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(snapshot("fresh"));
    const remote = { systemSnapshot: read, sessionFocus: async () => ({ focused_session_ids: [] }) } as unknown as DaemonClient;
    let registration = Symbol();
    const hosts = { hostIds: () => ["local", "remote"], get: () => remote, has: () => true, registrationToken: () => registration } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as {
      eventSub: { dispose(): void };
      recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
      attachPane: ReturnType<typeof vi.fn>;
    };
    try {
      internal.eventSub = { dispose() {} };
      internal.attachPane = vi.fn(async () => useWorkbenchStore.getState().panePhase("leaf", "live"));
      useWorkbenchStore.setState({ queue: [], panes: { leaf: {
        leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload",
        title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false,
      } } });
      controller.retryPane("leaf");
      await flush();
      expect(read).toHaveBeenCalledOnce();
      registration = Symbol();
      const recovery = internal.recoverRemoteHost("remote", remote);
      await flush();
      expect(read).toHaveBeenCalledTimes(2);
      await recovery;
      const queue = () => useWorkbenchStore.getState().queue.map(item => item.workload_id);
      expect(queue()).toEqual(["fresh"]);
      finish(snapshot("old"));
      await flush();
      expect(queue()).toEqual(["fresh"]);
      expect(useWorkbenchStore.getState().panes.leaf.phase).toBe("live");
      expect(internal.attachPane).toHaveBeenCalledOnce();
    } finally {
      finish(base);
      controller.dispose();
      local.dispose();
      useWorkbenchStore.setState(previous);
    }
  });

  it.each(["성공", "실패"])("재연결 확인 중 종료된 프로세스는 늦은 조회 %s 뒤에도 종료 화면을 유지한다", async outcome => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const hosts = { hostIds: () => ["local", "remote"], has: () => true, get: () => remote } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    try {
      controller.newTerminal({ program: "/bin/sh", argv: [], label: "remote" }, "remote");
      await flush();
      const [pane] = Object.values(useWorkbenchStore.getState().panes);
      const current = () => useWorkbenchStore.getState().panes[pane.leafId];
      const snapshot = await remote.systemSnapshot();
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      vi.spyOn(remote, "systemSnapshot").mockImplementationOnce(async () => {
        await pending;
        if (outcome === "실패") throw new Error("offline");
        return snapshot;
      });
      const attach = vi.spyOn(remote, "sessionAttach");
      useWorkbenchStore.getState().panePhase(pane.leafId, "failed", "offline");
      controller.retryPane(pane.leafId);
      await flush();
      expect(current().checkingSession).toBe(true);
      internal.handleEventForHost({ kind: "session.exited", payload: {
        session_id: pane.sessionId, exit_code: 1, reason: "error",
      } }, "remote");
      expect(current().phase).toBe("exited");
      finish();
      await flush();
      expect(current()).toMatchObject({ phase: "exited", exit: { code: 1 }, viewId: pane.viewId });
      expect(attach).not.toHaveBeenCalled();
    } finally { controller.dispose(); remote.dispose(); local.dispose(); }
  });

  it("rejects a remote retry snapshot if the host client changes while it is pending", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await local.systemSnapshot();
    let finish!: (value: typeof snapshot) => void;
    const old = { systemSnapshot: () => new Promise<typeof snapshot>((resolve) => { finish = resolve; }) } as unknown as DaemonClient;
    let current = old;
    const controller = new SessionController({ client: local, hosts: { get: () => current } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    try {
      useWorkbenchStore.setState({ queue: [], panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      controller.retryPane("leaf");
      await flush();
      current = { systemSnapshot: vi.fn() } as unknown as DaemonClient;
      finish({ ...snapshot, queue: [{ workload_id: "stale" }] as typeof snapshot.queue });
      await flush();
      expect(useWorkbenchStore.getState().queue).toEqual([]);
      expect(useWorkbenchStore.getState().panes.leaf.phase).toBe("failed");
    } finally { controller.dispose(); local.dispose(); }
  });

  it("keeps a newer remote queue event when an older retry snapshot arrives late", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    const workload = { workload_id: "workload", session_id: "session", mode: "shell", state: "RUNNING", title: "remote", cwd: "/remote" } as unknown as WorkloadSummary;
    let finish!: (value: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => { finish = resolve; });
    const latest = { ...base, workloads: [workload], queue: [{ workload_id: "new" }] as typeof base.queue };
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(latest);
    const remote = { systemSnapshot: read } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void; reattachWithFreshView: ReturnType<typeof vi.fn> };
    internal.reattachWithFreshView = vi.fn();
    try {
      useWorkbenchStore.setState({ queue: [], panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "remote", cwd: "/remote", phase: "failed", error: "offline", usage: null, flowBlocked: false } } });
      controller.retryPane("leaf");
      await flush();
      internal.handleEventForHost({ kind: "queue.changed", payload: { revision: 9, queue: [{ workload_id: "new" }] } }, "remote");
      finish({ ...base, revision: 8, workloads: [workload], queue: [{ workload_id: "old" }] as typeof base.queue });
      await flush();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["new"]);
      expect(useWorkbenchStore.getState().panes.leaf.phase).toBe("failed");
      expect(internal.reattachWithFreshView).not.toHaveBeenCalled();
      controller.retryPane("leaf");
      await flush();
      expect(useWorkbenchStore.getState().queue.map((item) => item.workload_id)).toEqual(["new"]);
      expect(internal.reattachWithFreshView).toHaveBeenCalledOnce();
    } finally { controller.dispose(); local.dispose(); }
  });

  it("does not reuse a pending retry snapshot after a host workload event", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const base = await local.systemSnapshot();
    let finish!: (value: typeof base) => void;
    const read = vi.fn(() => new Promise<typeof base>((resolve) => { finish = resolve; }));
    const remote = { systemSnapshot: read } as unknown as DaemonClient;
    const controller = new SessionController({ client: local, hosts: { get: () => remote } as unknown as HostClientManager, registry: registry(), platform: "darwin" });
    const internal = controller as unknown as { handleEventForHost(event: unknown, hostId: string): void };
    const pane = (id: string) => ({ leafId: id, viewId: `view-${id}`, hostId: "remote", sessionId: `session-${id}`, workloadId: `workload-${id}`, title: id, cwd: "/remote", phase: "failed" as const, error: "offline", usage: null, flowBlocked: false });
    try {
      useWorkbenchStore.setState({ panes: { one: pane("one"), two: pane("two") } });
      controller.retryPane("one");
      await flush();
      internal.handleEventForHost({ kind: "workload.changed", payload: { workload_id: "updated", mode: "shell", state: "RUNNING" } }, "remote");
      controller.retryPane("two");
      await flush();
      expect(read).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().panes.two.phase).toBe("failed");
      finish(base);
      await flush();
      expect(useWorkbenchStore.getState().panes.one.phase).toBe("failed");
    } finally { controller.dispose(); local.dispose(); }
  });

  it("preserves a saved remote pane when that host is unavailable at startup", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remoteAttach = vi.fn();
    const remoteHistory = vi.fn();
    const remote = {
      systemSnapshot: vi.fn(async () => { throw new Error("offline"); }),
      sessionAttach: remoteAttach,
      agentSessionList: remoteHistory,
    } as unknown as DaemonClient;
    const hosts = {
      ready: Promise.resolve(),
      hostIds: () => ["local", "remote"],
      get: () => remote,
    } as unknown as HostClientManager;
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "tab", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      activeTabId: "tab",
      focusedLeafId: "leaf",
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "workload", title: "shell", cwd: "/tmp", phase: "replaying", error: null, usage: null, flowBlocked: false } },
      revision: 0,
    });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    await controller.restoreWorkspace();
    expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({
      hostId: "remote", viewId: "view", sessionId: "session", phase: "failed",
    });
    expect(remoteHistory).not.toHaveBeenCalled();
    expect(remoteAttach).not.toHaveBeenCalled();
    controller.dispose();
    local.dispose();
  });

  it("restores an existing remote session as a reader without taking the phone's writer", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launched = await remote.workloadLaunch({
      request_id: "remote-start", profile_id: "shell", cwd: "/tmp", program: "/bin/sh", argv: [],
      env_overrides: {}, mode: "shell", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
    });
    const sessionId = launched.session_id!;
    const second = await remote.workloadLaunch({
      request_id: "remote-second", profile_id: "shell", cwd: "/tmp", program: "/bin/sh", argv: [],
      env_overrides: {}, mode: "shell", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
    });
    await remote.sessionAttach({ session_id: sessionId, view_id: "phone", access: "writer" });
    await remote.sessionAttach({ session_id: second.session_id!, view_id: "phone-second", access: "writer" });
    const attach = vi.spyOn(remote, "sessionAttach");
    const hosts = {
      ready: Promise.resolve(), hostIds: () => ["local", "remote"], has: () => true,
      get: (id: string) => id === "remote" ? remote : local,
    } as unknown as HostClientManager;
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab", title: "tab", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: sessionId, host_id: "remote" } },
        { kind: "terminal", id: "tab2", title: "tab2", root: { kind: "leaf", id: "leaf2", view_id: "view2", session_id: second.session_id!, host_id: "remote" } },
      ],
      activeTabId: "tab", focusedLeafId: "leaf", revision: 0,
      panes: {
        leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId, workloadId: launched.workload_id, title: "shell", cwd: "/tmp", phase: "replaying", error: null, usage: null, flowBlocked: false },
        leaf2: { leafId: "leaf2", viewId: "view2", hostId: "remote", sessionId: second.session_id!, workloadId: second.workload_id, title: "shell", cwd: "/tmp", phase: "replaying", error: null, usage: null, flowBlocked: false },
      },
    });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    await controller.restoreWorkspace();
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ session_id: sessionId, access: "reader" }));
    expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ readOnly: true, ownerViewId: "phone" });
    await (controller as unknown as { attachDeferred(item: { leafId: string; sessionId: string; workloadId: string }): Promise<void> })
      .attachDeferred({ leafId: "leaf2", sessionId: second.session_id!, workloadId: second.workload_id });
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ session_id: second.session_id, access: "reader" }));
    expect(useWorkbenchStore.getState().panes.leaf2).toMatchObject({ readOnly: true, ownerViewId: "phone-second" });
    controller.dispose();
    local.dispose();
    remote.dispose();
  });

  it.each(["disconnected", "removed and re-added"] as const)("recovers a %s host as reader without reattaching another host", async (scenario) => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const baseSnapshot = await local.systemSnapshot();
    const connected: Record<string, boolean> = { a: true, b: true };
    const generations: Record<string, number> = { a: 0, b: 0 };
    const makeRemote = (id: string) => {
      const attach = vi.fn(async (params: { access: string }) => ({
        epoch: `epoch-${id}`, replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
        ...(params.access === "reader" ? { owner_view_id: "other-view", owner_label: "other device" } : {}),
      }));
      const client = {
        hostInfo: async () => ({ host_name: id, os: "linux", arch: "x86_64", home_dir: "/home/user", daemon_build: "test" }),
        workloadLaunch: async () => ({ workload_id: `workload-${id}`, session_id: `session-${id}`, state: "RUNNING", effective_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe" }, missing_capabilities: [] }),
        sessionAttach: attach, sessionAck: vi.fn(), sessionFocus: vi.fn(async () => ({})),
        sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true })),
        systemSnapshot: async () => baseSnapshot,
        transportStatus: async () => ({ controlAlive: connected[id], dataAlive: connected[id], generation: generations[id], daemonOutdated: false }),
        reconnectTransport: async () => { connected[id] = true; generations[id] += 1; },
      } as unknown as DaemonClient;
      return { client, attach };
    };
    let a = makeRemote("a");
    const b = makeRemote("b");
    let ids = ["local", "a", "b"];
    const hosts = {
      hostIds: () => ids,
      has: (id: string) => ids.includes(id),
      get: (id: string) => id === "a" ? a.client : b.client,
    } as unknown as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin", uuid: () => crypto.randomUUID() });
    controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "a");
    await flush();
    controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "b");
    await flush();
    const internals = controller as unknown as { eventSub: { dispose(): void } | null; checkRemoteTransports(): void };
    internals.eventSub = { dispose: () => undefined };
    internals.checkRemoteTransports();
    await flush();
    const original = a;
    const saved = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.hostId === "a")!;
    if (scenario === "removed and re-added") {
      ids = ["local", "b"];
      internals.checkRemoteTransports();
      await flush();
      expect(useWorkbenchStore.getState().panes[saved.leafId]).toMatchObject({
        viewId: saved.viewId, sessionId: saved.sessionId, phase: "failed", readOnly: true, ownerViewId: null,
      });
      a = makeRemote("a");
      ids = ["local", "a", "b"];
    } else {
      connected.a = false;
    }
    internals.checkRemoteTransports();
    await flush();
    if (scenario === "removed and re-added") {
      await flush();
      expect(original.attach).toHaveBeenCalledTimes(1);
      expect(a.attach).toHaveBeenCalledTimes(1);
      expect(a.attach).toHaveBeenCalledWith(expect.objectContaining({ session_id: saved.sessionId, view_id: saved.viewId }));
      expect(useWorkbenchStore.getState().panes[saved.leafId].phase).toBe("live");
    }
    const paneA = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.hostId === "a");
    const paneB = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.hostId === "b");
    expect(a.attach).toHaveBeenLastCalledWith(expect.objectContaining({ access: "reader" }));
    expect(paneA).toMatchObject({ readOnly: true, ownerViewId: "other-view", ownerLabel: "other device" });
    expect(b.attach).toHaveBeenCalledTimes(1);
    expect(paneB?.phase).toBe("live");
    controller.dispose();
    local.dispose();
  });
});
