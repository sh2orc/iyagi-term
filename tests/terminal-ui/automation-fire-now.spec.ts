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

test("320px에서 고정 문구 입력에 실패해도 같은 규칙에서 키보드로 다시 입력한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client;
    const rule = await client.automationCreate({ spec: {
      name: "상태 확인", target: { kind: "all" }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "진행 상황 확인",
      submit: false, max_fires: 3, pause_on_user_input: true,
    } });
    let requests = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      if (params.action === "fire_now" && ++requests === 1) {
        await gate;
        throw new RpcClientError("BUSY", "전송 일시 실패", true);
      }
      return update(params);
    };
    return {
      release,
      async counts() {
        const current = (await client.automationList()).rules.find(r => r.rule_id === rule.rule_id)!;
        return [requests, current.targets[0].fires];
      },
    };
  });
  await page.locator(".automation-button").press("Enter");
  const card = page.locator(".automation-rule");
  await card.waitFor();
  await page.setViewportSize({ width: 320, height: 667 });
  const send = card.getByRole("button", { name: "지금 입력만 하기 · 상태 확인", exact: true });
  const status = card.locator("[data-rule-status]");
  const counts = () => probe.evaluate(p => p.counts());
  await send.press("Enter");
  await expect(send).toBeDisabled();
  await expect(status).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.locator(".automation-rule-toggle")).toHaveAttribute("aria-expanded", "true");
  await probe.evaluate(p => p.release());
  const error = card.getByRole("alert").filter({ hasText: "전송 일시 실패" });
  await expect(error).toBeInViewport();
  await expect(status).toBeInViewport();
  await expect(send).toBeEnabled();
  expect(await counts()).toEqual([1, 0]);
  await expect(status).toBeFocused();
  for (let i = 0; i < 10 && !await send.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(send).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(counts).toEqual([2, 1]);
  await expect(card.locator(".automation-target")).toContainText("1회");
  await expect(error).toHaveCount(0);
  await expect(status).toBeFocused();
});
