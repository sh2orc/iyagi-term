import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { prepare } from "../mission-ui/helpers";

test("두 탭에서 같은 AI 규칙을 실행해도 대기 중인 전송을 중복 요청하거나 나중에 재생하지 않는다", async ({ page, context }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const daemon = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    } });
    rule.targets[0].reason_code = "ai-error";
    client.seedAutomationRules([rule]);
    const calls: string[] = [];
    const update = client.automationUpdate.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      calls.push(params.action ?? "edit");
      if (calls.length === 1) await gate;
      return update(params);
    };
    return {
      release,
      list: () => client.automationList(),
      update: (params: AutomationUpdateParams) => client.automationUpdate(params),
      async counts() {
        const { rules } = await client.automationList();
        return { calls, fires: rules[0].targets[0].fires };
      },
    };
  });

  // 두 탭은 별도 웹뷰와 상태 저장소를 쓰고 같은 모의 데몬에 조회·실행을 요청한다.
  const other = await context.newPage();
  await prepare(other);
  await other.exposeFunction("sharedList", () => daemon.evaluate(d => d.list()));
  await other.exposeFunction("sharedUpdate", (params: AutomationUpdateParams) =>
    daemon.evaluate((d, request) => d.update(request), params));
  await other.evaluate(() => {
    const bridge = window as unknown as {
      sharedList: MockDaemonClient["automationList"];
      sharedUpdate: MockDaemonClient["automationUpdate"];
    };
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.automationList = () => bridge.sharedList();
    client.automationUpdate = params => bridge.sharedUpdate(params);
  });
  await page.locator(".automation-button").click();
  await other.locator(".automation-button").click();
  const first = page.getByRole("button", { name: "지금 보내기 · 검토" });
  const second = other.getByRole("button", { name: "지금 보내기 · 검토" });
  const counts = () => daemon.evaluate(d => d.counts());
  await expect(second).toBeEnabled();
  await first.press("Enter");
  await expect.poll(counts).toEqual({ calls: ["fire_now"], fires: 0 });
  await second.press("Enter");
  await expect(other.locator(".toast")).toContainText("다른 탭");
  await other.getByRole("button", { name: /^이 터미널만 다시 시도/ }).press("Enter");
  await expect(second).toBeEnabled();
  expect(await counts()).toEqual({ calls: ["fire_now"], fires: 0 });
  await daemon.evaluate(d => d.release());
  await expect(first).toBeEnabled();
  expect(await counts()).toEqual({ calls: ["fire_now"], fires: 1 });
  await second.press("Enter");
  await expect.poll(counts).toEqual({ calls: ["fire_now", "fire_now"], fires: 2 });
});
