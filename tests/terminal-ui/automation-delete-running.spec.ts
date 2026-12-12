import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("AI 작성 중 삭제가 확인되면 목록 조회가 끊겨도 실행 표시와 조작이 남지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const make = (name: string) => client.automationCreate({ spec: {
      name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    } });
    const running = await make("분석");
    const other = await make("정리");
    Object.assign(running.targets[0], { reason_code: "ai-writing", in_flight: true });
    client.seedAutomationRules([running, other]);
    const list = client.automationList.bind(client);
    const update = client.automationUpdate.bind(client);
    const remove = client.automationDelete.bind(client);
    const actions: string[] = [];
    let offline = false;
    client.automationList = async () => {
      if (offline) throw new Error("list offline");
      return list();
    };
    client.automationUpdate = params => {
      actions.push(params.action ?? "edit");
      return update(params);
    };
    client.automationDelete = async params => {
      offline = true;
      const result = await remove(params);
      actions.push(result.deleted ? "deleted" : "absent");
      return result;
    };
    return {
      restore() { offline = false; },
      async read() {
        const { rules } = await list();
        return { actions, remaining: rules.map(rule => rule.spec.name), fires: rules.map(rule => rule.targets[0].fires) };
      },
    };
  });
  const open = page.locator(".automation-button");
  await open.click();
  const cards = page.locator(".automation-rule");
  const running = cards.filter({ has: page.locator(".automation-rule-title", { hasText: "분석" }) });
  await expect(running).toContainText("AI가 다음 지시를 쓰는 중");
  const error = page.locator(".automation-side > .automation-error");
  await running.getByRole("button", { name: /^삭제/ }).press("Enter");
  await running.getByRole("button", { name: /^한 번 더 누르면 삭제/ }).press("Enter");
  await expect(error).toContainText("list offline");
  await expect(running).toHaveCount(0);
  await expect(cards.locator(".automation-rule-title")).toHaveText(["정리"]);
  await page.locator(".automation-return").click();
  await open.click();
  await expect(running).toHaveCount(0);
  await expect(page.getByText(/AI가 다음 지시를 쓰는 중/)).toHaveCount(0);
  await probe.evaluate(p => p.restore());
  await error.locator("button").click();
  await expect(error).toHaveCount(0);
  await expect(cards.getByRole("button", { name: /^지금 보내기/ })).toBeEnabled();
  expect(await probe.evaluate(p => p.read())).toEqual({ actions: ["deleted"], remaining: ["정리"], fires: [0] });
});
