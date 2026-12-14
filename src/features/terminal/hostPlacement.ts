import type { HostSample } from "../../generated/HostSample";
import type { Snapshot } from "../../generated/Snapshot";
import { metricNumber } from "../monitor/format";
import { safeAvailableBytes } from "../monitor/headroom";

/** Must match the reservation used by the shell launch request. */
export const SHELL_RESERVATION_BYTES = 2 * 1024 ** 3;
export const SHELL_CPU_SLOTS = 1;
export type PlacementArchitecture = "aarch64" | "x86_64";
export const PLACEMENT_SAMPLE_MAX_AGE_MS = 10_000;
export const PLACEMENT_DISK_MAX_AGE_MS = 10_000;
/** Matches the daemon's journal-volume retention floor. */
export const JOURNAL_DISK_FLOOR_BYTES = 2 * 1024 ** 3;

export interface PlacementCandidate {
  hostId: string;
  sample: HostSample;
  receivedAt: number;
  controlAlive: boolean;
  dataAlive: boolean;
  daemonOutdated: boolean;
  snapshot: Pick<Snapshot, "workloads" | "queue" | "reconciliation_required">;
  journalMount: string | null;
  architecture: string | null;
  gpuPlacement?: { total: number; available: number } | null;
  journalDiskPlacement?: { mount: string; available_bytes: string } | null;
  reservationPlacement?: { reservation_bytes: string; cpu_slots: number; active?: number; concurrency?: number; cpu_slot_capacity?: number; host_reserve_bytes?: string; managed_budget_bytes?: string } | null;
}

export interface PlacementRequirements {
  architecture?: string;
  requireGpu?: boolean;
  cpuSlots?: number;
  memoryBytes?: number;
  diskBytes?: number;
}

export type PlacementReason = "unavailable" | "busy" | "concurrency" | "cpuUnknown" | "cpuFull" | "memoryUnknown" | "memoryFull" | "gpuUnknown" | "gpuFull" | "diskUnknown" | "diskFull" | "architecture";

export function validPlacementCpuSlots(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1024;
}

export function validPlacementMemoryBytes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function gpuRequirementSupported(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

/** Unknown requirements cannot be enforced by the current reservation RPC. */
export function placementRequirementsSupported(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Reflect.ownKeys(value).some((key) => {
      if (key !== "architecture" && key !== "requireGpu" && key !== "cpuSlots" && key !== "memoryBytes" && key !== "diskBytes") return true;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor || !("value" in descriptor);
    })) return false;
    const requirements = value as PlacementRequirements;
    return gpuRequirementSupported(requirements.requireGpu) &&
      (requirements.cpuSlots === undefined || validPlacementCpuSlots(requirements.cpuSlots)) &&
      (requirements.memoryBytes === undefined || validPlacementMemoryBytes(requirements.memoryBytes)) &&
      (requirements.diskBytes === undefined || validPlacementMemoryBytes(requirements.diskBytes));
  } catch {
    return false;
  }
}

export function architectureKey(value: unknown): PlacementArchitecture | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  if (key === "arm64" || key === "aarch64") return "aarch64";
  if (key === "amd64" || key === "x64" || key === "x86-64" || key === "x86_64") return "x86_64";
  return null;
}

function placementBytes(metric: HostSample["physical_total_bytes"]): number | null {
  if (typeof metric.value !== "string" || !/^\d+$/.test(metric.value)) return null;
  return metricNumber(metric);
}

/** CPU, memory and requested GPU slots use cooperative admission accounting;
 * disk and architecture are sampled only. No physical limits are enforced. */
export function selectHostForShell(candidates: readonly PlacementCandidate[], now: number, requirements: PlacementRequirements = {}): string | null {
  return assessHostsForShell(candidates, now, requirements).hostId;
}

export function assessHostsForShell(candidates: readonly PlacementCandidate[], now: number, requirements: PlacementRequirements = {}): { hostId: string | null; reasons: PlacementReason[] } {
  const reasons = new Set<PlacementReason>();
  const reject = (reason: PlacementReason): never[] => { reasons.add(reason); return []; };
  if (!placementRequirementsSupported(requirements)) return { hostId: null, reasons: ["unavailable"] };
  const requestedSlots = requirements.cpuSlots ?? SHELL_CPU_SLOTS;
  const requestedMemory = requirements.memoryBytes ?? SHELL_RESERVATION_BYTES;
  const requiredArchitecture = requirements.architecture === undefined ? null : architectureKey(requirements.architecture);
  if (requirements.architecture !== undefined && !requiredArchitecture) return { hostId: null, reasons: ["architecture"] };
  const eligible = candidates.flatMap((candidate) => {
    const { sample, receivedAt } = candidate;
    const age = now - receivedAt;
    if (!candidate.controlAlive || !candidate.dataAlive || candidate.daemonOutdated ||
        !Number.isFinite(age) || age < 0 || age >= PLACEMENT_SAMPLE_MAX_AGE_MS ||
        !candidate.snapshot || !Array.isArray(candidate.snapshot.workloads) || !Array.isArray(candidate.snapshot.queue) ||
        typeof candidate.snapshot.reconciliation_required !== "boolean") return reject("unavailable");
    if (candidate.snapshot.reconciliation_required || candidate.snapshot.queue.length !== 0) return reject("busy");
    const ledger = candidate.reservationPlacement;
    if (!ledger || typeof ledger.reservation_bytes !== "string" || !/^\d+$/.test(ledger.reservation_bytes) ||
        !Number.isSafeInteger(Number(ledger.reservation_bytes)) || !Number.isSafeInteger(ledger.cpu_slots) || ledger.cpu_slots < 0 ||
        (ledger.cpu_slot_capacity !== undefined && (!Number.isSafeInteger(ledger.cpu_slot_capacity) || ledger.cpu_slot_capacity < 1)) ||
        (ledger.host_reserve_bytes !== undefined && (!/^\d+$/.test(ledger.host_reserve_bytes) || !Number.isSafeInteger(Number(ledger.host_reserve_bytes)))) ||
        (ledger.managed_budget_bytes !== undefined && (!/^\d+$/.test(ledger.managed_budget_bytes) || !Number.isSafeInteger(Number(ledger.managed_budget_bytes)) || Number(ledger.managed_budget_bytes) < 1))) return reject("unavailable");
    if (sample.pressure !== "NORMAL") return reject(sample.pressure === "WARNING" || sample.pressure === "CRITICAL" ? "memoryFull" : "memoryUnknown");
    if (sample.cpu_pressure !== "NORMAL") return reject(sample.cpu_pressure === "WARNING" || sample.cpu_pressure === "CRITICAL" ? "cpuFull" : "cpuUnknown");
    // The daemon's managed_concurrency counts its ledger only (reserved shells
    // and managed work), never ordinary shells. Older daemons omit both values.
    if (ledger.active !== undefined || ledger.concurrency !== undefined) {
      if (!Number.isSafeInteger(ledger.active) || ledger.active! < 0 ||
          !Number.isSafeInteger(ledger.concurrency) || ledger.concurrency! < 1) return reject("unavailable");
      if (ledger.active! >= ledger.concurrency!) return reject("concurrency");
    }
    if (requiredArchitecture && architectureKey(candidate.architecture) !== requiredArchitecture) return reject("architecture");
    if (requirements.requireGpu) {
      const gpu = candidate.gpuPlacement;
      if (!gpu || !Number.isSafeInteger(gpu.total) || !Number.isSafeInteger(gpu.available) ||
          gpu.total < 0 || gpu.available < 0 || gpu.available > gpu.total) return reject("gpuUnknown");
      if (gpu.total < 1 || gpu.available < 1) return reject("gpuFull");
    }
    const diskAge = sample.disk_sample_age_ms;
    if (!Number.isSafeInteger(diskAge) || diskAge! < 0 || diskAge! + age >= PLACEMENT_DISK_MAX_AGE_MS) return reject("diskUnknown");
    if (!candidate.journalMount || !Array.isArray(sample.disks)) return reject("diskUnknown");
    if (sample.disks.some((disk) => !disk || typeof disk !== "object")) return reject("diskUnknown");
    const disks = sample.disks.filter((disk) => disk.mount === candidate.journalMount);
    if (disks.length !== 1) return reject("diskUnknown");
    const usable = (quality: string | undefined) => quality === "measured" || quality === "estimated";
    if (!usable(disks[0].free_bytes?.quality) || !usable(disks[0].capacity_bytes?.quality)) return reject("diskUnknown");
    const diskFree = placementBytes(disks[0].free_bytes);
    const diskCapacity = placementBytes(disks[0].capacity_bytes);
    if (diskFree === null || diskCapacity === null || !Number.isSafeInteger(diskFree) ||
        !Number.isSafeInteger(diskCapacity) || diskCapacity <= 0 || diskFree > diskCapacity) return reject("diskUnknown");
    if (diskFree < JOURNAL_DISK_FLOOR_BYTES) return reject("diskFull");
    if (requirements.diskBytes !== undefined) {
      const disk = candidate.journalDiskPlacement;
      if (!disk || disk.mount !== candidate.journalMount || typeof disk.available_bytes !== "string" || !/^\d+$/.test(disk.available_bytes)) return reject("diskUnknown");
      const availableDisk = Number(disk.available_bytes);
      if (!Number.isSafeInteger(availableDisk)) return reject("diskUnknown");
      if (availableDisk < requirements.diskBytes || diskFree - JOURNAL_DISK_FLOOR_BYTES < requirements.diskBytes) return reject("diskFull");
    }
    if (!usable(sample.physical_total_bytes?.quality) || !usable(sample.physical_available_bytes?.quality)) return reject("memoryUnknown");
    const total = placementBytes(sample.physical_total_bytes);
    const available = placementBytes(sample.physical_available_bytes);
    if (!usable(sample.cpu_cores_used?.quality) || typeof sample.cpu_cores_used?.value !== "number") return reject("cpuUnknown");
    const used = metricNumber(sample.cpu_cores_used);
    const cores = sample.logical_cpu_count;
    if (total === null || available === null || total <= 0 || available > total ||
        !Number.isSafeInteger(total) || !Number.isSafeInteger(available)) return reject("memoryUnknown");
    if (used === null || !Number.isSafeInteger(cores) || cores < 1 || used < 0 || used > cores) return reject("cpuUnknown");
    if (cores - used < requestedSlots) return reject("cpuFull");
    let reserved = 0;
    let reservedSlots = 0;
    for (const workload of candidate.snapshot.workloads) {
      if (!workload || typeof workload !== "object") return reject("unavailable");
      // Unknown reservation ownership stays conservative for compatibility
      // with daemons that predate WorkloadSummary.reserved.
      if (workload.mode !== "managed" && workload.mode !== "shell") return reject("unavailable");
      if (workload.state === "QUEUED") return reject("busy");
      if (["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(workload.state)) continue;
      // Explicit ordinary shells do not own cooperative reservations. An older
      // daemon omits this flag, so unknown workloads stay conservative.
      if (workload.reserved === false) continue;
      if (!["STARTING", "RUNNING", "STOPPING", "DRAINING"].includes(workload.state) ||
          typeof workload.reservation_bytes !== "string" || !/^\d+$/.test(workload.reservation_bytes) || !Number.isSafeInteger(workload.cpu_slots) || workload.cpu_slots < 1) return reject("unavailable");
      const bytes = Number(workload.reservation_bytes);
      if (!Number.isSafeInteger(bytes) || bytes < 0) return reject("unavailable");
      reserved += bytes;
      reservedSlots += workload.cpu_slots;
      if (!Number.isSafeInteger(reserved) || !Number.isSafeInteger(reservedSlots)) return reject("unavailable");
    }
    // Snapshots and host.info are independently sampled. Never count less
    // than either view, including reservations whose shell has already exited.
    reserved = Math.max(reserved, Number(ledger.reservation_bytes));
    reservedSlots = Math.max(reservedSlots, ledger.cpu_slots);
    // Count each whole commitment even if partly resident: this can reject a
    // viable host, but stale per-process usage cannot overstate free memory.
    const hostReserve = ledger.host_reserve_bytes === undefined
      ? Math.max(2 * 1024 ** 3, Math.ceil(total * 0.15))
      : Number(ledger.host_reserve_bytes);
    const managedBudget = ledger.managed_budget_bytes === undefined ? Math.floor(total / 2) : Number(ledger.managed_budget_bytes);
    const safe = ledger.host_reserve_bytes === undefined ? safeAvailableBytes(sample) : Math.max(0, available - hostReserve);
    const free = safe === null ? null : Math.max(0, Math.min(safe, available - hostReserve) - reserved);
    if (free === null) return reject("memoryUnknown");
    if (free < requestedMemory || reserved > managedBudget - requestedMemory) return reject("memoryFull");
    // The daemon counts only the CPUs it may use (affinity, cgroup quota),
    // which can be fewer than the sample's; older daemons omit the value.
    if (reservedSlots + requestedSlots > (ledger.cpu_slot_capacity ?? Math.max(1, Math.floor(cores / 2)))) return reject("cpuFull");
    return [{ hostId: candidate.hostId, cpuFreeFraction: (cores - used) / cores, free }];
  });
  eligible.sort((a, b) => b.cpuFreeFraction - a.cpuFreeFraction || b.free - a.free || a.hostId.localeCompare(b.hostId));
  return { hostId: eligible[0]?.hostId ?? null, reasons: reasons.size ? [...reasons] : eligible.length ? [] : ["unavailable"] };
}
