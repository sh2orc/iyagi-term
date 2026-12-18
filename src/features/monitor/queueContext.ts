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

function runningManaged(workload: WorkloadSummary): boolean {
  return workload.mode === "managed" && (workload.state === "RUNNING" || workload.state === "STARTING" ||
    workload.state === "STOPPING" || workload.state === "DRAINING");
}

/** Resolve the drawer's rows together, retaining ID collisions for host checks. */
export function queueRows(
  entries: readonly QueueEntry[],
  workloads: readonly WorkloadSummary[],
  localHost: HostSample | null,
  remoteHosts: Readonly<Record<string, HostSample>>,
) {
  if (!entries.length) return [];
  const byId = new Map<string, WorkloadSummary[]>();
  const running = new Map<string, number>();
  for (const workload of workloads) {
    const id = workload.workload_id;
    const candidates = byId.get(id);
    if (candidates) candidates.push(workload);
    else byId.set(id, [workload]);
    if (runningManaged(workload)) {
      const hostId = workloadHostId(workload);
      running.set(hostId, (running.get(hostId) ?? 0) + 1);
    }
  }
  return entries.map(entry => queueRow(entry, byId.get(entry.workload_id) ?? [], localHost, remoteHosts, running));
}

/** The resource strip only needs one entry, so it can skip building the index. */
export function queueWaitContext(
  entry: QueueEntry,
  workloads: readonly WorkloadSummary[],
  localHost: HostSample | null,
  remoteHosts: Readonly<Record<string, HostSample>> = {},
): QueueWaitContext {
  return queueRow(entry, workloads, localHost, remoteHosts).context;
}

function queueRow(
  entry: QueueEntry,
  workloads: readonly WorkloadSummary[],
  localHost: HostSample | null,
  remoteHosts: Readonly<Record<string, HostSample>>,
  running?: ReadonlyMap<string, number>,
): { workload: WorkloadSummary | undefined; context: QueueWaitContext } {
  const matches = workloads.filter((workload) => workload.workload_id === entry.workload_id && queueMatchesWorkload(entry, workload));
  // 작업 상태가 queue.changed보다 먼저 도착하면 대기 취소 대상에서 제외한다.
  if (matches.length !== 1 || matches[0].state !== "QUEUED") {
    return { workload: undefined, context: { runningManaged: null, needBytes: null, safeAvailableBytes: null } };
  }
  const workload = matches[0];
  const hostId = workloadHostId(workload);
  return {
    workload,
    context: {
      runningManaged: running ? running.get(hostId) ?? 0
        : workloads.filter(other => runningManaged(other) && workloadHostId(other) === hostId).length,
      needBytes: parseU64(workload.reservation_bytes),
      safeAvailableBytes: safeAvailableBytes(hostId === "local" ? localHost : remoteHosts[hostId] ?? null),
    },
  };
}
