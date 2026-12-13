import { expect, test } from "@playwright/test";
import type { Binding } from "../../src/generated/Binding";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

for (const layout of ["700", "zoom200"] as const) {
  test(`호환성 대기에서 ${layout} 화면의 목록 조회를 재시도하고 키보드로 검증된 모델을 고른다`, async ({page, browserName}, testInfo) => {
    await page.setViewportSize({width:layout === "700" ? 700 : 1440, height:1000});
    await prepare(page);
    const id = await seedAndOpen(page, {agents:1});
    const prior = await page.evaluate(async missionId => {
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
    const retry = picker.getByRole("alert").getByRole("button", { name: "다시 시도" });
    await expect(retry).toBeVisible();
    await reconnect.evaluate(restore => restore());
    await retry.press("Enter");
    await expect(picker.getByRole("button",{name:/미검증 모델/})).toBeDisabled();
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
