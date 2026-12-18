import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expectDecisionAnswered, prepare, seedAndOpen } from "./helpers";

for (const layout of ["700", "zoom200"] as const) {
  test(`충돌한 변경 제외 후 필수 재계획을 ${layout} 화면에서 확인한다`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: layout === "700" ? 700 : 1440, height: 900 });
    await prepare(page);
    const id = await seedAndOpen(page, { agents: 1 });
    const prior = await seedConflict(page, id);
    if (layout === "zoom200") await page.evaluate(() => { document.body.style.zoom = "2"; });
    await page.getByTestId("decision-banner-open").click();
    const panel = page.getByTestId("decision-panel");
    await expect(panel.getByTestId("integration-exclusion-note")).toContainText("기존 기록과 파일은 보존");
    const exclude = panel.getByRole("button", { name: "충돌한 변경 제외 후 Lead 재계획", exact: true });
    await exclude.scrollIntoViewIfNeeded();
    await expect(exclude).toBeInViewport({ ratio: 0.99 });
    const width = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(width.scroll).toBeLessThanOrEqual(width.width + 1);
    await page.screenshot({ path: testInfo.outputPath(`candidate-exclusion-${layout}.png`) });
    await exclude.click();
    await expectDecisionAnswered(page, id, "exclude_candidate");
    const after = await page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      return (await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null })).entities;
    }, id);
    expect(after.flatMap(e => e.kind === "run" ? [e.value] : [])).toEqual([prior.run]);
    const tasks = after.flatMap(e => e.kind === "task" ? [e.value] : []);
    expect(tasks.find(t => t.id === prior.taskId)?.state).toBe("superseded");
    expect(tasks.find(t => t.kind === "plan")).toMatchObject({ required: true, state: "planned", role: "lead", binding_id: prior.bindingId });
    expect(after.flatMap(e => e.kind === "mission" ? [e.value] : [])[0]).toMatchObject({ phase: "planning", candidate_id: null, requirements: prior.requirements });
  });
}

function seedConflict(page: Page, id: string) {
  return page.evaluate(async missionId => {
    const api = window.__mockDaemon!;
    const client = api.client as MockDaemonClient;
    const snapshot = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const mission = snapshot.entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const task = snapshot.entities.flatMap(e => e.kind === "task" ? [e.value] : [])[0];
    const run = snapshot.entities.flatMap(e => e.kind === "run" ? [e.value] : [])[0];
    const decisionId = await api.openDecision(missionId, { question: JSON.stringify({ phase: "integration_conflict", conflict: { paths: ["src/shared.ts"] } }), blocking: true, options: [
      { id: "resolve_and_reintegrate", label: "Host resolution" }, { id: "exclude_candidate", label: "Host exclusion" }, { id: "stop_mission", label: "Host stop" },
    ] });
    const next = await client.missionSnapshot({ mission_id: missionId, snapshot_id: null, cursor: null });
    const decision = next.entities.flatMap(e => e.kind === "decision" && e.value.id === decisionId ? [e.value] : [])[0];
    const failed = { ...run, state: "failed" as const, binding_snapshot: null, requested_model: null,
      observed_model: null, ended_at: "2026-09-16T00:00:00Z" };
    const bindingId = crypto.randomUUID();
    client.seedMissionEntities(missionId, [
      { kind: "mission", value: { ...mission, phase: "integrating", open_decision_count: 1,
        policy: { ...mission.policy, allowed_binding_ids: [bindingId] },
        role_bindings: [{ role: "lead", primary_binding_id: bindingId, fallback_binding_ids: [] }] } },
      { kind: "task", value: { ...task, title: "작업 결과 통합", kind: "integrate", role: "integrator", binding_id: bindingId,
        state: "failed", active_run_id: null, integration: { plan_ref: task.contract.objective_ref, step: "automatic" } } },
      { kind: "run", value: failed },
      { kind: "decision", value: { ...decision, kind: "conflict", requesting_run_id: run.id, affected_task_ids: [task.id] } },
    ]);
    return { taskId: task.id, run: failed, requirements: mission.requirements, bindingId };
  }, id);
}

test("충돌 제외 요청과 재시도 중 진행 안내에 초점을 유지하고 재계획을 한 번만 만든다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  const prior = await seedConflict(page, id);
  const probe = await page.evaluateHandle(async id => {
    const client = window.__mockDaemon!.client;
    const send = client.missionDecisionAnswer.bind(client);
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const calls: (string | null)[] = [];
    let release!: () => void;
    client.missionDecisionAnswer = async request => {
      calls.push(request.option_id);
      await new Promise<void>(resolve => { release = resolve; });
      if (calls.length === 1) throw new RpcClientError("INTERNAL", "mock failure");
      return send(request);
    };
    return {
      calls, release: () => release(),
      tasks: async () => (await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null }))
        .entities.flatMap(entity => entity.kind === "task" ? [entity.value] : []),
    };
  }, id);
  await page.getByTestId("decision-banner-open").press("Enter");
  const panel = page.getByTestId("decision-panel");
  const exclude = panel.getByRole("button", { name: "충돌한 변경 제외 후 Lead 재계획", exact: true });
  const pending = panel.getByRole("status").filter({ hasText: "보내는 중" });
  await exclude.press("Enter");
  await expect(pending).toBeFocused({ timeout: 1500 });
  await probe.evaluate(p => p.release());
  await expect(panel.getByRole("alert")).toContainText("다시 시도");
  await expect(exclude).toBeFocused();
  expect(await probe.evaluate(p => p.tasks())).toMatchObject([{ id: prior.taskId, state: "failed" }]);
  await panel.getByRole("button", { name: "다시 시도" }).press("Enter");
  await expect(pending).toBeFocused();
  await page.keyboard.press("Enter");
  await probe.evaluate(p => p.release());
  await expectDecisionAnswered(page, id, "exclude_candidate");
  expect(await probe.evaluate(p => p.calls)).toEqual(["exclude_candidate", "exclude_candidate"]);
  const tasks = await probe.evaluate(p => p.tasks());
  expect(tasks.filter(task => task.kind === "plan")).toMatchObject([{ required: true, role: "lead" }]);
});
