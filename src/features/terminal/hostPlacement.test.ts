import { describe, expect, it } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import { assessHostsForShell, selectHostForShell, type PlacementCandidate } from "./hostPlacement";

const GiB = 1024 ** 3;
const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
function candidate(hostId: string, availableGiB: number, cpu: number): PlacementCandidate {
  return {
    hostId, receivedAt: 10_000, controlAlive: true, dataAlive: true, daemonOutdated: false,
    architecture: "x86_64",
    journalMount: "/",
    reservationPlacement: { reservation_bytes: "0", cpu_slots: 0 },
    snapshot: { workloads: [], queue: [], reconciliation_required: false },
    sample: {
      disk_sample_age_ms: 0,
      physical_total_bytes: metric(String(16 * GiB)),
      physical_available_bytes: metric(String(availableGiB * GiB)),
      cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL",
      disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }],
    } as HostSample,
  };
}

describe("automatic shell placement", () => {
  it("ignores hosts with malformed byte metrics while still considering healthy hosts", () => {
    const badMemory = candidate("bad-memory", 12, 0);
    badMemory.sample.physical_available_bytes = metric("0x300000000");
    const badTotal = candidate("bad-total", 12, 0);
    badTotal.sample.physical_total_bytes = metric("1.7179869184e10");
    const badDisk = candidate("bad-disk", 12, 0);
    badDisk.sample.disks[0].free_bytes = metric("0x500000000");
    const healthy = candidate("healthy", 12, 2);
    expect(selectHostForShell([badMemory, badTotal, badDisk, healthy], 10_500)).toBe("healthy");
    expect(assessHostsForShell([badMemory], 10_500).reasons).toEqual(["memoryUnknown"]);
    expect(assessHostsForShell([badTotal], 10_500).reasons).toEqual(["memoryUnknown"]);
    expect(assessHostsForShell([badDisk], 10_500).reasons).toEqual(["diskUnknown"]);
  });
  it("skips malformed disk or workload entries without blocking a healthy host", () => {
    const badDisk = candidate("bad-disk", 12, 0);
    badDisk.sample.disks = [null] as never;
    const badWorkload = candidate("bad-workload", 12, 0);
    badWorkload.snapshot.workloads = [null] as never;
    const healthy = candidate("healthy", 12, 2);
    expect(selectHostForShell([badDisk, badWorkload, healthy], 10_500)).toBe("healthy");
    expect(selectHostForShell([badDisk, badWorkload], 10_500)).toBeNull();
    expect(assessHostsForShell([badDisk], 10_500).reasons).toEqual(["diskUnknown"]);
    expect(assessHostsForShell([badWorkload], 10_500).reasons).toEqual(["unavailable"]);
  });
  it("counts a terminated shell's retained reservation until the ledger releases it", () => {
    const host = candidate("held", 12, 1);
    host.snapshot.workloads = [{ workload_id: "shell", mode: "shell", state: "SUCCEEDED", reservation_bytes: String(7 * GiB), cpu_slots: 4 } as never];
    const held = { ...host, reservationPlacement: { reservation_bytes: String(7 * GiB), cpu_slots: 4 } };
    expect(selectHostForShell([held], 10_500)).toBeNull();
    expect(selectHostForShell([{ ...held, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0 } }], 10_500)).toBe("held");
    expect(selectHostForShell([{ ...held, reservationPlacement: { reservation_bytes: String(7 * GiB), cpu_slots: 1 } }], 10_500)).toBeNull();
    expect(selectHostForShell([{ ...held, reservationPlacement: { reservation_bytes: "0", cpu_slots: 4 } }], 10_500)).toBeNull();
  });

  it.each(["explicit", "omitted"])("checks concurrency in a newer snapshot with the managed reservation flag %s", flag => {
    const host = candidate("preferred", 12, 1);
    host.reservationPlacement = { reservation_bytes: String(GiB), cpu_slots: 1, active: 1, concurrency: 2 };
    const workload: Partial<typeof host.snapshot.workloads[number]> = {
      mode: "shell", state: "RUNNING", reserved: true, reservation_bytes: String(GiB), cpu_slots: 1,
    };
    host.snapshot.workloads = [
      { ...workload, workload_id: "one" },
      { ...workload, workload_id: "two", mode: "managed", state: "STARTING" },
    ] as typeof host.snapshot.workloads;
    if (flag === "omitted") delete host.snapshot.workloads[1].reserved;
    const other = candidate("other", 12, 2);
    expect.soft(assessHostsForShell([host], 10_500)).toEqual({ hostId: null, reasons: ["concurrency"] });
    expect(selectHostForShell([host, other], 10_500)).toBe("other");

    // The remaining reservation can appear in both replies. Count it only once.
    host.snapshot.workloads[1].state = "SUCCEEDED";
    expect(selectHostForShell([host, other], 10_500)).toBe("preferred");
    // A legacy shell, unlike managed work, need not hold a reservation.
    host.snapshot.workloads[1].mode = "shell";
    host.snapshot.workloads[1].state = "RUNNING";
    delete host.snapshot.workloads[1].reserved;
    expect(selectHostForShell([host, other], 10_500)).toBe("preferred");
  });

  it("skips a host whose daemon ledger is at its concurrency limit", () => {
    const full = candidate("full", 12, 1);
    full.reservationPlacement = { reservation_bytes: String(2 * GiB), cpu_slots: 1, active: 2, concurrency: 2 };
    const open = candidate("open", 12, 2);
    open.reservationPlacement = { reservation_bytes: "0", cpu_slots: 0, active: 1, concurrency: 2 };
    expect(selectHostForShell([full, open], 10_500)).toBe("open");
    expect(assessHostsForShell([full], 10_500)).toEqual({ hostId: null, reasons: ["concurrency"] });
    // Ordinary shells in the snapshot never count toward the daemon's limit.
    open.snapshot.workloads = [1, 2, 3].map((n) => ({ workload_id: `s${n}`, mode: "shell", state: "RUNNING", reservation_bytes: "0", cpu_slots: 1 }) as never);
    expect(selectHostForShell([open], 10_500)).toBe("open");
    for (const bad of [{ active: -1, concurrency: 2 }, { active: 0, concurrency: 0 }, { active: 1 }, { concurrency: 2 }, { active: 0.5, concurrency: 2 }]) {
      expect(assessHostsForShell([{ ...open, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0, ...bad } }], 10_500).reasons).toEqual(["unavailable"]);
    }
  });

  it("rejects concurrency beyond the daemon's u32 range and selects a valid fallback", () => {
    const preferred = candidate("preferred", 12, 1);
    const fallback = candidate("fallback", 12, 2);
    preferred.reservationPlacement = { reservation_bytes: "0", cpu_slots: 0, active: 0, concurrency: 0xffff_ffff };
    expect(selectHostForShell([preferred, fallback], 10_500)).toBe("preferred");
    preferred.reservationPlacement.concurrency = 0x1_0000_0000;
    expect.soft(assessHostsForShell([preferred], 10_500)).toEqual({ hostId: null, reasons: ["unavailable"] });
    expect(selectHostForShell([preferred, fallback], 10_500)).toBe("fallback");
  });

  it("does not guess ledger reservations when an older daemon omits them", () => {
    const host = candidate("old", 12, 1);
    expect(selectHostForShell([{ ...host, reservationPlacement: undefined }], 10_500)).toBeNull();
    expect(selectHostForShell([{ ...host, reservationPlacement: { reservation_bytes: "bad", cpu_slots: 0 } }], 10_500)).toBeNull();
    expect(selectHostForShell([{ ...host, reservationPlacement: { reservation_bytes: "0", cpu_slots: -1 } }], 10_500)).toBeNull();
  });
  it("reports the resource that prevents placement without guessing missing inventory", () => {
    const host = candidate("host", 12, 1);
    expect(assessHostsForShell([host], 10_500, { requireGpu: true }).reasons).toEqual(["gpuUnknown"]);
    expect(assessHostsForShell([{ ...host, gpuPlacement: { total: 1, available: 0 } }], 10_500, { requireGpu: true }).reasons).toEqual(["gpuFull"]);
    expect(assessHostsForShell([host], 10_500, { diskBytes: GiB }).reasons).toEqual(["diskUnknown"]);
    expect(assessHostsForShell([{ ...host, journalDiskPlacement: { mount: "/", available_bytes: "0" } }], 10_500, { diskBytes: GiB }).reasons).toEqual(["diskFull"]);
    expect(assessHostsForShell([candidate("cpu", 12, 7)], 10_500, { cpuSlots: 2 }).reasons).toEqual(["cpuFull"]);
    expect(assessHostsForShell([candidate("memory", 3, 1)], 10_500, { memoryBytes: 4 * GiB }).reasons).toEqual(["memoryFull"]);
    const missingCpu = candidate("cpu-unknown", 12, 1);
    missingCpu.sample.cpu_cores_used = { value: null, quality: "unavailable", source: "test", reason: null };
    expect(assessHostsForShell([missingCpu], 10_500).reasons).toEqual(["cpuUnknown"]);
    const missingMemory = candidate("memory-unknown", 12, 1);
    missingMemory.sample.physical_available_bytes = { value: null, quality: "unavailable", source: "test", reason: null };
    expect(assessHostsForShell([missingMemory], 10_500).reasons).toEqual(["memoryUnknown"]);
  });
  it("selects an eligible connected host using CPU and memory headroom", () => {
    const local = candidate("local", 8, 7);
    const remote = candidate("remote", 10, 2);
    expect(selectHostForShell([local, remote], 10_500)).toBe("remote");
    expect(selectHostForShell([remote, local], 10_500)).toBe("remote");
  });

  it("excludes hosts whose managed queue is busy or unknown", () => {
    const busy = candidate("busy", 12, 1);
    const free = candidate("free", 12, 2);
    busy.snapshot.queue = [{ workload_id: "queued" } as never];
    expect(selectHostForShell([busy, free], 10_500)).toBe("free");
    const unknown = candidate("unknown", 12, 1);
    delete (unknown.snapshot as Partial<typeof unknown.snapshot>).queue;
    expect(selectHostForShell([unknown], 10_500)).toBeNull();
  });

  it("does not bypass a queued workload when its queue snapshot is temporarily empty", () => {
    const busy = candidate("busy", 12, 0);
    busy.snapshot.workloads = [{ workload_id: "waiting", mode: "managed", state: "QUEUED" } as never];
    const healthy = candidate("healthy", 12, 2);
    expect(selectHostForShell([busy, healthy], 10_500)).toBe("healthy");
    expect(assessHostsForShell([busy], 10_500).reasons).toEqual(["busy"]);
    busy.snapshot.workloads[0] = { ...busy.snapshot.workloads[0], state: "CANCELLED" };
    expect(selectHostForShell([busy], 10_500)).toBe("busy");
  });

  it("fails closed for stale, disconnected, pressured, unknown or insufficient hosts", () => {
    const stale = { ...candidate("stale", 12, 1), receivedAt: 0 };
    const offline = { ...candidate("offline", 12, 1), controlAlive: false };
    const pressure = candidate("pressure", 12, 1);
    pressure.sample.pressure = "CRITICAL";
    const unknown = candidate("unknown", 12, 1);
    unknown.sample.cpu_cores_used = { value: null, quality: "unavailable", source: "test", reason: null };
    const full = candidate("full", 3, 1);
    expect(selectHostForShell([stale, offline, pressure, unknown, full], 11_000)).toBeNull();
  });

  it("rejects malformed CPU metrics when placing a combined resource request", () => {
    const malformed = candidate("malformed", 12, 0);
    const healthy = candidate("healthy", 12, 2);
    for (const host of [malformed, healthy]) {
      host.gpuPlacement = { total: 1, available: 1 };
      host.journalDiskPlacement = { mount: "/", available_bytes: String(2 * GiB) };
    }
    const requirements = { cpuSlots: 2, memoryBytes: 4 * GiB, requireGpu: true, diskBytes: GiB };
    for (const value of ["0", "0x0", "1e-2"]) {
      malformed.sample.cpu_cores_used = metric(value) as never;
      expect(assessHostsForShell([malformed], 10_500, requirements).reasons).toEqual(["cpuUnknown"]);
      expect(selectHostForShell([malformed, healthy], 10_500, requirements)).toBe("healthy");
    }
    malformed.sample.cpu_cores_used = metric(0);
    expect(selectHostForShell([malformed, healthy], 10_500, requirements)).toBe("malformed");
    malformed.sample.logical_cpu_count = 2 ** 32;
    expect.soft(selectHostForShell([malformed, healthy], 10_500, requirements)).toBe("healthy");
    expect(assessHostsForShell([malformed], 10_500, requirements).reasons).toEqual(["cpuUnknown"]);
    malformed.sample.logical_cpu_count = 2 ** 32 - 1;
    expect(selectHostForShell([malformed, healthy], 10_500, requirements)).toBe("malformed");
  });

  it("requires a measured or estimated CPU reading for placement", () => {
    const invalid = candidate("invalid", 12, 1);
    invalid.sample.cpu_cores_used = { ...invalid.sample.cpu_cores_used, quality: "unknown" as never };
    expect(selectHostForShell([invalid], 10_500)).toBeNull();
    invalid.sample.cpu_cores_used = { ...invalid.sample.cpu_cores_used, quality: "estimated" };
    expect(selectHostForShell([invalid], 10_500)).toBe("invalid");
  });

  it("requires trustworthy total and available memory values", () => {
    const host = candidate("memory", 12, 1);
    for (const field of ["physical_total_bytes", "physical_available_bytes"] as const) {
      const missing = { ...host, sample: { ...host.sample, [field]: undefined } } as unknown as PlacementCandidate;
      expect(selectHostForShell([missing], 10_500)).toBeNull();
      for (const quality of ["unavailable", "unknown"] as const) {
        const altered = { ...host, sample: { ...host.sample, [field]: { ...host.sample[field], quality } } } as PlacementCandidate;
        expect(selectHostForShell([altered], 10_500)).toBeNull();
      }
      const estimated = { ...host, sample: { ...host.sample, [field]: { ...host.sample[field], quality: "estimated" } } } as PlacementCandidate;
      expect(selectHostForShell([estimated], 10_500)).toBe("memory");
    }
  });

  it.each([
    ["number", 0],
    ["object", { toString: null }],
  ])("rejects malformed memory reservations for a memory-and-disk request (%s)", (_kind, value) => {
    const malformed = candidate("malformed", 12, 0);
    const healthy = candidate("healthy", 12, 2);
    for (const host of [malformed, healthy]) {
      host.journalDiskPlacement = { mount: "/", available_bytes: String(2 * GiB) };
    }
    malformed.snapshot.workloads = [{
      workload_id: "existing", mode: "managed", state: "RUNNING",
      reservation_bytes: value, cpu_slots: 1,
    } as never];
    const requirements = { memoryBytes: 4 * GiB, diskBytes: GiB };
    expect(assessHostsForShell([malformed], 10_500, requirements).reasons).toEqual(["unavailable"]);
    expect(selectHostForShell([malformed, healthy], 10_500, requirements)).toBe("healthy");
  });

  it("accounts for live managed commitments and refuses unknown reservations", () => {
    const reserved = candidate("reserved", 10, 1);
    reserved.snapshot.workloads = [{ workload_id: "w", mode: "managed", state: "STARTING", reservation_bytes: String(6 * GiB), cpu_slots: 1, usage: null } as never];
    const free = candidate("free", 10, 2);
    expect(selectHostForShell([reserved, free], 10_500)).toBe("free");
    const slots = candidate("slots", 12, 1);
    slots.snapshot.workloads = [{ workload_id: "w", mode: "managed", state: "RUNNING", reservation_bytes: String(GiB), cpu_slots: 4, usage: null } as never];
    const unknown = candidate("unknown-reservation", 12, 1);
    unknown.snapshot.workloads = [{ workload_id: "w", mode: "managed", state: "STOPPING", reservation_bytes: "invalid", cpu_slots: 1, usage: null } as never];
    const reconciling = candidate("reconciling", 12, 1);
    reconciling.snapshot.reconciliation_required = true;
    expect(selectHostForShell([reserved, slots, unknown, reconciling], 10_500)).toBeNull();
    for (const owner of [{ mode: "managed" }, { mode: "shell", reserved: true }] as const) {
      unknown.snapshot.workloads = [{
        ...unknown.snapshot.workloads[0], ...owner, state: "RUNNING", reservation_bytes: "0",
      }];
      expect.soft(assessHostsForShell([unknown], 10_500).reasons).toEqual(["unavailable"]);
      expect.soft(selectHostForShell([unknown, free], 10_500)).toBe("free");
      unknown.snapshot.workloads[0].reservation_bytes = "1";
      expect(selectHostForShell([unknown, free], 10_500)).toBe("unknown-reservation");
    }
  });

  it("accounts conservatively for active shells whose reservation status is not exposed", () => {
    const busy = candidate("busy", 12, 1);
    busy.snapshot.workloads = [{ workload_id: "shell", mode: "shell", state: "RUNNING", reservation_bytes: String(7 * GiB), cpu_slots: 1 } as never];
    const free = candidate("free", 12, 2);
    expect(selectHostForShell([busy, free], 10_500)).toBe("free");
    busy.snapshot.workloads[0] = { ...busy.snapshot.workloads[0], reservation_bytes: "unknown" };
    expect(selectHostForShell([busy], 10_500)).toBeNull();
    busy.snapshot.workloads[0] = { ...busy.snapshot.workloads[0], state: "SUCCEEDED" };
    expect(selectHostForShell([busy], 10_500)).toBe("busy");
  });

  it("rejects unknown workload states even for unreserved shells during combined placement", () => {
    const preferred = candidate("preferred", 12, 0);
    const fallback = candidate("fallback", 12, 2);
    for (const host of [preferred, fallback]) {
      host.gpuPlacement = { total: 1, available: 1 };
      host.journalDiskPlacement = { mount: "/", available_bytes: String(2 * GiB) };
    }
    const requirements = { cpuSlots: 2, memoryBytes: 4 * GiB, requireGpu: true, diskBytes: GiB };
    const shell = { mode: "shell", reserved: false, reservation_bytes: String(7 * GiB), cpu_slots: 4 };
    for (const state of [undefined, "UNKNOWN"]) {
      preferred.snapshot.workloads = [{ ...shell, state } as never];
      expect(assessHostsForShell([preferred], 10_500, requirements).reasons).toEqual(["unavailable"]);
      expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("fallback");
    }
    preferred.snapshot.workloads = [{ ...shell, state: "RUNNING" } as never];
    expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("preferred");
  });

  it("skips a host reporting live managed work without a reservation during combined placement", () => {
    const preferred = candidate("preferred", 12, 0);
    const fallback = candidate("fallback", 12, 2);
    for (const host of [preferred, fallback]) {
      host.gpuPlacement = { total: 1, available: 1 };
      host.journalDiskPlacement = { mount: "/", available_bytes: String(2 * GiB) };
    }
    const requirements = { cpuSlots: 2, memoryBytes: 4 * GiB, requireGpu: true, diskBytes: GiB };
    const work = { mode: "managed", reserved: false, reservation_bytes: String(GiB), cpu_slots: 1 };
    for (const state of ["STARTING", "RUNNING", "STOPPING", "DRAINING"]) {
      preferred.snapshot.workloads = [{ ...work, state } as never];
      expect(assessHostsForShell([preferred], 10_500, requirements).reasons).toEqual(["unavailable"]);
      expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("fallback");
    }
    preferred.snapshot.workloads[0].state = "SUCCEEDED";
    expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("preferred");
  });

  it("selects a healthy fallback when a present reserved flag is not boolean", () => {
    const preferred = candidate("preferred", 12, 0);
    const fallback = candidate("fallback", 12, 2);
    const shell = { mode: "shell", state: "RUNNING", reservation_bytes: String(GiB), cpu_slots: 1 };
    preferred.snapshot.workloads = [shell as never];
    expect(selectHostForShell([preferred, fallback], 10_500)).toBe("preferred");

    for (const reserved of ["false", "true", 0, 1, null, undefined]) {
      preferred.snapshot.workloads = [{ ...shell, reserved } as never];
      expect(assessHostsForShell([preferred], 10_500)).toEqual({ hostId: null, reasons: ["unavailable"] });
      expect(selectHostForShell([preferred, fallback], 10_500)).toBe("fallback");
    }
  });

  it("uses explicit reservation ownership to avoid charging ordinary shells", () => {
    const ordinary = candidate("ordinary", 12, 1);
    ordinary.snapshot.workloads = [{
      workload_id: "shell", mode: "shell", state: "RUNNING",
      reservation_bytes: String(7 * GiB), cpu_slots: 4, reserved: false,
    } as never];
    expect(selectHostForShell([ordinary], 10_500)).toBe("ordinary");

    const reserved = candidate("reserved", 12, 1);
    reserved.snapshot.workloads = [{
      workload_id: "reserved", mode: "shell", state: "RUNNING",
      reservation_bytes: String(7 * GiB), cpu_slots: 4, reserved: true,
    } as never];
    expect(selectHostForShell([reserved], 10_500)).toBeNull();

    const legacy = candidate("legacy", 12, 1);
    legacy.snapshot.workloads = [{
      workload_id: "legacy", mode: "shell", state: "RUNNING",
      reservation_bytes: String(7 * GiB), cpu_slots: 4,
    } as never];
    expect(selectHostForShell([legacy], 10_500)).toBeNull();
  });

  it("checks the journal volume rather than a different, roomier disk", () => {
    const low = candidate("low", 12, 1);
    low.journalMount = "/data";
    low.sample.disks.push({ mount: "/data", capacity_bytes: metric(String(40 * GiB)), free_bytes: metric(String(GiB)) });
    const healthy = candidate("healthy", 12, 2);
    expect(selectHostForShell([low, healthy], 10_500)).toBe("healthy");
    const unknown = candidate("unknown", 12, 1);
    unknown.journalMount = null;
    const missing = candidate("missing", 12, 1);
    missing.journalMount = "/missing";
    const unavailable = candidate("unavailable", 12, 1);
    unavailable.sample.disks[0].free_bytes = { value: null, source: "test", quality: "unavailable", reason: "test" };
    const inconsistent = candidate("inconsistent", 12, 1);
    inconsistent.sample.disks[0].free_bytes = metric(String(101 * GiB));
    const duplicate = candidate("duplicate", 12, 1);
    duplicate.sample.disks.push({ ...duplicate.sample.disks[0] });
    const badQuality = candidate("bad-quality", 12, 1);
    badQuality.sample.disks[0].free_bytes = { ...badQuality.sample.disks[0].free_bytes, quality: "unknown" as never };
    expect(selectHostForShell([low, unknown, missing, unavailable, inconsistent, duplicate, badQuality], 10_500)).toBeNull();
    const boundary = candidate("boundary", 12, 1);
    boundary.sample.disks[0].free_bytes = metric(String(2 * GiB));
    expect(selectHostForShell([boundary], 10_500)).toBe("boundary");
  });

  it("rejects disk readings whose own age is missing, invalid or too old", () => {
    const fresh = candidate("fresh", 12, 1);
    const withAge = (age: unknown) => ({ ...fresh, sample: { ...fresh.sample, disk_sample_age_ms: age } as HostSample });
    expect(selectHostForShell([withAge(9_499)], 10_500)).toBe("fresh");
    expect(selectHostForShell([withAge(9_500)], 10_500)).toBeNull();
    expect(selectHostForShell([withAge(undefined), withAge(-1), withAge("0"), withAge(Number.NaN)], 10_500)).toBeNull();
  });

  it("selects the requested CPU architecture and rejects unknown architecture or GPU requirements", () => {
    const arm = { ...candidate("arm", 12, 1), architecture: "aarch64" };
    const x86 = candidate("x86", 12, 2);
    expect(selectHostForShell([arm, x86], 10_500, { architecture: "amd64" })).toBe("x86");
    expect(selectHostForShell([arm, x86], 10_500, { architecture: "arm64" })).toBe("arm");
    expect(selectHostForShell([{ ...x86, architecture: null }], 10_500, { architecture: "x86_64" })).toBeNull();
    expect(selectHostForShell([arm, x86], 10_500, { architecture: "!invalid" })).toBeNull();
    expect(selectHostForShell([arm, x86], 10_500, { requireGpu: true })).toBeNull();
    expect(selectHostForShell([{ ...x86, architecture: null }], 10_500)).toBe("x86");
  });

  it("does not treat unknown architecture labels as supported or verified", () => {
    const unknown = { ...candidate("unknown", 12, 1), architecture: "unknown" };
    expect(selectHostForShell([unknown], 10_500, { architecture: "unknown" })).toBeNull();
    expect(selectHostForShell([unknown], 10_500, { architecture: "arm64" })).toBeNull();
    expect(selectHostForShell([{ ...unknown, architecture: "aarch64" }], 10_500, { architecture: "unknown" })).toBeNull();
    expect(selectHostForShell([{ ...unknown, architecture: "x86_64" }], 10_500, { architecture: "arm64" })).toBeNull();
  });

  it("never treats unverified GPU claims or malformed GPU requirements as support", () => {
    const reported = { ...candidate("reported", 12, 1), gpu: { count: 8 } };
    const unknown = candidate("unknown", 12, 2);
    expect(selectHostForShell([reported, unknown], 10_500, { requireGpu: true })).toBeNull();
    for (const requirement of [null, 0, "false", {}]) {
      expect(selectHostForShell([reported], 10_500, { requireGpu: requirement } as never)).toBeNull();
    }
    expect(selectHostForShell([reported], 10_500, { requireGpu: false })).toBe("reported");
  });

  it("rejects a GPU requirement combined with CPU and architecture when inventory is absent or unverified", () => {
    const host = { ...candidate("host", 12, 1), architecture: "aarch64" };
    const claimedEmpty = { ...host, gpu: { count: 0 } };
    const claimedOne = { ...host, gpu: { count: 1 } };
    const requirements = { architecture: "arm64", cpuSlots: 2, requireGpu: true };
    expect(selectHostForShell([], 10_500, requirements)).toBeNull();
    expect(selectHostForShell([host], 10_500, requirements)).toBeNull();
    expect(selectHostForShell([claimedEmpty], 10_500, requirements)).toBeNull();
    expect(selectHostForShell([claimedOne], 10_500, requirements)).toBeNull();
  });

  it("selects only a host reporting available versioned GPU capacity", () => {
    const full = { ...candidate("full", 12, 1), gpuPlacement: { total: 1, available: 0 } };
    const free = { ...candidate("free", 12, 2), gpuPlacement: { total: 1, available: 1 } };
    expect(selectHostForShell([full, free], 10_500, { requireGpu: true })).toBe("free");
    expect(selectHostForShell([full], 10_500, { requireGpu: true })).toBeNull();
    for (const gpuPlacement of [{ total: 1, available: 2 }, { total: 1, available: -1 }, { total: 1, available: NaN }]) {
      expect(selectHostForShell([{ ...free, gpuPlacement }], 10_500, { requireGpu: true })).toBeNull();
    }
  });

  it("rejects unrecognized resource requirements instead of silently placing the shell", () => {
    const host = candidate("host", 12, 1);
    for (const requirement of [{ gpuCount: 1 }, { accelerator: { kind: "gpu" } }, { diskBytes: 100 }]) {
      expect(selectHostForShell([host], 10_500, requirement as never)).toBeNull();
    }
    const accessor = Object.defineProperty({}, "architecture", { get: () => { throw new Error("unexpected getter"); } });
    for (const requirement of [null, [], Object.create({ gpuCount: 1 }), accessor]) {
      expect(selectHostForShell([host], 10_500, requirement as never)).toBeNull();
    }
  });

  it("uses the daemon's CPU slot capacity when it may use fewer CPUs than the sample shows", () => {
    // 8 sampled CPUs would give 4 slots; a daemon limited to 2 CPUs has 1.
    const limited = candidate("limited", 12, 1);
    limited.reservationPlacement = { reservation_bytes: "0", cpu_slots: 0, cpu_slot_capacity: 1 };
    expect(assessHostsForShell([limited], 10_500, { cpuSlots: 2 })).toEqual({ hostId: null, reasons: ["cpuFull"] });
    expect(selectHostForShell([limited], 10_500)).toBe("limited");
    expect(selectHostForShell([{ ...limited, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0 } }], 10_500, { cpuSlots: 2 })).toBe("limited");
    for (const cpu_slot_capacity of [0, -1, 1.5, "2", null]) {
      expect(assessHostsForShell([{ ...limited, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0, cpu_slot_capacity } as never }], 10_500).reasons).toEqual(["unavailable"]);
    }
    const fallback = candidate("fallback", 12, 2);
    limited.reservationPlacement.cpu_slot_capacity = 5;
    expect.soft(assessHostsForShell([limited], 10_500, { cpuSlots: 5 }).reasons).toEqual(["unavailable"]);
    expect(selectHostForShell([limited, fallback], 10_500, { cpuSlots: 4 })).toBe("fallback");
    limited.reservationPlacement.cpu_slot_capacity = 4;
    expect(selectHostForShell([limited, fallback], 10_500, { cpuSlots: 4 })).toBe("limited");
  });

  it("selects hosts with enough observed and unreserved CPU slots", () => {
    const busy = candidate("busy", 12, 6.5);
    const free = candidate("free", 12, 6);
    expect(selectHostForShell([busy, free], 10_500, { cpuSlots: 2 })).toBe("free");
    free.snapshot.workloads = [{ mode: "managed", state: "RUNNING", reservation_bytes: String(GiB), cpu_slots: 3 } as never];
    expect(selectHostForShell([busy, free], 10_500, { cpuSlots: 2 })).toBeNull();
    for (const cpuSlots of [0, -1, 1.5, 1025, null, "2"]) {
      expect(selectHostForShell([candidate("host", 12, 1)], 10_500, { cpuSlots } as never)).toBeNull();
    }
  });

  it("selects hosts with enough memory for the requested reservation", () => {
    const small = candidate("small", 5, 1);
    const large = candidate("large", 12, 2);
    expect(selectHostForShell([small], 10_500, { memoryBytes: 2 * GiB })).toBe("small");
    expect(selectHostForShell([small, large], 10_500, { memoryBytes: 4 * GiB })).toBe("large");
    expect(selectHostForShell([small], 10_500, { memoryBytes: 4 * GiB })).toBeNull();
    for (const memoryBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "4"]) {
      expect(selectHostForShell([large], 10_500, { memoryBytes } as never)).toBeNull();
    }
  });

  it("uses the daemon-reported host reserve and managed budget instead of local defaults", () => {
    const customReserve = candidate("reserve", 4, 1);
    customReserve.reservationPlacement = {
      reservation_bytes: "0", cpu_slots: 0,
      host_reserve_bytes: String(GiB), managed_budget_bytes: String(8 * GiB),
    };
    expect(selectHostForShell([customReserve], 10_500, { memoryBytes: 2 * GiB })).toBe("reserve");
    expect(selectHostForShell([{ ...customReserve, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0 } }], 10_500, { memoryBytes: 2 * GiB })).toBeNull();

    const customBudget = candidate("budget", 12, 1);
    customBudget.reservationPlacement = {
      reservation_bytes: "0", cpu_slots: 0,
      host_reserve_bytes: String(GiB), managed_budget_bytes: String(4 * GiB),
    };
    expect(selectHostForShell([customBudget], 10_500, { memoryBytes: 4 * GiB })).toBe("budget");
    expect(assessHostsForShell([customBudget], 10_500, { memoryBytes: 5 * GiB })).toEqual({ hostId: null, reasons: ["memoryFull"] });
    expect(selectHostForShell([{ ...customBudget, reservationPlacement: { reservation_bytes: "0", cpu_slots: 0 } }], 10_500, { memoryBytes: 5 * GiB })).toBe("budget");
  });

  it("skips inconsistent memory limits without excluding healthy or legacy hosts", () => {
    const legacy = candidate("legacy", 12, 2);
    const healthy = candidate("healthy", 12, 1);
    const limits = { host_reserve_bytes: String(GiB), managed_budget_bytes: String(16 * GiB) };
    healthy.reservationPlacement = { reservation_bytes: "0", cpu_slots: 0, ...limits };
    for (const partial of [
      { host_reserve_bytes: limits.host_reserve_bytes },
      { managed_budget_bytes: limits.managed_budget_bytes },
      { ...limits, host_reserve_bytes: 0 },
      { ...limits, managed_budget_bytes: 8 * GiB },
      { ...limits, host_reserve_bytes: ["0"] },
      { ...limits, managed_budget_bytes: String(16 * GiB + 1) },
    ]) {
      const invalid = candidate("invalid", 12, 0);
      invalid.reservationPlacement = { reservation_bytes: "0", cpu_slots: 0, ...partial } as never;
      expect(assessHostsForShell([invalid], 10_500)).toEqual({ hostId: null, reasons: ["unavailable"] });
      expect(selectHostForShell([invalid, healthy, legacy], 10_500)).toBe("healthy");
      expect(selectHostForShell([invalid, legacy], 10_500)).toBe("legacy");
    }
  });

  it("rejects malformed daemon-reported admission limits", () => {
    for (const [field, values] of [
      ["host_reserve_bytes", ["-1", "1.5", "unknown", String(Number.MAX_SAFE_INTEGER + 1)]],
      ["managed_budget_bytes", ["0", "-1", "1.5", "unknown", String(Number.MAX_SAFE_INTEGER + 1)]],
    ] as const) {
      for (const value of values) {
        const host = candidate("invalid", 12, 1);
        host.reservationPlacement = {
          reservation_bytes: "0", cpu_slots: 0,
          host_reserve_bytes: String(GiB), managed_budget_bytes: String(8 * GiB), [field]: value,
        };
        expect(assessHostsForShell([host], 10_500)).toEqual({ hostId: null, reasons: ["unavailable"] });
      }
    }
  });

  it("skips impossible journal reservations above volume capacity minus the daemon floor", () => {
    const preferred = candidate("preferred", 12, 0);
    const fallback = candidate("fallback", 12, 2);
    const requirements = { cpuSlots: 2, memoryBytes: 4 * GiB, requireGpu: true, diskBytes: GiB };
    for (const host of [preferred, fallback]) {
      host.gpuPlacement = { total: 1, available: 1 };
      host.journalDiskPlacement = { mount: "/", available_bytes: String(GiB) };
    }
    preferred.sample.disks[0].free_bytes = metric(String(100 * GiB));
    preferred.journalDiskPlacement = { mount: "/", available_bytes: String(98 * GiB + 1) };
    expect.soft(assessHostsForShell([preferred], 10_500, requirements).reasons).toEqual(["diskUnknown"]);
    expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("fallback");
    preferred.journalDiskPlacement.available_bytes = String(98 * GiB);
    expect(selectHostForShell([preferred, fallback], 10_500, requirements)).toBe("preferred");
  });

  it("selects only a host with sufficient reserved journal-volume capacity", () => {
    const full = { ...candidate("full", 12, 1), journalDiskPlacement: { mount: "/", available_bytes: String(GiB - 1) } };
    const free = { ...candidate("free", 12, 2), journalDiskPlacement: { mount: "/", available_bytes: String(GiB) } };
    expect(selectHostForShell([full, free], 10_500, { diskBytes: GiB })).toBe("free");
    expect(selectHostForShell([full], 10_500, { diskBytes: GiB })).toBeNull();
    // Matching IPC fields alone cannot identify a journal volume.
    for (const invalid of [true, 1, "   ", "/data\0other"]) {
      const preferred = candidate("preferred", 12, 0);
      const mount = invalid as unknown as string;
      preferred.journalMount = mount;
      preferred.sample.disks[0].mount = mount;
      preferred.journalDiskPlacement = { mount, available_bytes: String(GiB) };
      expect.soft(assessHostsForShell([preferred], 10_500).reasons).toEqual(["diskUnknown"]);
      expect.soft(selectHostForShell([preferred, free], 10_500, { diskBytes: GiB })).toBe("free");
    }
    for (const journalDiskPlacement of [null, { mount: "/other", available_bytes: String(GiB) }, { mount: "/", available_bytes: "unknown" }]) {
      expect(selectHostForShell([{ ...free, journalDiskPlacement }], 10_500, { diskBytes: GiB })).toBeNull();
    }
    for (const diskBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      expect(selectHostForShell([free], 10_500, { diskBytes } as never)).toBeNull();
    }
  });
});
