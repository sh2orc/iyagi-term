import { expect, it } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Run } from "../../generated/Run";
import { selectFirstRunAwaitingExit } from "./runReconciliation";

const run = (id: string, execId: string | null, started: string): Run => ({
  id, mission_id: "mission", state: "unknown", reconciliation_ref: null,
  exec_id: execId, started_at: started,
} as Run);
const supervised = { id: "exec", run_id: "supervised", mission_id: "mission",
  identity: { pid: 1 }, started_at: "2026-01-01", group_reference: "group", group_kind: "cgroup",
  group_identity: { kind: "cgroup_v2", boot_id: "boot", kernel_id: "group" },
} as unknown as ExecRecord;

it("opens an actionable uncertain run before an older supervised one", () => {
  const runs = { supervised: run("supervised", "exec", "2026-01-01"), actionable: run("actionable", null, "2026-01-02") };
  expect(selectFirstRunAwaitingExit({ runs, execs: { exec: supervised } }, "mission")).toBe("actionable");
  expect(selectFirstRunAwaitingExit({ runs: { supervised: runs.supervised }, execs: { exec: supervised } }, "mission")).toBe("supervised");
});

it("opens a run awaiting user confirmation before one whose exit was already observed", () => {
  const observed = run("observed", "exec", "2026-01-01");
  const actionable = run("actionable", null, "2026-01-02");
  const exec: ExecRecord = {
    ...supervised, run_id: observed.id, state: "exited", ended_at: "2026-01-01T01:00:00.000Z", group_identity: null,
  };
  const execs = { exec };
  expect(selectFirstRunAwaitingExit({ runs: { observed, actionable }, execs }, "mission")).toBe(actionable.id);
  expect(selectFirstRunAwaitingExit({ runs: { observed }, execs }, "mission")).toBe(observed.id);
});

it("does not treat another mission's exec as supervision of this run", () => {
  const runs = { supervised: run("supervised", "exec", "2026-01-01"), actionable: run("actionable", null, "2026-01-02") };
  expect(selectFirstRunAwaitingExit({ runs, execs: { exec: { ...supervised, mission_id: "other" } } }, "mission")).toBe("supervised");
});
