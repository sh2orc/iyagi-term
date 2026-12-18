import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "./helpers";

test("활성 시간 값과 단위를 구분하고 빈 값 저장 시 오류가 연결된 입력으로 돌아간다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("mission-control").press("Enter");
  await page.getByTestId("mission-limits").press("Enter");
  const editor = page.getByTestId("policy-limits-editor");
  const active = editor.getByTestId("limits-active");
  const unit = editor.getByTestId("limits-active-unit");
  await active.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Tab");
  await expect(unit).toBeFocused();
  const save = editor.getByTestId("limits-save");
  for (let i = 0; i < 10 && !await save.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(active).toBeFocused();
  await expect(active).toHaveAttribute("aria-invalid", "true");
  await expect(active).toHaveAccessibleDescription("선택한 단위로 시간을 입력하세요. 소수도 사용할 수 있습니다.");
  await expect(active).toHaveAccessibleName("활성 시간 한도");
  await expect(unit).toHaveAccessibleName("활성 시간 한도 단위");
  await page.keyboard.type("2");
  await expect(active).not.toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("Tab");
  await expect(unit).toBeFocused();
  await unit.selectOption("minutes");
  await expect(unit).toHaveValue("minutes");
  await expect(active).toHaveValue("120");
  await expect(active).toHaveAccessibleName("활성 시간 한도");
});

test("한도 편집에서 첫 오류부터 수정하고 형식이 여전히 틀리면 오류 설명을 유지한다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("mission-control").press("Enter");
  await page.getByTestId("mission-limits").press("Enter");
  const field = (name: string) => page.getByTestId("limits-" + name);
  await field("active").clear();
  await field("starts").fill("1.25");
  await field("cost").fill("1.12345678");
  for (const [name, message, value] of [
    ["active", /선택한 단위로 시간을 입력하세요/, "2"],
    ["starts", /한도는 정수로 입력하세요/, "3"],
    ["cost", /소수점 이하 6자리/, "2.75"],
  ] as const) {
    await field("save").press("Enter");
    const input = field(name);
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(message);
    if (name !== "active") {
      await page.keyboard.press("End");
      await page.keyboard.press("Backspace");
      await expect(input).toHaveValue(name === "starts" ? "1.2" : "1.1234567");
      await expect(input).toHaveAttribute("aria-invalid", "true", { timeout: 1000 });
      await expect(input).toHaveAccessibleDescription(message);
    }
    await input.fill(value);
    await expect(input).not.toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription("");
  }
  await field("save").press("Enter");
  await expect(field("saved")).toBeVisible();
});

test("한도 편집기에서 키보드로 비용을 저장하면 닫기 버튼에서 계속 조작할 수 있다", async ({ page }) => {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.getByTestId("mission-control").click();
  await page.getByTestId("mission-limits").click();
  const editor = page.getByTestId("policy-limits-editor");
  const cost = editor.getByTestId("limits-cost");
  await cost.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("3.25");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(editor.getByTestId("limits-save")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor.getByTestId("limits-saved")).toBeVisible();
  await expect(editor.getByTestId("limits-close")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor).toBeHidden();
  const saved = await page.evaluate(async id => {
    const snapshot = await window.__mockDaemon!.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    return snapshot.entities.find(entity => entity.kind === "mission")?.value.policy.max_cost_usd_micros;
  }, missionId);
  expect(saved).toBe("3250000");
});

async function openCostDecision(page: Page) {
  await prepare(page);
  const missionId = await seedAndOpen(page, { agents: 1 });
  await page.evaluate(async id=>{
    const api=window.__mockDaemon!,client=api.client as MockDaemonClient;
    const snapshot=await client.missionSnapshot({mission_id:id,snapshot_id:null,cursor:null});
    const task=snapshot.entities.flatMap(e=>e.kind === "task"?[e.value]:[])[0];
    const run=snapshot.entities.flatMap(e=>e.kind === "run"?[e.value]:[])[0];
    const decisionId=await api.openDecision(id,{question:"Cost admission fixture",options:[{id:"stop_cost_mission",label:"Stop mission"}]});
    const next=await client.missionSnapshot({mission_id:id,snapshot_id:null,cursor:null});
    const decision=next.entities.flatMap(e=>e.kind === "decision"&&e.value.id===decisionId?[e.value]:[])[0];
    client.seedMissionEntities(id,[
      {kind: "task", value:{...task,state:"blocked",active_run_id:null,blocked_code:"cost_limit"}},
      {kind: "run", value:{...run,state:"succeeded",ended_at:new Date().toISOString()}},
      {kind: "decision", value:{...decision,kind:"budget",blocking:false,affected_task_ids:[task.id],requesting_run_id:null}},
    ]);
  },missionId);
  return missionId;
}

test("320px 비용 대기 결정에서 키보드로 한도를 다시 저장하고 조정 버튼으로 복귀한다", async ({ page }) => {
  const missionId = await openCostDecision(page);
  await page.setViewportSize({ width: 320, height: 667 });
  const attempts = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const update = client.missionPolicyUpdate.bind(client);
    const costs: (string | null)[] = [];
    client.missionPolicyUpdate = async request => {
      costs.push(request.policy.max_cost_usd_micros);
      if (costs.length === 1) throw new Error("gateway");
      return update(request);
    };
    return costs;
  });
  await page.getByTestId("decision-banner-open").press("Enter");
  const trigger = page.getByTestId("decision-adjust-limits");
  await trigger.press("Enter");
  const editor = page.getByTestId("policy-limits-editor");
  await expect(editor.getByTestId("limits-active")).toBeFocused();
  const cost = editor.getByTestId("limits-cost");
  for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
  await expect(cost).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("4.000001");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  const save = editor.getByTestId("limits-save");
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor.getByRole("alert")).toBeVisible();
  await expect(cost).toHaveValue("4.000001");
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor.getByTestId("limits-saved")).toBeVisible();
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await expect(editor.getByTestId("limits-close")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  expect(await attempts.jsonValue()).toEqual(["4000001", "4000001"]);
  const saved = await page.evaluate(async id => {
    const snapshot = await window.__mockDaemon!.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    return snapshot.entities.find(entity => entity.kind === "mission")?.value.policy.max_cost_usd_micros;
  }, missionId);
  expect(saved).toBe("4000001");
});

for (const layout of ["700", "zoom200"] as const) {
  test(`비용 대기 정책을 ${layout} 화면에서 변경한다`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: layout === "700" ? 700 : 1440, height: 900 });
    const missionId = await openCostDecision(page);
    if(layout==="zoom200")await page.evaluate(()=>{document.body.style.zoom="2";});
    await expect(page.getByTestId("decision-banner-text")).toContainText("비용 정책");
    await page.getByTestId("decision-banner-open").click();
    const panel=page.getByTestId("decision-panel");
    await expect(panel).toContainText("관련 없는 할 일은 계속 진행");
    // 비용 결정은 "AI 작업 한도 조정"으로 한도 편집기를 연다.
    await panel.getByTestId("decision-adjust-limits").click();
    const editor=page.getByTestId("policy-limits-editor");
    const cost = editor.getByTestId("limits-cost");
    const save=editor.getByRole("button",{name:"한도 저장",exact:true});
    await cost.fill("4.0000001");
    await save.click();
    await expect(cost).toBeFocused();
    await expect(cost).toHaveAccessibleDescription(/소수점 이하 6자리/);
    await expect(cost).toBeInViewport();
    await cost.fill("4.000001");
    await editor.getByTestId("limits-unknown-cost").selectOption("allow_with_notice");
    await expect(save).toBeVisible();
    await save.click();
    const status = editor.getByRole("status");
    await expect(status).toContainText("저장했습니다");
    await status.scrollIntoViewIfNeeded();
    // Allow subpixel scroll rounding at 200% zoom while requiring the whole line.
    await expect(status).toBeInViewport({ ratio: 0.99 });
    await page.getByTestId("toggle-lead").click();
    await expect(page.getByTestId("lead-composer")).toBeInViewport({ ratio: 0.99 });
    const value=await page.evaluate(async id=>{
      const snapshot=await window.__mockDaemon!.client.missionSnapshot({mission_id:id,snapshot_id:null,cursor:null});
      return snapshot.entities.flatMap(e=>e.kind === "mission"?[e.value.policy]:[])[0];
    },missionId);
    expect(value.max_cost_usd_micros).toBe("4000001");
    expect(value.unknown_cost).toBe("allow_with_notice");
    const size=await page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));
    expect(size.scroll).toBeLessThanOrEqual(size.width+1);
    await page.screenshot({path:testInfo.outputPath(`cost-${layout}.png`),fullPage:false});
  });
}

for (const width of [320, 375]) {
  test(`${width}px 한도 편집기에서 비용 입력과 미확인 비용 정책을 가로 스크롤 없이 표시한다`, async ({ page }) => {
    await prepare(page);
    await seedAndOpen(page, { agents: 1 });
    await page.setViewportSize({ width, height: 740 });
    await page.getByTestId("mission-control").click();
    await page.getByTestId("mission-limits").click();
    const editor = page.getByTestId("mission-limits-editor");
    await expect(editor).toBeVisible();
    await expect(editor).toBeInViewport({ ratio: 0.99 });
    const row = editor.getByTestId("limits-row-cost");
    const policy = row.getByTestId("limits-unknown-cost");
    await policy.selectOption("allow_with_notice");
    await expect(policy).toHaveValue("allow_with_notice");
    const bounds = await row.evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.width + 1);
    for (const field of [row.getByTestId("limits-cost"), policy]) {
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeInViewport({ ratio: 0.99 });
    }
  });
}

test("병렬 실행 한도 저장 중 초점을 유지하고 실패 후 같은 값으로 재시도한다", async ({ page }) => {
  await prepare(page);
  const id = await seedAndOpen(page, { agents: 1 });
  const probe = await page.evaluateHandle(async id => {
    const client = window.__mockDaemon!.client;
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const update = client.missionPolicyUpdate.bind(client);
    let calls = 0;
    let release!: () => void;
    client.missionPolicyUpdate = async params => {
      const attempt = ++calls;
      await new Promise<void>(resolve => { release = resolve; });
      if (attempt === 1) throw new RpcClientError("INTERNAL", "mock failure");
      return update(params);
    };
    return {
      release: () => release(),
      limit: async () => {
        const snapshot = await client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
        return snapshot.entities.find(e => e.kind === "mission")?.value.policy.max_parallel_runs;
      },
    };
  }, id);
  const limit = () => probe.evaluate(p => p.limit());
  const initial = await limit();
  const next = initial === 2 ? 1 : 2;
  await page.getByTestId("mission-control").press("Enter");
  await page.getByTestId("mission-limits").press("Enter");
  const editor = page.getByTestId("policy-limits-editor");
  const field = editor.getByTestId("limits-parallel");
  const save = editor.getByTestId("limits-save");
  await field.fill(String(next));
  for (const attempt of [1, 2]) {
    await save.press("Enter");
    await expect(save).toBeDisabled();
    await expect(editor.getByRole("status").filter({ hasText: "저장하는 중" })).toBeFocused({ timeout: 1500 });
    await probe.evaluate(p => p.release());
    if (attempt === 1) {
      await expect(editor.getByRole("alert")).toContainText("다시 시도");
      await expect(field).toHaveValue(String(next));
      await expect(save).toBeFocused();
      expect(await limit()).toBe(initial);
    }
  }
  await expect(editor.getByTestId("limits-saved")).toBeVisible();
  await expect(editor.getByTestId("limits-close")).toBeFocused();
  expect(await limit()).toBe(next);
});

test.describe("기존 미션 편집", () => {
  test.use({ hasTouch: true });
  for (const [width, height] of [[375, 667], [667, 320]]) {
    test(`${width}×${height}에서 긴 제목을 확인하고 터치와 키보드로 한도를 저장한다`, async ({ page }) => {
      await prepare(page);
      await seedAndOpen(page, { agents: 1, title: "ReleaseCandidate".repeat(5) + "-v2" });
      await page.setViewportSize({ width, height });
      const title = page.locator(".mission-header-title h2");
      await title.scrollIntoViewIfNeeded();
      await expect(title).toBeInViewport({ ratio: 1 });
      expect(await title.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      expect.soft(await title.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      await page.getByTestId("mission-control").tap();
      await page.getByTestId("mission-limits").tap();
      const editor = page.getByTestId("mission-limits-editor");
      await expect(editor.getByTestId("limits-active")).toBeFocused();
      expect(await editor.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const cost = editor.getByTestId("limits-cost");
      await cost.tap();
      await expect(cost).toBeInViewport({ ratio: 1 });
      await cost.fill("3.25");
      for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
      const save = editor.getByTestId("limits-save");
      await expect(save).toBeFocused();
      await expect(save).toBeInViewport({ ratio: 1 });
      for (const control of await editor.locator("input, select, button").all()) {
        expect.soft((await control.boundingBox())!.height).toBeGreaterThanOrEqual(24);
      }
      await save.tap();
      await expect(editor.getByTestId("limits-saved")).toBeVisible();
      await expect(editor.getByTestId("limits-close")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(editor).toBeHidden();
    });
  }
});
