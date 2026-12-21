import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// "자동 입력 끄기 · 초안만 받기"는 요청이 받아들여지면 규칙이 멈추며 사라진다.
// 키보드 초점이 문서 처음으로 빠지지 않고, 남아 있는 규칙 상태로 옮겨 가야 한다.
test("초안만 받기를 Enter로 누르면 버튼이 사라져도 규칙 상태에 초점이 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const actions = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    } });
    Object.assign(rule.targets[0], { reason_code: "ai-writing", in_flight: true });
    client.seedAutomationRules([rule]);
    const actions: string[] = [];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      actions.push(params.action ?? "edit");
      if (params.action !== "pause_for_review") return update(params);
      Object.assign(rule, { status: "paused" });
      Object.assign(rule.targets[0], { phase: "paused", reason_code: "ai-review-writing" });
      client.seedAutomationRules([rule]);
      return structuredClone(rule);
    };
    return actions;
  });
  await page.locator(".automation-button").press("Enter");
  const request = page.getByRole("button", { name: "자동 입력 끄기 · 초안만 받기 · 검토" });
  await request.press("Enter");
  await expect(request).toHaveCount(0);
  await expect(page.locator("[data-rule-status]")).toBeFocused();
  expect(await actions.jsonValue()).toEqual(["pause_for_review"]);
});
