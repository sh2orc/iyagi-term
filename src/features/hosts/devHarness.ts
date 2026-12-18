/** Plain-browser test seam. Never installed in Tauri or production builds. */
import type { DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";

interface ManagerInternals {
  clients: Map<string, DaemonClient>;
  descriptors: Map<string, HostDescriptor>;
  snapshot: HostDescriptor[];
  listeners: Set<() => void>;
  listenHost(id: string): void;
}

interface MockHostApi {
  client(id: string): DaemonClient;
  add(id: string, name: string, address?: string): void;
  setConnected(id: string, connected: boolean): void;
  input(id: string): string;
}

declare global {
  interface Window { __mockHosts?: MockHostApi }
}

export function installMockHostHarness(manager: HostClientManager): void {
  if (typeof window === "undefined") return;
  const internals = manager as unknown as ManagerInternals;
  const connected = new Map<string, boolean>();
  const inputs = new Map<string, string>();
  window.__mockHosts = {
    client: id => manager.get(id),
    add(id, name, address = "127.0.0.1:47391") {
      const client = new MockDaemonClient({ resourceIntervalMs: 0 });
      const sessionInput = client.sessionInput.bind(client);
      const generation = { value: 0 };
      Object.assign(client, {
        hostInfo: async () => ({ host_name: name, os: "linux", arch: "test", home_dir: "/home/test", daemon_build: "mock" }),
        hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }],
        transportStatus: async () => ({ controlAlive: connected.get(id) === true, dataAlive: connected.get(id) === true, generation: generation.value, daemonOutdated: false }),
        reconnectTransport: async () => {
          if (!connected.get(id)) throw new Error("mock host disconnected");
          generation.value += 1;
        },
        sessionInput: async (params: Parameters<MockDaemonClient["sessionInput"]>[0]) => {
          const result = await sessionInput(params);
          const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
          inputs.set(id, (inputs.get(id) ?? "") + new TextDecoder().decode(bytes));
          return result;
        },
      });
      connected.set(id, true);
      internals.clients.set(id, client);
      internals.descriptors.set(id, { host_id: id, name, direct_addr: address, color: "#5b8def", control_alive: true, data_alive: true });
      internals.listenHost(id);
      internals.snapshot = [...internals.descriptors.values()];
      for (const listener of internals.listeners) listener();
    },
    setConnected(id, online) { connected.set(id, online); },
    input(id) { return inputs.get(id) ?? ""; },
  };
}
