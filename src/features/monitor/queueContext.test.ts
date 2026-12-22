import { describe, expect, it } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { queueRows, queueWaitContext } from "./queueContext";
import { queueWaitText } from "./statusStrings";

const GiB = 1024 ** 3;
const host = {
  physical_total_bytes: { value: String(8 * GiB) },
  physical_available_bytes: { value: String(3 * GiB) },
} as HostSample;
const workload = (id: string, hostId: string, state: string): WorkloadSummary => ({
  workload_id: id, hostId, state, mode: "managed", reservation_bytes: String(2 * GiB),
} as unknown as WorkloadSummary);
const entry = (id: string): QueueEntry => ({ workload_id: id } as QueueEntry);

describe("queue wait context across hosts", () => {
  const workloads = [
    workload("local-wait", "local", "QUEUED"),
    workload("remote-wait", "remote", "QUEUED"),
    workload("local-run", "local", "RUNNING"),
    workload("remote-run-1", "remote", "RUNNING"),
    workload("remote-run-2", "remote", "STARTING"),
    workload("other-run", "other", "RUNNING"),
  ];

  it("uses only the queued workload's host for running count and local telemetry", () => {
    expect(queueWaitContext(entry("local-wait"), workloads, host)).toEqual({
      runningManaged: 1, needBytes: 2 * GiB, safeAvailableBytes: GiB,
    });
    const remote = queueWaitContext(entry("remote-wait"), workloads, host);
    expect(remote).toEqual({ runningManaged: 2, needBytes: 2 * GiB, safeAvailableBytes: null });
    expect(queueWaitText("WAIT_MEMORY_HEADROOM", remote)).toContain("—");
    expect(queueWaitText("WAIT_CONCURRENCY", remote)).toContain("2");
  });

  it("adds this daemon's AI mission runs to the local running count only", () => {
    expect(queueWaitContext(entry("local-wait"), workloads, host, {}, 2).runningManaged).toBe(3);
    expect(queueWaitContext(entry("remote-wait"), workloads, host, {}, 2).runningManaged).toBe(2);
    const rows = queueRows([entry("local-wait"), entry("remote-wait")], workloads, host, {}, 2);
    expect(rows.map(row => row.context.runningManaged)).toEqual([3, 2]);
  });

  it("prefers the daemon ledger's count for the local host and leaves other hosts alone", () => {
    expect(queueWaitContext(entry("local-wait"), workloads, host, {}, 2, 5).runningManaged).toBe(5);
    expect(queueWaitContext(entry("local-wait"), workloads, host, {}, 2, 0).runningManaged).toBe(0);
    expect(queueWaitContext(entry("remote-wait"), workloads, host, {}, 2, 5).runningManaged).toBe(2);
    const rows = queueRows([entry("local-wait"), entry("remote-wait")], workloads, host, {}, 2, 5);
    expect(rows.map(row => row.context.runningManaged)).toEqual([5, 2]);
  });

  it("does not guess host data for missing or ambiguous workload identities", () => {
    const unknown = { runningManaged: null, needBytes: null, safeAvailableBytes: null };
    expect(queueWaitContext(entry("missing"), workloads, host)).toEqual(unknown);
    expect(queueWaitContext(entry("local-wait"), [...workloads, workload("local-wait", "remote", "QUEUED")], host)).toEqual(unknown);
    expect(queueWaitText("WAIT_CONCURRENCY", unknown)).toContain("—");
  });

  it("does not attribute a remote queued entry to a local workload sharing its ID", () => {
    const remoteEntry = { ...entry("local-wait"), hostId: "remote" };
    expect(queueWaitContext(remoteEntry, workloads, host)).toEqual({ runningManaged: null, needBytes: null, safeAvailableBytes: null });
  });

  it("uses the queue host to resolve colliding workload IDs and host telemetry", () => {
    const shared = [workload("same", "local", "QUEUED"), workload("same", "remote", "QUEUED"), workload("remote-run", "remote", "RUNNING")];
    const remote = { ...host, physical_available_bytes: { ...host.physical_available_bytes, value: String(6 * GiB) } };
    const remoteEntry = { ...entry("same"), hostId: "remote" };
    const localEntry = { ...entry("same"), hostId: "local" };
    expect(queueWaitContext(remoteEntry, shared, host, { remote })).toEqual({
      runningManaged: 1, needBytes: 2 * GiB, safeAvailableBytes: 4 * GiB,
    });
    expect(queueWaitContext(localEntry, shared, host, { remote }).safeAvailableBytes).toBe(GiB);
    const entries = [remoteEntry, localEntry, entry("same"), entry("missing")];
    const rows = queueRows(entries, shared, host, { remote });
    expect(rows.map(row => row.workload)).toEqual([shared[1], shared[0], undefined, undefined]);
    expect(rows.map(row => row.context)).toEqual(entries.map(item => queueWaitContext(item, shared, host, { remote })));
  });

  it("uses only the matching remote host sample when it is available", () => {
    const remote = { ...host, physical_available_bytes: { ...host.physical_available_bytes, value: String(6 * GiB) } };
    expect(queueWaitContext(entry("remote-wait"), workloads, host, { other: host, remote }).safeAvailableBytes).toBe(4 * GiB);
    expect(queueWaitContext(entry("remote-wait"), workloads, host, { other: host }).safeAvailableBytes).toBeNull();
  });

  it.each(["physical_total_bytes", "physical_available_bytes"] as const)(
    "does not show retained bytes when the remote host reports %s as unavailable", field => {
      const remote = { ...host, [field]: { ...host[field], quality: "unavailable", reason: "offline" } };
      const waiting = entry("remote-wait");
      const context = queueWaitContext(waiting, workloads, host, { remote });
      expect(queueWaitText("WAIT_MEMORY_HEADROOM", context)).toContain("—");
      expect(queueRows([waiting], workloads, host, { remote })[0].context.safeAvailableBytes).toBeNull();
    },
  );

  it("keeps the queue usable when a remote memory field is missing", () => {
    const missingTotal = { physical_available_bytes: { value: String(6 * GiB) } } as HostSample;
    const missingAvailable = { physical_total_bytes: { value: String(8 * GiB) } } as HostSample;
    for (const remote of [missingTotal, missingAvailable]) {
      expect(queueWaitContext(entry("remote-wait"), workloads, host, { remote })).toEqual({
        runningManaged: 2, needBytes: 2 * GiB, safeAvailableBytes: null,
      });
    }
    expect(queueWaitContext(entry("local-wait"), workloads, host).safeAvailableBytes).toBe(GiB);
  });

  it("counts stopping and draining managed workloads only on the queued host", () => {
    const current = [
      ...workloads,
      workload("remote-stop", "remote", "STOPPING"),
      workload("remote-drain", "remote", "DRAINING"),
      workload("remote-done", "remote", "SUCCEEDED"),
      workload("local-stop", "local", "STOPPING"),
    ];
    expect(queueWaitContext(entry("remote-wait"), current, host).runningManaged).toBe(4);
    expect(queueWaitContext(entry("local-wait"), current, host).runningManaged).toBe(2);
  });
});
