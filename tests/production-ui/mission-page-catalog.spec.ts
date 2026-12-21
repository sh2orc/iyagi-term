import { expect, test, type Page } from "@playwright/test";
import type { Binding } from "../../src/generated/Binding";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { missionsSection } from "../../src/i18n/sections/missions";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

// 이 여섯 문구는 프로덕션에서 미션 작업 화면 청크가 등록하는 사전에만 있다(src/i18n/catalog.ts).
// 기대 문장은 원문에서 만든다. 화면의 사전이 빠지면 번역 함수도 원시 키를 돌려주기 때문이다.
const ko = (key: string, params: Record<string, string> = {}) =>
  missionsSection.ko[key].replace(/\{(\w+)\}/g, (_, name: string) => params[name]);
const RAW_KEY = /missions\.\w/;

/** 개발 서버의 /src 모듈이 아니라 빌드된 /assets 청크를 열었는지 확인한다. */
async function openBuiltApp(page: Page) {
  const scripts: string[] = [];
  page.on("request", request => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  await prepare(page);
  expect(scripts.length).toBeGreaterThan(0);
  expect(scripts.filter(path => !path.startsWith("/assets/"))).toEqual([]);
}

test("일시정지된 미션의 할 일 목록은 실행 대기 사유를 번역해 보인다", async ({ page }) => {
  await openBuiltApp(page);
  await page.evaluate(async () => {
    const api = window.__mockDaemon!;
    api.reset();
    const id = await api.seedMission({ agents: 1 });
    await api.addAgents(id, 1, "ready");
    const client = api.client as MockDaemonClient;
    const mission = client.missions.find(m => m.id === id)!;
    client.seedMissionEntities(id, [{ kind: "mission", value: { ...mission, state: "paused" } }]);
    api.openMissionTab(id);
  });
  await expect(page.getByTestId("mission-page")).toBeVisible();
  const reason = page.getByTestId("ready-reason");
  await expect(reason).toHaveText(ko("missions.team.pausedReady"));
  await expect(reason).not.toContainText(RAW_KEY);
});

test("작업 보드는 두 가지 계획 준비 실패를 번역해 보인다", async ({ page }) => {
  await openBuiltApp(page);
  const id = await seedAndOpen(page, { agents: 2 });
  const seeded = await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []);
    const runs = entities.flatMap(e => e.kind === "run" ? [e.value] : []);
    // selectors.ts planningSetupFailureKey: 보내기 전에 실패한 계획 실행.
    const failed = (index: number, baseMissing: boolean) => {
      const task = { ...tasks[index], kind: "plan" as const, role: "lead" as const, state: "failed" as const,
        active_run_id: null, blocked_code: baseMissing ? "planning_base_unavailable" : null };
      const run = { ...runs.find(r => r.task_id === task.id)!, state: "failed" as const, attempt: task.attempt_count,
        failure_code: baseMissing ? "INVALID_STATE" : "INTERNAL", dispatch_state: "unsent" as const,
        workspace_id: baseMissing ? null : "workspace", started_at: null };
      return [{ kind: "task" as const, value: task }, { kind: "run" as const, value: run }];
    };
    client.seedMissionEntities(missionId, [
      // 미리보기 미션의 기준 커밋은 비어 있어 {commit} 치환까지 보이도록 정한다.
      { kind: "mission", value: { ...mission, phase: "planning", repository_path: "/missing", base_oid: "c".repeat(40) } },
      ...failed(0, false), ...failed(1, true),
    ]);
    return { setup: tasks[0].id, base: tasks[1].id, commit: "c".repeat(12) };
  }, id);
  await page.getByTestId("toggle-board").press("Enter");
  const params = { path: "/missing", commit: seeded.commit };
  for (const [taskId, key] of [
    [seeded.setup, "missions.detail.planSetupFailed"], [seeded.base, "missions.detail.planBaseUnavailable"],
  ] as const) {
    const card = page.locator(`[data-board-task="${taskId}"]`);
    await expect(card).toContainText(ko(key, params));
    await expect(card).not.toContainText(RAW_KEY);
  }
});

test("팀 편집은 대기 사유와 옛 데몬의 할 일 이동 거부를 번역해 보인다", async ({ page }) => {
  await openBuiltApp(page);
  const id = await seedAndOpen(page, { agents: 2 });
  await page.evaluate(async missionId => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const capabilities = Object.fromEntries(["structured_result", "events", "cancel", "resume", "steer", "approval_reply",
      "read_only", "scoped_write", "model_listing", "usage", "native_terminal_attach"]
      .map(key => [key, { supported: true, reason_code: null }])) as Binding["capabilities"];
    const lead: Binding = { id: crypto.randomUUID(), revision: "0", label: "Lead model", runtime: "codex", program: "/fixture/codex",
      runtime_version: "fixture-v1", provider_id: "openai", model_id: "fixture", effort: null, auth_route: "subscription",
      credential_ref: null, endpoint_ref: null, capabilities, checked_at: "2026-09-16T00:00:00Z", enabled: true,
      estimated_run_cost_usd_micros: null, experimental_version: null, local_evidence: null,
      resource_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null } };
    const other: Binding = { ...lead, id: crypto.randomUUID(), label: "Other model" };
    for (const binding of [lead, other]) await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0", binding });
    const { entities } = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const tasks = entities.flatMap(e => e.kind === "task" ? [e.value] : []);
    // 실행 기록이 있는 할 일은 팀 변경으로 옮기지 않으므로(MissionTeamEditor.tsx) 새 할 일로 심는다.
    const held = (index: number, binding: Binding, code: string) => ({ kind: "task" as const, value: {
      ...tasks[index], id: crypto.randomUUID(), ordinal: 900 + index, role: "builder" as const, state: "blocked" as const,
      active_run_id: null, attempt_count: 0, binding_id: binding.id, blocked_code: code } });
    client.seedMissionEntities(missionId, [
      { kind: "mission", value: { ...mission,
        policy: { ...mission.policy, allowed_roles: ["lead", "builder", "reviewer", "integrator"], allowed_binding_ids: [lead.id],
          require_independent_review: false },
        role_bindings: (["lead", "builder"] as const).map(role => ({ role, primary_binding_id: lead.id, fallback_binding_ids: [] })) } },
      held(0, lead, "binding_changed"), held(1, other, "binding_unavailable"),
    ]);
    // 할 일 이동 필드를 모르는 옛 데몬의 거부(errors.ts).
    client.missionPolicyUpdate = async () => {
      throw Object.assign(new Error("params mismatch: unknown field `unstarted_assignments`"), { code: "INVALID_ARGUMENT" });
    };
  }, id);
  const control = page.getByTestId("mission-control");
  await control.press("ArrowUp");
  await expect(page.getByTestId("mission-team")).toBeFocused();
  await page.keyboard.press("Enter");
  const editor = page.getByTestId("mission-team-editor");
  await expect(editor).toContainText(ko("missions.team.changed"));
  await expect(editor).toContainText(ko("missions.team.unavailable"));
  await page.getByTestId("team-include-waiting").check();
  await page.getByTestId("team-save").click();
  await expect(editor).toContainText(ko("missions.team.legacyMoves"));
  await expect(editor).not.toContainText(RAW_KEY);
});
