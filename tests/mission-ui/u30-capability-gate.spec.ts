import { expect, test, type Page } from "@playwright/test";
import type { Binding } from "../../src/generated/Binding";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

test("320px 팀에서 설치 확인 실패 후 키보드로 재시도하고 검색 목록에 복귀한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 2 });
  const fixture = await page.evaluateHandle(async id => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/missions/configuration.ts";
    const { newBinding }: typeof import("../../src/features/missions/configuration") = await import(path);
    const binding = newBinding();
    for (const capability of Object.values(binding.capabilities)) capability.supported = true;
    const snapshot = () => client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const { entities } = await snapshot();
    // 저장되지 않았거나 허용되지 않은 연결은 재시도할 수 없다.
    await client.bindingSave({ request_id: crypto.randomUUID(), expected_revision: "0", binding });
    const mission = entities.flatMap(e => e.kind === "mission" ? [e.value] : [])[0];
    const task = entities.flatMap(e => e.kind === "task" && e.value.title === "작업 1" ? [e.value] : [])[0];
    const run = entities.flatMap(e => e.kind === "run" && e.value.task_id === task.id ? [e.value] : [])[0];
    client.seedMissionEntities(id, [
      { kind: "mission", value: { ...mission, policy: { ...mission.policy, allowed_binding_ids: [binding.id] } } },
      { kind: "task", value: { ...task, state: "failed", active_run_id: null, binding_id: binding.id } },
      { kind: "run", value: { ...run, state: "failed", ended_at: "2026-09-16T00:00:00Z",
        binding_snapshot: binding, failure_code: "CAPABILITY_UNSUPPORTED",
        retry_evidence: { basis: "request_not_submitted", observed_at_unix_ms: "1", retry_after_unix_ms: null } } },
    ]);
    const calls: string[] = [];
    // 저장된 연결은 revision이 오른다. 재시도는 그 연결의 설치와 Codex 로그인을 차례로 확인한다.
    const saved = (await client.bindingList()).bindings.find(item => item.id === binding.id)!;
    client.bindingProbe = async params => {
      calls.push(params.binding_id !== binding.id ? "wrong binding" : params.session_check ? "session" : "probe");
      await new Promise(resolve => setTimeout(resolve, 100));
      return { binding: saved, models: [], installation: calls.length === 1 ? "failed" : "verified" };
    };
    const control = client.missionTaskControl.bind(client);
    client.missionTaskControl = params => {
      calls.push(params.task_id === task.id ? params.action : "wrong task");
      return control(params);
    };
    return { calls, async state() {
      return (await snapshot()).entities.flatMap(e => e.kind === "task" && e.value.id === task.id ? [e.value.state] : [])[0];
    } };
  }, id);
  await page.setViewportSize({ width: 320, height: 667 });
  const search = page.getByTestId("team-search");
  await search.fill("작업 1");
  const row = page.getByTestId("team-row");
  await page.keyboard.press("Tab");
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  const title = page.getByRole("heading", { name: "작업 1", exact: true });
  const retry = page.getByTestId("task-retry");
  await expect(retry).toHaveAccessibleName("설치 확인 후 재시도");
  const retryWithKeyboard = async () => {
    for (let i = 0; i < 16 && !await retry.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press("Tab");
    }
    await expect(retry).toBeFocused();
    await page.keyboard.press("Enter");
  };
  await retryWithKeyboard();
  const alert = page.locator(".mission-task-actions").getByRole("alert");
  await expect(alert).toContainText("실행 파일 검사");
  expect(await fixture.evaluate(f => f.calls)).toEqual(["probe"]);
  expect(await fixture.evaluate(f => f.state())).toBe("failed");
  await expect(title).toBeFocused();
  await retryWithKeyboard();
  await expect(retry).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  expect(await fixture.evaluate(f => f.calls)).toEqual(["probe", "probe", "session", "retry"]);
  expect(await fixture.evaluate(f => f.state())).toBe("ready");
  await expect(title).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("작업 1");
  await expect(row).toBeFocused();
});

for (const layout of ["700", "zoom200"] as const) {
  test(`호환성 대기에서 ${layout} 화면의 목록 조회를 재시도하고 키보드로 검증된 모델을 고른다`, async ({page, browserName}, testInfo) => {
    await page.setViewportSize({width:layout === "700" ? 700 : 1440, height:1000});
    await prepare(page);
    const id = await seedAndOpen(page, {agents:1});
    const prior = await seedBlockedTask(page, id);
    if (layout === "zoom200") await page.evaluate(()=>{document.body.style.zoom="2";});
    await page.getByTestId("toggle-detail").click();
    await page.getByTestId("team-row").first().click();
    await expect(page.getByTestId("capability-notice")).toContainText("시도 횟수와 예산을 쓰지 않습니다");
    const reconnect = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const list = client.bindingList;
      client.bindingList = async () => {
        throw new Error("connection interrupted");
      };
      return () => { client.bindingList = list; };
    });
    await page.getByTestId("task-reassign").click();
    const picker = page.getByTestId("reassign-picker");
    const retry = picker.getByRole("alert").getByRole("button", { name: "모델 목록 새로고침" });
    await expect(retry).toBeVisible();
    await reconnect.evaluate(restore => restore());
    await retry.press("Enter");
    await expect(picker.locator("[data-model-option]").filter({hasText:"미검증 모델"})).toBeDisabled();
    const supported = picker.getByRole("button",{name:/검증된 모델/});
    await expect(supported).toBeEnabled();
    await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
    await expect(supported).toBeFocused();
    await supported.scrollIntoViewIfNeeded();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:testInfo.outputPath(`capability-${layout}.png`)});
    await page.keyboard.press("Enter");
    const after = await page.evaluate(async missionId => (await (window.__mockDaemon!.client as MockDaemonClient).missionSnapshot({mission_id:missionId,snapshot_id:null,cursor:null})).entities,id);
    expect(after.flatMap(e=>e.kind === "task" && e.value.id===prior.taskId ? [e.value] : [])[0].binding_id).toBe(prior.supported);
    expect(after.flatMap(e=>e.kind === "run" ? [e.value] : [])).toEqual([prior.run]);
  });
}

function seedBlockedTask(page: Page, id: string) {
  return page.evaluate(async missionId => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const snapshot = await client.missionSnapshot({mission_id:missionId,snapshot_id:null,cursor:null});
      const mission = snapshot.entities.flatMap(e=>e.kind === "mission" ? [e.value] : [])[0];
      const task = snapshot.entities.flatMap(e=>e.kind === "task" ? [e.value] : [])[0];
      const run = snapshot.entities.flatMap(e=>e.kind === "run" ? [e.value] : [])[0];
      const capabilities = Object.fromEntries(["structured_result","events","cancel","resume","steer","approval_reply","read_only","scoped_write","model_listing","usage","native_terminal_attach"].map(key=>[key,{supported:true,reason_code:null}])) as Binding["capabilities"];
      const supported: Binding = {id:crypto.randomUUID(), revision:"0",label:"검증된 모델",runtime:"codex",program:"/fixture/codex",runtime_version:"fixture-v1",provider_id:"openai",model_id:"fixture",effort:null,auth_route:"subscription",credential_ref:null,endpoint_ref:null,capabilities,checked_at:"2026-09-16T00:00:00Z",enabled:true,estimated_run_cost_usd_micros:null,resource_policy:{reservation_bytes:"1",cpu_slots:1,enforcement:"observe",memory_max_bytes:null,cpu_max_cores:null,pids_max:null},experimental_version:null};
      const unsupported = {...supported,id:crypto.randomUUID(),label:"미검증 모델",capabilities:{...capabilities,scoped_write:{supported:false,reason_code:"unverified"}}};
      for (const binding of [supported,unsupported]) await client.bindingSave({request_id:crypto.randomUUID(),expected_revision:"0",binding});
      const ended = {...run,state:"cancelled" as const,ended_at:"2026-09-16T00:00:00Z"};
      client.seedMissionEntities(missionId,[
        {kind: "mission", value:{...mission,phase:"implementing",policy:{...mission.policy,allowed_binding_ids:[supported.id,unsupported.id]}}},
        {kind: "task", value:{...task,kind:"implement",role:"builder",state:"blocked",active_run_id:null,binding_id:unsupported.id,blocked_code:"capability_scoped_write"}},
        {kind: "run", value:ended},
      ]);
      return {taskId:task.id,run:ended,supported:supported.id};
    },id);
}

test("320×667에서 모델 재배정을 다시 시도하면 지시 초안을 유지하고 작업 제목으로 돌아간다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  const prior = await seedBlockedTask(page, id);
  await page.setViewportSize({ width: 320, height: 667 });
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const control = client.missionTaskControl.bind(client);
    client.missionTaskControl = async () => {
      client.missionTaskControl = control;
      throw new Error("gateway");
    };
  });
  const binding = () => page.evaluate(async ({ id, taskId }) => {
    const snapshot = await window.__mockDaemon!.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    return snapshot.entities.flatMap(e => e.kind === "task" && e.value.id === taskId ? [e.value.binding_id] : [])[0];
  }, { id, taskId: prior.taskId });
  const original = await binding();
  await page.getByTestId("toggle-detail").press("Enter");
  await page.getByTestId("team-row").first().press("Enter");
  await page.getByTestId("instruct-toggle").press("Enter");
  const draft = page.getByTestId("task-composer-input");
  await draft.fill("재배정 후 확인할 내용");
  await page.getByTestId("task-reassign").press("Enter");
  const picker = page.getByTestId("reassign-picker");
  const model = picker.getByRole("button", { name: /검증된 모델/ });
  await model.press("Enter");
  await expect(picker.getByRole("alert")).toBeInViewport();
  await expect(draft).toHaveValue("재배정 후 확인할 내용");
  expect(await binding()).toBe(original);
  await page.keyboard.press("Tab");
  await expect(model).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toBeHidden();
  await expect(page.getByTestId("run-detail").locator(".mission-detail-title")).toBeFocused();
  await expect(draft).toHaveValue("재배정 후 확인할 내용");
  expect(await binding()).toBe(prior.supported);
});
