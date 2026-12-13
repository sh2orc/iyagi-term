import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("같은 터미널에서는 목록 순서와 무관하게 먼저 누른 AI 규칙만 전송한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const make = (name: string) => client.automationCreate({ spec: {
      name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    } });
    const older = await make("기존 규칙");
    const newer = await make("새 규칙");
    older.targets[0].reason_code = "ai-error";
    client.seedAutomationRules([older, newer]);
    const update = client.automationUpdate.bind(client);
    const requests: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      requests.push(params.rule_id === newer.rule_id ? "new" : "old");
      if (requests.length === 1) await gate;
      return update(params);
    };
    return {
      release,
      async counts() {
        const { rules } = await client.automationList();
        return { requests, fires: [older, newer].map(({ rule_id }) => rules.find(rule => rule.rule_id === rule_id)!.targets[0].fires) };
      },
    };
  });

  const open = page.locator(".automation-button");
  await open.click();
  const card = page.locator(".automation-rule").filter({ hasText: "기존 규칙" });
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  const retry = card.getByRole("button", { name: /^이 터미널만 다시 시도/ });
  const first = page.getByRole("button", { name: "지금 보내기 · 새 규칙" });
  const counts = () => probe.evaluate(p => p.counts());
  await first.press("Enter");
  await expect(first).toBeDisabled();
  await page.locator(".automation-return").click();
  await open.click();
  await expect(send).toBeDisabled();
  await expect(send).toHaveAccessibleDescription(/다른 규칙/);
  await expect(retry).toBeDisabled();
  await expect(card.getByRole("button", { name: "멈춤 · 기존 규칙" })).toBeEnabled();
  await send.evaluate(button => (button as HTMLButtonElement).click());
  expect(await counts()).toEqual({ requests: ["new"], fires: [0, 0] });
  await probe.evaluate(p => p.release());
  await expect.poll(counts).toEqual({ requests: ["new"], fires: [0, 1] });
  await expect(send).toBeEnabled();
  await expect(retry).toBeEnabled();
  await expect(send).not.toHaveAccessibleDescription(/다른 규칙/);
});
