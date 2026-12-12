import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 지시 전송 중 화면을 다시 열어도 중복 전송되지 않고 완료 뒤 다시 보낼 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const update = client.automationUpdate.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    client.automationUpdate = async params => {
      if (params.action === "fire_now" && ++requests === 1) await gate;
      return update(params);
    };
    return {
      release,
      async counts() {
        const { rules } = await client.automationList();
        return [requests, rules[0].targets[0].fires];
      },
    };
  });

  const open = page.locator(".automation-button");
  await open.click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.locator("#automation-goal").fill("작업 결과 검토");
  await page.locator('.automation-form button[type="submit"]').click();
  const send = page.locator(".automation-rule").getByRole("button", { name: /^지금 보내기/ });
  const counts = () => probe.evaluate(p => p.counts());
  await send.press("Enter");
  await expect(send).toBeDisabled();
  await page.locator(".automation-return").click();
  await open.click();
  await expect(send).toBeDisabled();
  await send.evaluate(button => (button as HTMLButtonElement).click());
  expect(await counts()).toEqual([1, 0]);

  await probe.evaluate(p => p.release());
  await expect.poll(counts).toEqual([1, 1]);
  await expect(send).toBeEnabled();
  await send.press("Enter");
  await expect.poll(counts).toEqual([2, 2]);
});
