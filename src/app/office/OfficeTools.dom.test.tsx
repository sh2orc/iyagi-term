import { OfficeTools } from "./OfficeTools";
import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { click, compatibleBinding, fakeDecision, fakeMission, fakeRef, fakeRun, fakeTask, flushAsync, installMockClient,
  renderUi, resetAllMissionState, seedStore, setValue } from "../../features/missions/testSupport";
import { useMissionStore } from "../../features/missions/store";
import { recommendModel } from "../../features/missions/modelRecommendation";
import { claimTaskControls, modelAssignmentPending } from "../../features/missions/usePendingTaskControl";
import type { ProviderUsage } from "../../features/subscriptions/types";
import { matchesView, teamKey } from "./OfficeViews";
import { batchEligible, OfficeBatch } from "./OfficeBatch";
import { recoveryHint } from "./OfficeHealth";
import { officeRecovery } from "./officeAttention";
import { graphNeighbors } from "./OfficeGraph";
import type { Seat } from "./Desk";

beforeEach(resetAllMissionState);

it("opens exit confirmation before recovery and rejects shared or outdated decisions", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended" });
  const run = fakeRun(mission.id, task, "unknown");
  task.active_run_id = null;
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id,
    affected_task_ids: [task.id], options: [{ id: "stop_reconciled_mission", label: "Stop" }] });
  expect(officeRecovery(mission, task, run, decision)?.kind).toBe("exit");
  run.reconciliation_ref = fakeRef();
  expect(officeRecovery(mission, task, run, decision)?.kind).toBe("review");
  expect(officeRecovery(mission, task, run, { ...decision, affected_task_ids: [task.id, "another"] })).toBeUndefined();
  expect(officeRecovery(mission, task, run, { ...decision, requesting_run_id: "old" })).toBeUndefined();
  expect(officeRecovery(mission, task, { ...run, attempt: 2 }, decision)).toBeUndefined();
  expect(officeRecovery(mission, { ...task, blocked_code: "provider_blocked:context" },
    { ...run, state: "succeeded", reconciliation_ref: null },
    { ...decision, options: [{ id: "retry_with_instruction", label: "Retry" }] })?.kind).toBe("instruction");
});

it("matches team composition across role order, preserving backup priority and group membership", () => {
  const mission = fakeMission({ role_bindings: [
    { role: "lead", primary_binding_id: "a", fallback_binding_ids: ["b", "c"] },
    { role: "builder", primary_binding_id: "b", fallback_binding_ids: [] },
  ] });
  const view = { project: mission.repository_id, team: teamKey(mission), state: "running", group: "assigned" };
  const groups = [{ id: "assigned", name: "Team", members: [mission.id] }];
  mission.role_bindings.reverse();
  expect(matchesView(mission, view, groups)).toBe(true);
  expect(matchesView(mission, view, [])).toBe(false);
  expect(matchesView({ ...mission, state: "paused" }, view, groups)).toBe(false);
  mission.role_bindings[1].fallback_binding_ids.reverse();
  expect(matchesView(mission, view, groups)).toBe(false);
});

it("uses fresh model-specific limits, suppresses exhausted routes and leaves custom accounts unscored", () => {
  const now = Date.now();
  const a = { ...compatibleBinding(), model_id: "alpha" };
  const b = { ...compatibleBinding(), model_id: "beta" };
  const task = fakeTask("mission", "ready");
  const sample: ProviderUsage = {
    provider: "codex", displayName: "Codex", status: "ready", detail: null, plan: null, reasonCode: null,
    observedAt: Math.floor(now / 1000), windows: ["5h", "model-scoped:alpha"].map((id, i) => ({
      id, label: id, remainingPercent: i ? 0 : 80, usedPercent: i ? 100 : 20, resetsAt: now / 1000 + 90,
      used: null, limit: null, windowDurationMinutes: null,
    })),
  };
  expect(recommendModel(task, [a, b], [], [sample], now)).toMatchObject({ binding: b, remaining: 80 });
  expect(recommendModel(task, [b], [], [sample], now + 600_000)).toBeUndefined();
  expect(recommendModel(task, [{ ...b, auth_route: "api_key" }], [], [sample], now)).toBeUndefined();
  const previous = fakeRun("mission", { ...task }, "succeeded", { binding_snapshot: b, ended_at: new Date(now).toISOString() });
  expect(recommendModel(task, [a, b], [previous], [], now)?.binding).toBe(b);
  expect(recommendModel(task, [{ ...b, model_id: "changed" }], [previous], [], now)).toBeUndefined();
});

it("distinguishes quiet output, final save and unknown outcome without starting another run", () => {
  const task = fakeTask("mission", "running");
  const run = fakeRun("mission", task, "running");
  const now = Date.parse(run.last_activity_at!) + 300_000;
  expect(recoveryHint(task, run, NaN, now)).toBe("missions.office.checkQuiet");
  expect(recoveryHint(task, run, now - 10_000, now)).toBeUndefined();
  expect(recoveryHint(task, run, now - 60_000, now)).toBe("missions.office.checkSave");
  expect(recoveryHint({ ...task, state: "blocked" }, { ...run, state: "unknown" }, NaN, now)).toBe("missions.office.checkExit");
  expect(batchEligible(task, "reassign")).toBe(false);
  expect(batchEligible(task, "cancel")).toBe(true);
});

it("shows direct dependencies, pages large branches and selects the highest direct wait count", () => {
  const center: Seat = { id: "hub", title: "Hub", parents: ["first"], tone: "waiting", status: "", subtitle: "" };
  const parent = { ...center, id: "first", parents: [] };
  const tasks = Array.from({ length: 5 }, (_, i) => ({ ...center, id: String(i), parents: [center.id] }));
  const graph = graphNeighbors([parent, center, ...tasks], center, new Map([["first", 1], ["hub", 5]]));
  expect(graph).toMatchObject({ incoming: [parent], outgoing: tasks, pages: 2, hottest: center });
});

it("reserves batch actions together and releases only the owner's tasks", () => {
  const release = claimTaskControls(["a", "b"], "model")!;
  try {
    expect(claimTaskControls(["b", "c"], "cancel")).toBeNull();
    expect(modelAssignmentPending("a")).toBe(true);
    expect(modelAssignmentPending("c")).toBe(false);
  } finally { release(); }
  expect(modelAssignmentPending("a")).toBe(false);
});

it("skips unchanged assignments and stops when the second seat starts during the first request", async () => {
  const mission = fakeMission();
  const tasks = [fakeTask(mission.id, "ready"), fakeTask(mission.id, "planned")];
  const model = { ...compatibleBinding(), runtime: "claude" as const, model_id: "model", provider_id: "anthropic" };
  tasks.push(fakeTask(mission.id, "ready", { binding_id: model.id }));
  mission.policy.allowed_binding_ids = [model.id];
  const client = installMockClient({ resourceIntervalMs: 0 });
  seedStore({ missions: [mission], tasks });
  useMissionStore.setState({ sync: { [mission.id]: { hasSnapshot: true, atSeq: "5", revision: mission.revision,
    loading: false, dirty: false, hintSeq: null, error: null } } });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [model] });
  const send = vi.spyOn(client, "missionTaskControl").mockImplementation(async () => {
    seedStore({ tasks: [{ ...tasks[1], state: "running", active_run_id: "other" }] });
    return { mission_id: mission.id, event_seq: "5", revision: mission.revision, entity_ids: [tasks[0].id] };
  });
  const ui = renderUi(<OfficeTools><OfficeBatch mission={mission} tasks={tasks} pending={new Map()} /></OfficeTools>);
  const button = (label: string) => [...ui.container.querySelectorAll("button")].find(b => b.textContent === label)!;
  try {
    click(button(t("missions.office.batch")));
    await flushAsync();
    click(button(t("missions.office.allEligible", { count: 3 })));
    setValue(ui.container.querySelectorAll("select")[1], model.id);
    click(button(t("missions.office.reviewBatch", { count: 2 })));
    expect(ui.container.textContent).not.toContain(tasks[2].title);
    expect(send).not.toHaveBeenCalled();
    click(button(t("missions.office.confirmAssign", { count: 2 })));
    await flushAsync(8);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ action: "reassign", expected_binding_revision: model.revision,
      task_id: tasks[0].id, binding_id: model.id });
  } finally { ui.unmount(); client.dispose(); }
});
