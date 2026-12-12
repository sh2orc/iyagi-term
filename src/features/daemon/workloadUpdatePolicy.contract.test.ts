import { expect, it, vi } from "vitest";
import type { LaunchPolicy } from "../../generated/LaunchPolicy";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { IpcAdapter } from "../bridge/ipc";
import { RealDaemonClient } from "../bridge/realClient";
import { MockDaemonClient } from "./mockClient";

const requested: LaunchPolicy = {
  reservation_bytes: "4096", cpu_slots: 4, enforcement: "observe",
  memory_max_bytes: null, cpu_max_cores: null, pids_max: null,
};

it("returns the daemon's effective policy from the real bridge", async () => {
  const effective: LaunchPolicy = { ...requested, reservation_bytes: "2048", cpu_slots: 2 };
  const invoke = vi.fn(async (command: string) => command === "bridge_rpc"
    ? { workload_id: "workload-1", policy: effective } : null);
  const ipc: IpcAdapter = {
    invoke: invoke as IpcAdapter["invoke"],
    channel: () => ({}),
  };
  const client = new RealDaemonClient(ipc, () => "request-1");
  try {
    const params = { workload_id: "workload-1", policy: requested };
    const result = await client.workloadUpdatePolicy(params);
    expect(result).toEqual({ workload_id: "workload-1", policy: effective });
    expect(invoke).toHaveBeenCalledWith("bridge_rpc", {
      id: "request-1", method: "workload.update_policy", params,
    });
  } finally {
    client.dispose();
  }
});

it("returns the same response shape for a queued mock workload", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0, autoAdmitQueue: false });
  const request: LaunchRequest = {
    request_id: "launch-1", profile_id: "profile", cwd: "/tmp", program: "/bin/sh",
    argv: [], env_overrides: {}, mode: "managed", executor: { kind: "local" },
    cols: 80, rows: 24, priority: 1, policy: requested,
  };
  const launched = await client.workloadLaunch(request);
  const updated = { ...requested, cpu_slots: 2 };
  expect(await client.workloadUpdatePolicy({ workload_id: launched.workload_id, policy: updated }))
    .toEqual({ workload_id: launched.workload_id, policy: updated });
});
