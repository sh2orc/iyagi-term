import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const first of ["retry_target", "fire_now"]) {
  test(`${first} 응답 전에 화면을 다시 열면 중복 실행을 막고 실패 뒤 재시도와 멈춤을 허용한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    const probe = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const rule = await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
      } });
      rule.targets[0].reason_code = "ai-error";
      client.seedAutomationRules([rule]);
      const actions: string[] = [];
      const update = client.automationUpdate.bind(client);
      let fail!: () => void;
      const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error("offline")); });
      client.automationUpdate = params => {
        actions.push(params.action ?? "edit");
        return actions.length === 1 ? pending : update(params);
      };
      return { actions, fail };
    });
    const open = page.locator(".automation-button");
    const rule = page.locator(".automation-rule");
    const send = rule.getByRole("button", { name: /^지금 (보내기|작성)/ });
    const retry = rule.getByRole("button", { name: /^이 터미널만 다시 시도/ });
    const pause = rule.getByRole("button", { name: "멈춤 · 검토", exact: true });
    await open.click();
    await (first === "retry_target" ? retry : send).press("Enter");
    await expect(retry).toBeDisabled();
    await page.locator(".automation-return").click();
    await open.click();
    await expect(retry).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect(pause).toBeEnabled();
    expect(await probe.evaluate(p => p.actions)).toEqual([first]);

    await probe.evaluate(p => p.fail());
    await expect(page.locator(".toast")).toContainText("offline");
    await expect(send).toBeEnabled();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(send).toBeDisabled();
    await pause.click();
    await expect(rule.locator(".automation-status")).toHaveText("멈춤");
    expect(await probe.evaluate(p => p.actions)).toEqual([first, "retry_target", "pause"]);
  });
}
