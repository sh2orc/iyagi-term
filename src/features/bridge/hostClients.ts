import type { DaemonClient, DaemonEvent } from "../daemon/client";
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
}

type Listener = () => void;
type EventListener = (event: DaemonEvent, hostId: string) => void;

export class HostClientManager {
  private readonly clients = new Map<string, DaemonClient>();
  private readonly descriptors = new Map<string, HostDescriptor>();
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly eventSubscriptions = new Map<string, { dispose(): void }>();
  private snapshot: HostDescriptor[] = [];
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
      for (const listener of this.eventListeners) listener(event, hostId);
    }));
  }

  private setDescriptors(hosts: HostDescriptor[]): void {
    this.descriptors.clear();
    for (const host of hosts) this.descriptors.set(host.host_id, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async refresh(): Promise<void> {
    const hosts = await this.ipc.invoke<HostDescriptor[]>("hosts_list");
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
    this.install(host.host_id);
    this.descriptors.set(host.host_id, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
    return host;
  }

  async rename(hostId: string, name: string): Promise<void> {
    const host = await this.ipc.invoke<HostDescriptor>("hosts_rename", { hostId, name });
    this.descriptors.set(hostId, host);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async remove(hostId: string): Promise<void> {
    await this.ipc.invoke<boolean>("hosts_remove", { hostId });
    this.eventSubscriptions.get(hostId)?.dispose();
    this.eventSubscriptions.delete(hostId);
    const client = this.clients.get(hostId);
    client?.dispose?.();
    this.clients.delete(hostId);
    this.descriptors.delete(hostId);
    this.snapshot = [...this.descriptors.values()];
    for (const listener of this.listeners) listener();
  }

  async statuses(): Promise<HostTransportStatus[]> {
    return Promise.all([...this.clients].map(async ([hostId, client]) => {
      try {
        const status = await client.transportStatus?.();
        return {
          hostId,
          controlAlive: status?.controlAlive ?? true,
          dataAlive: status?.dataAlive ?? true,
          daemonOutdated: status?.daemonOutdated ?? false,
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
