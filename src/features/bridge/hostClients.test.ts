import { describe, expect, it, vi } from "vitest";
import { HostClientManager, type HostDescriptor } from "./hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import type { IpcAdapter } from "./ipc";
import { scopedSessionKey } from "./hostKeys";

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
});
