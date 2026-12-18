import type { DaemonClient, DaemonEvent, HostInfo } from "../daemon/client";
import type { Snapshot } from "../../generated/Snapshot";
import { createDaemonClient } from "./realClient";
import { isTauri, tauriIpcAdapter, type IpcAdapter } from "./ipc";

export const LOCAL_HOST_ID = "local";

export interface HostDescriptor {
  host_id: string;
  name: string;
  direct_addr: string;
  color: string;
  control_alive: boolean;
  data_alive: boolean;
  daemon_version?: string | null;
}

export interface HostTransportStatus {
  hostId: string;
  controlAlive: boolean;
  dataAlive: boolean;
  daemonOutdated: boolean;
  error: string | null;
  generation?: number | null;
}

type Listener = (registeredHostId?: string) => void;
type EventListener = (event: DaemonEvent, hostId: string) => void;
type StatusProbe = Promise<Awaited<ReturnType<NonNullable<DaemonClient["transportStatus"]>>> | undefined>;
const STATUS_TIMEOUT_MS = 5_000;
const PLACEMENT_TIMEOUT_MS = 5_000;
const placementInfoProbes = new WeakMap<DaemonClient, Promise<HostInfo>>();
const placementSnapshotProbes = new WeakMap<DaemonClient, Promise<Snapshot>>();
type PlacementShells = Awaited<ReturnType<NonNullable<DaemonClient["hostListShells"]>>>;
const placementShellProbes = new WeakMap<DaemonClient, Promise<PlacementShells>>();
type PlacementTransport = Awaited<ReturnType<NonNullable<DaemonClient["transportStatus"]>>>;
const placementTransportProbes = new WeakMap<DaemonClient, Promise<PlacementTransport>>();

// Keep a timed-out probe until its underlying call settles. A later placement
// must neither duplicate that call nor accept its late, potentially stale data.
function placementProbe<T>(client: DaemonClient, probes: WeakMap<DaemonClient, Promise<T>>, read: () => Promise<T>): Promise<T> {
  const existing = probes.get(client);
  if (existing) return existing;
  const raw = Promise.resolve().then(read);
  let timer: ReturnType<typeof setTimeout>;
  const bounded = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Host placement probe timed out")), PLACEMENT_TIMEOUT_MS);
    void raw.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
  probes.set(client, bounded);
  const clear = () => { if (probes.get(client) === bounded) probes.delete(client); };
  void raw.then(clear, clear);
  return bounded;
}

export function placementHostInfo(client: DaemonClient): Promise<HostInfo> {
  return placementProbe(client, placementInfoProbes, () => {
    if (!client.hostInfo) throw new Error("Host information unavailable");
    return client.hostInfo();
  });
}

export function placementSnapshot(client: DaemonClient): Promise<Snapshot> {
  return placementProbe(client, placementSnapshotProbes, () => client.systemSnapshot());
}

export function placementShells(client: DaemonClient): Promise<PlacementShells> {
  return placementProbe(client, placementShellProbes, () => {
    if (!client.hostListShells) throw new Error("Host shell discovery unavailable");
    return client.hostListShells();
  });
}

export function placementTransportStatus(client: DaemonClient): Promise<PlacementTransport> {
  return placementProbe(client, placementTransportProbes, () => {
    if (!client.transportStatus) throw new Error("Host transport status unavailable");
    return client.transportStatus();
  });
}

export class HostClientManager {
  private readonly clients = new Map<string, DaemonClient>();
  private readonly descriptors = new Map<string, HostDescriptor>();
  private readonly registrations = new Map<string, symbol>();
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly eventSubscriptions = new Map<string, { dispose(): void }>();
  private readonly statusProbes = new WeakMap<DaemonClient, StatusProbe>();
  private readonly timedOutProbes = new WeakSet<StatusProbe>();
  private snapshot: HostDescriptor[] = [];
  private revision = 0;
  private refreshRequest = 0;
  readonly ready: Promise<void>;

  constructor(
    readonly local: DaemonClient,
    private readonly ipc: IpcAdapter = tauriIpcAdapter,
    private readonly factory: (hostId: string) => DaemonClient = (hostId) =>
      createDaemonClient(ipc, isTauri, hostId, "IYAGI app"),
  ) {
    this.clients.set(LOCAL_HOST_ID, local);
    this.ready = this.refresh().catch(() => undefined);
  }

  get(hostId = LOCAL_HOST_ID): DaemonClient {
    const client = this.clients.get(hostId);
    if (!client) throw new Error(`Unknown host: ${hostId}`);
    return client;
  }

  has(hostId: string): boolean {
    return this.clients.has(hostId);
  }

  registrationToken(hostId: string): symbol | undefined {
    return this.registrations.get(hostId);
  }

  hostIds(): string[] {
    return [...this.clients.keys()];
  }

  hosts(): HostDescriptor[] {
    return this.snapshot;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeEvents(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    for (const hostId of this.clients.keys()) this.listenHost(hostId);
    return () => { this.eventListeners.delete(listener); };
  }

  private listenHost(hostId: string): void {
    if (hostId === LOCAL_HOST_ID || this.eventSubscriptions.has(hostId) || this.eventListeners.size === 0) return;
    const client = this.clients.get(hostId);
    if (!client) return;
    const isCurrent = this.registrationGuard(hostId, client);
    this.eventSubscriptions.set(hostId, client.events.subscribe((event) => {
      if (!isCurrent()) return;
      for (const listener of this.eventListeners) {
        try {
          listener(event, hostId);
        } catch (error) {
          // One remote consumer must not hide terminal events from the others.
          console.error("remote daemon event listener failed", { hostId, event: event.kind, error });
        }
      }
    }));
  }

  private setDescriptors(hosts: HostDescriptor[]): void {
    this.descriptors.clear();
    for (const host of hosts) this.descriptors.set(host.host_id, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async refresh(): Promise<void> {
    // The browser preview keeps its host list in memory, without Tauri IPC.
    if (import.meta.env.DEV && !isTauri() && this.ipc === tauriIpcAdapter) return;
    const revision = this.revision;
    const request = ++this.refreshRequest;
    // A newer list or completed edit supersedes both the result and its error.
    const superseded = () => revision !== this.revision || request !== this.refreshRequest;
    let hosts: HostDescriptor[];
    try {
      hosts = await this.ipc.invoke<HostDescriptor[]>("hosts_list");
    } catch (error) {
      if (superseded()) return;
      throw error;
    }
    if (superseded()) return;
    const wanted = new Set(hosts.map((host) => host.host_id));
    for (const host of hosts) this.install(host.host_id);
    for (const [hostId, client] of this.clients) {
      if (hostId === LOCAL_HOST_ID || wanted.has(hostId)) continue;
      this.eventSubscriptions.get(hostId)?.dispose();
      this.eventSubscriptions.delete(hostId);
      client.dispose?.();
      this.clients.delete(hostId);
      this.registrations.delete(hostId);
    }
    // 자동 조회는 진행 중인 요청을 공유하되, 목록 새로고침·재연결 뒤에는
    // 시간 초과된 요청을 버리고 구독자가 새 상태를 조회할 수 있게 한다.
    for (const client of this.clients.values()) {
      const probe = this.statusProbes.get(client);
      if (probe && this.timedOutProbes.has(probe)) this.statusProbes.delete(client);
    }
    this.setDescriptors(hosts);
  }

  private install(hostId: string, reRegister = false): DaemonClient {
    let client = this.clients.get(hostId);
    if (!client) {
      client = this.factory(hostId);
      this.clients.set(hostId, client);
      reRegister = true;
    }
    // 목록에서 복원하거나 같은 ID를 다시 등록하면 기존 클라이언트도 새 등록으로 취급한다.
    if (reRegister) {
      this.registrations.set(hostId, Symbol());
      // 이미 대기 중인 콜백은 등록 표식으로 거르고 새 이벤트는 새 구독으로 받는다.
      this.eventSubscriptions.get(hostId)?.dispose();
      this.eventSubscriptions.delete(hostId);
      this.statusProbes.delete(client);
      placementInfoProbes.delete(client);
      placementShellProbes.delete(client);
      placementSnapshotProbes.delete(client);
      placementTransportProbes.delete(client);
    }
    this.listenHost(hostId);
    return client;
  }

  async add(input: { host_id: string; direct_addr: string; pairing_code: string; name?: string }): Promise<HostDescriptor> {
    const host = await this.ipc.invoke<HostDescriptor>("hosts_add", {
      hostId: input.host_id,
      directAddr: input.direct_addr,
      pairingCode: input.pairing_code,
      name: input.name ?? null,
    });
    this.revision += 1;
    this.install(host.host_id, true);
    this.descriptors.set(host.host_id, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener(host.host_id);
    return host;
  }

  private registrationGuard(hostId: string, client: DaemonClient | undefined) {
    // 재등록 시 클라이언트를 재사용해도 이전 요청의 결과와 오류는 적용하지 않는다.
    const registration = this.registrations.get(hostId);
    return () => this.clients.get(hostId) === client && this.registrations.get(hostId) === registration;
  }

  async rename(hostId: string, name: string): Promise<void> {
    const isCurrent = this.registrationGuard(hostId, this.get(hostId));
    let host: HostDescriptor;
    try {
      host = await this.ipc.invoke<HostDescriptor>("hosts_rename", { hostId, name });
    } catch (error) {
      if (!isCurrent()) return;
      throw error;
    }
    if (!isCurrent()) return;
    this.revision += 1;
    this.descriptors.set(hostId, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async remove(hostId: string): Promise<void> {
    const client = this.clients.get(hostId);
    const isCurrent = this.registrationGuard(hostId, client);
    try {
      await this.ipc.invoke<boolean>("hosts_remove", { hostId });
    } catch (error) {
      if (!isCurrent()) return;
      throw error;
    }
    if (!isCurrent()) return;
    this.revision += 1;
    this.eventSubscriptions.get(hostId)?.dispose();
    this.eventSubscriptions.delete(hostId);
    this.registrations.delete(hostId);
    client?.dispose?.();
    this.clients.delete(hostId);
    this.descriptors.delete(hostId);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  private statusProbe(client: DaemonClient): StatusProbe {
    const existing = this.statusProbes.get(client);
    if (existing) return existing;
    const probe = Promise.resolve().then(() => client.transportStatus?.());
    this.statusProbes.set(client, probe);
    const clear = () => {
      if (this.statusProbes.get(client) === probe) this.statusProbes.delete(client);
    };
    void probe.then(clear, clear);
    return probe;
  }

  async statuses(onStatus?: (status: HostTransportStatus) => void): Promise<HostTransportStatus[]> {
    const checks = await Promise.all([...this.clients].map(async ([hostId, client]) => {
      const isCurrent = this.registrationGuard(hostId, client);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: HostTransportStatus;
      try {
        const probe = this.statusProbe(client);
        const status = await Promise.race([
          probe,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              this.timedOutProbes.add(probe);
              reject(new Error("Host status timed out"));
            }, STATUS_TIMEOUT_MS);
          }),
        ]);
        // 뒤늦게 같은 요청을 공유한 회차도 첫 시간 제한을 넘긴 응답으로 연결을 복구하지 않는다.
        if (this.timedOutProbes.has(probe)) throw new Error("Host status timed out");
        if (hostId !== LOCAL_HOST_ID && (!status || typeof status.controlAlive !== "boolean" ||
          typeof status.dataAlive !== "boolean" || typeof status.daemonOutdated !== "boolean")) {
          throw new Error("Remote transport status unavailable");
        }
        result = {
          hostId,
          controlAlive: status?.controlAlive ?? true,
          dataAlive: status?.dataAlive ?? true,
          daemonOutdated: status?.daemonOutdated ?? false,
          generation: status?.generation ?? null,
          error: null,
        };
      } catch (error) {
        result = {
          hostId,
          controlAlive: false,
          dataAlive: false,
          daemonOutdated: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const currentStatus = (): HostTransportStatus => isCurrent() ? result : {
        hostId, controlAlive: false, dataAlive: false, daemonOutdated: false,
        error: "Host client changed during status check",
      };
      onStatus?.(currentStatus());
      return currentStatus;
    }));
    // 느린 호스트를 기다리는 동안 먼저 응답한 호스트가 재등록될 수 있다.
    return checks.map(currentStatus => currentStatus());
  }

  dispose(): void {
    for (const subscription of this.eventSubscriptions.values()) subscription.dispose();
    this.eventSubscriptions.clear();
    for (const [hostId, client] of this.clients) {
      if (hostId !== LOCAL_HOST_ID) client.dispose?.();
    }
    this.clients.clear();
    this.registrations.clear();
    this.clients.set(LOCAL_HOST_ID, this.local);
    this.listeners.clear();
    this.eventListeners.clear();
  }
}
