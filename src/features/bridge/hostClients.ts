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

type Listener = () => void;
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
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly eventSubscriptions = new Map<string, { dispose(): void }>();
  private readonly statusProbes = new WeakMap<DaemonClient, StatusProbe>();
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
    this.eventSubscriptions.set(hostId, client.events.subscribe((event) => {
      if (this.clients.get(hostId) !== client) return;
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
    const hosts = await this.ipc.invoke<HostDescriptor[]>("hosts_list");
    // A slow list response must not undo a newer list or a completed edit.
    if (revision !== this.revision || request !== this.refreshRequest) return;
    const wanted = new Set(hosts.map((host) => host.host_id));
    for (const host of hosts) this.install(host.host_id);
    for (const [hostId, client] of this.clients) {
      if (hostId === LOCAL_HOST_ID || wanted.has(hostId)) continue;
      this.eventSubscriptions.get(hostId)?.dispose();
      this.eventSubscriptions.delete(hostId);
      client.dispose?.();
      this.clients.delete(hostId);
    }
    this.setDescriptors(hosts);
  }

  private install(hostId: string): DaemonClient {
    let client = this.clients.get(hostId);
    if (!client) {
      client = this.factory(hostId);
      this.clients.set(hostId, client);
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
    this.install(host.host_id);
    this.descriptors.set(host.host_id, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
    return host;
  }

  async rename(hostId: string, name: string): Promise<void> {
    const host = await this.ipc.invoke<HostDescriptor>("hosts_rename", { hostId, name });
    this.revision += 1;
    this.descriptors.set(hostId, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async remove(hostId: string): Promise<void> {
    await this.ipc.invoke<boolean>("hosts_remove", { hostId });
    this.revision += 1;
    this.eventSubscriptions.get(hostId)?.dispose();
    this.eventSubscriptions.delete(hostId);
    const client = this.clients.get(hostId);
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

  async statuses(): Promise<HostTransportStatus[]> {
    return Promise.all([...this.clients].map(async ([hostId, client]) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const status = await Promise.race([
          this.statusProbe(client),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Host status timed out")), STATUS_TIMEOUT_MS);
          }),
        ]);
        if (this.clients.get(hostId) !== client) throw new Error("Host client changed during status check");
        if (hostId !== LOCAL_HOST_ID && (!status || typeof status.controlAlive !== "boolean" ||
          typeof status.dataAlive !== "boolean" || typeof status.daemonOutdated !== "boolean")) {
          throw new Error("Remote transport status unavailable");
        }
        return {
          hostId,
          controlAlive: status?.controlAlive ?? true,
          dataAlive: status?.dataAlive ?? true,
          daemonOutdated: status?.daemonOutdated ?? false,
          generation: status?.generation ?? null,
          error: null,
        };
      } catch (error) {
        return {
          hostId,
          controlAlive: false,
          dataAlive: false,
          daemonOutdated: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }));
  }

  dispose(): void {
    for (const subscription of this.eventSubscriptions.values()) subscription.dispose();
    this.eventSubscriptions.clear();
    for (const [hostId, client] of this.clients) {
      if (hostId !== LOCAL_HOST_ID) client.dispose?.();
    }
    this.clients.clear();
    this.clients.set(LOCAL_HOST_ID, this.local);
    this.listeners.clear();
    this.eventListeners.clear();
  }
}
