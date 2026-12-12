import type { HostSample } from "../../generated/HostSample";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { workloadHostId } from "../../store/workloadMemory";
import { parseU64 } from "./format";
import { safeAvailableBytes } from "./headroom";
import type { QueueWaitContext } from "./statusStrings";

/** Queue entries received from a host carry locally assigned provenance. */
export function queueMatchesWorkload(entry: QueueEntry, workload: WorkloadSummary): boolean {
  const hostId = (entry as QueueEntry & { hostId?: unknown }).hostId;
  return hostId === undefined || (typeof hostId === "string" && hostId.length > 0 && hostId === workloadHostId(workload));
}

/** Queue data is merged across daemons; local telemetry belongs only to the local host. */
export function queueWaitContext(
  entry: QueueEntry,
  workloads: readonly WorkloadSummary[],
  localHost: HostSample | null,
  remoteHosts: Readonly<Record<string, HostSample>> = {},
): QueueWaitContext {
  const matches = workloads.filter((workload) => workload.workload_id === entry.workload_id && queueMatchesWorkload(entry, workload));
  if (matches.length !== 1) {
    return { runningManaged: null, needBytes: null, safeAvailableBytes: null };
  }
  const workload = matches[0];
  const hostId = workloadHostId(workload);
  return {
    runningManaged: workloads.filter((other) =>
      workloadHostId(other) === hostId && other.mode === "managed" &&
      (other.state === "RUNNING" || other.state === "STARTING" || other.state === "STOPPING" || other.state === "DRAINING"),
    ).length,
    needBytes: parseU64(workload.reservation_bytes),
    safeAvailableBytes: safeAvailableBytes(hostId === "local" ? localHost : remoteHosts[hostId] ?? null),
  };
}
