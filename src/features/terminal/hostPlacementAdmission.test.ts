/**
 * Host placement falls back to its own copy of the daemon's admission rules
 * when host.info omits the reported host reserve and managed budget. Replaying
 * the daemon's normative admission fixtures (term-core's admission_fixtures.rs
 * holds the daemon to them) keeps that fallback from drifting: changing
 * defaults.json or the formula changes the fixtures, and this test fails until
 * the app follows. hostPlacement.test.ts covers reported limits directly.
 */
import { describe, expect, it } from "vitest";
import admission from "../../../docs/implementation/admission-cases.json";
import defaults from "../../../docs/implementation/defaults.json";
import type { HostSample } from "../../generated/HostSample";
import { HOST_RESERVE_MIN_BYTES, HOST_RESERVE_PERCENT } from "../monitor/headroom";
import { assessHostsForShell, type PlacementCandidate } from "./hostPlacement";

interface Host {
  total_bytes: number;
  available_bytes: number;
  logical_cpus: number;
  reconciliation_required: boolean;
  pressure: HostSample["pressure"];
  running: { reservation_bytes: number; cpu_slots: number }[];
  new: { reservation_bytes: number; cpu_slots: number };
}
const fixtures = admission as unknown as { base: Host; cases: { id: string; set: Partial<Host>; expected: string }[] };

/** Fixtures the app decides differently, and why. */
const DIFFERS: Record<string, string> = {
  "stale-host": "the daemon judges its own sample's age when the launch arrives; the app only knows when host.info arrived",
  "warning-enough-room": "the app avoids a host under any memory pressure",
  "resident-over-reservation": "the app counts whole reservations, never only their unused part",
};

const GiB = 1024 ** 3;
const NOW = 10_500;
const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "fixture", reason: null });

function candidate(host: Host): PlacementCandidate {
  const sum = (key: "reservation_bytes" | "cpu_slots") => host.running.reduce((total, workload) => total + workload[key], 0);
  return {
    hostId: "host", receivedAt: NOW - 500, controlAlive: true, dataAlive: true, daemonOutdated: false,
    architecture: "aarch64", journalMount: "/",
    // No cpu_slot_capacity, so the app applies its own copy of the daemon's CPU slot rule.
    reservationPlacement: {
      reservation_bytes: String(sum("reservation_bytes")), cpu_slots: sum("cpu_slots"),
      active: host.running.length, concurrency: defaults.limits.managed_concurrency,
    },
    snapshot: {
      workloads: host.running.map((workload, n) => ({ workload_id: `w${n}`, mode: "managed", state: "RUNNING", reservation_bytes: String(workload.reservation_bytes), cpu_slots: workload.cpu_slots }) as never),
      queue: [], reconciliation_required: host.reconciliation_required,
    },
    sample: {
      disk_sample_age_ms: 0,
      physical_total_bytes: metric(String(host.total_bytes)),
      physical_available_bytes: metric(String(host.available_bytes)),
      cpu_cores_used: metric(0), logical_cpu_count: host.logical_cpus, pressure: host.pressure, cpu_pressure: "NORMAL",
      disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }],
    } as HostSample,
  };
}

describe("host placement follows the daemon's admission fixtures", () => {
  it("shows safe memory with the daemon's host reserve", () => {
    expect(HOST_RESERVE_MIN_BYTES).toBe(defaults.admission.host_reserve_min_bytes);
    expect(HOST_RESERVE_PERCENT).toBe(defaults.admission.host_reserve_percent / 100);
  });

  it("lists only differences that are still fixtures", () => {
    expect(Object.keys(DIFFERS).filter((id) => !fixtures.cases.some((c) => c.id === id))).toEqual([]);
  });

  for (const c of fixtures.cases) {
    it(c.id, () => {
      const host = { ...fixtures.base, ...c.set };
      const { hostId, reasons } = assessHostsForShell([candidate(host)], NOW, { memoryBytes: host.new.reservation_bytes, cpuSlots: host.new.cpu_slots });
      const daemonAdmits = c.expected === "ADMIT";
      const why = `daemon ${c.expected}, app ${reasons.join(",") || "admits"}${DIFFERS[c.id] ? ` (${DIFFERS[c.id]})` : ""}`;
      expect(hostId !== null, why).toBe(DIFFERS[c.id] ? !daemonAdmits : daemonAdmits);
    });
  }

  it("stops at the daemon's managed budget even with every byte available", () => {
    const { base, cases } = fixtures;
    // "oversized" asks for one byte more than the whole budget.
    const budget = cases.find((c) => c.id === "oversized")!.set.new!.reservation_bytes - 1;
    expect(budget).toBe(Math.floor((base.total_bytes * defaults.admission.managed_budget_percent) / 100));
    // The budget ignores free memory: with all of it available, the budget alone decides.
    const holding = (bytes: number) => candidate({ ...base, available_bytes: base.total_bytes, running: [{ reservation_bytes: bytes, cpu_slots: 1 }] });
    const request = { memoryBytes: base.new.reservation_bytes, cpuSlots: base.new.cpu_slots };
    expect(assessHostsForShell([holding(budget - request.memoryBytes)], NOW, request).hostId).toBe("host");
    expect(assessHostsForShell([holding(budget - request.memoryBytes + 1)], NOW, request)).toEqual({ hostId: null, reasons: ["memoryFull"] });
  });
});
