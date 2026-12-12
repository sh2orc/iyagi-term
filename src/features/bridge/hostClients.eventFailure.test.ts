import { expect, it, vi } from "vitest";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import type { IpcAdapter } from "./ipc";
import { HostClientManager, type HostDescriptor } from "./hostClients";

it("delivers remote terminal events to remaining consumers when one throws", async () => {
  const descriptor: HostDescriptor = {
    host_id: "remote", name: "remote", direct_addr: "127.0.0.1:47391",
    color: "#5b8def", control_alive: true, data_alive: true,
  };
  const ipc = {
    invoke: async <T>() => [descriptor] as T,
    channel: () => { throw new Error("unused"); },
  } as IpcAdapter;
  let deliver!: (event: DaemonEvent) => void;
  const remote = {
    events: { subscribe: (listener: (event: DaemonEvent) => void) => {
      deliver = listener;
      return { dispose() {} };
    } },
    dispose() {},
  } as unknown as DaemonClient;
  const manager = new HostClientManager({} as DaemonClient, ipc, () => remote);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new Error("subscriber failed");
  const first = vi.fn().mockImplementationOnce(() => { throw error; });
  const second = vi.fn();
  const event = { kind: "session.output", payload: { session_id: "s", epoch: "e", seq: "1", kind: "output", data_b64: "QQ==", raw_len: 1 } } as DaemonEvent;
  try {
    await manager.ready;
    manager.subscribeEvents(first);
    manager.subscribeEvents(second);
    expect(() => deliver(event)).not.toThrow();
    deliver(event);
    expect(second).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenNthCalledWith(1, event, "remote");
    expect(log).toHaveBeenCalledWith("remote daemon event listener failed", { hostId: "remote", event: "session.output", error });
  } finally {
    manager.dispose();
    log.mockRestore();
  }
});
