import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("320×667에서 반복 규칙 등록 거부 후 같은 버튼에서 입력을 유지하며 재시도한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client;
    const create = client.automationCreate.bind(client);
    const calls: Array<{ text: string; trigger: unknown }> = [];
    let release!: () => void;
    client.automationCreate = async params => {
      calls.push({ text: params.spec.text, trigger: params.spec.trigger });
      if (calls.length === 1) {
        await new Promise<void>(resolve => { release = resolve; });
        throw new RpcClientError("BUSY", "예약 거부", true);
      }
      return create(params);
    };
    return { release: () => release(), calls: () => calls };
  });
  await page.locator(".automation-button").press("Enter");
  const form = page.locator(".automation-form");
  await expect(form).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  const every = form.getByRole("radio", { name: "반복", exact: true });
  await every.press("Space");
  const interval = form.locator("#automation-every");
  const text = form.locator("#automation-text");
  await interval.fill("30");
  await text.fill("모의 예약");
  const submit = form.locator('button[type="submit"]');
  await submit.press("Enter");
  await expect(submit).toHaveAccessibleDescription(/규칙을 만드는 중/);
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAttribute("aria-disabled", "true");
  await expect(submit).toBeFocused();
  await page.keyboard.down("Enter");
  await probe.evaluate(p => p.release());
  await expect(form.getByRole("alert")).toContainText("예약 거부");
  await expect(submit).toBeFocused();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(submit).toHaveAccessibleDescription(/예약 거부/);
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await probe.evaluate(p => p.calls())).toHaveLength(1);
  await expect(every).toBeChecked();
  await expect(interval).toHaveValue("30");
  await expect(text).toHaveValue("모의 예약");
  await page.keyboard.press("Space");
  const status = page.locator(".automation-rule [data-rule-status]");
  await expect(status).toBeFocused();
  await expect(status).toContainText("실행 중");
  await expect(form.getByRole("alert")).toHaveCount(0);
  const request = { text: "모의 예약", trigger: { kind: "every", interval_ms: 1_800_000 } };
  expect(await probe.evaluate(p => p.calls())).toEqual([request, request]);
});

test("AI 규칙 생성 중과 실패 후 만들기 버튼에서 안내를 읽고 Enter로 재시도한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const create = client.automationCreate.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    client.automationCreate = async params => {
      if (++calls === 1) {
        await gate;
        throw new Error("offline");
      }
      return create(params);
    };
    return { release, count: () => calls };
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  const alert = page.locator(".automation-form").getByRole("alert");
  const submit = page.locator('.automation-form button[type="submit"]');
  await goal.fill("   ");
  await submit.press("Enter");
  await expect(alert).toContainText("목표를 적어 주세요");
  await expect(goal).toBeFocused();
  await expect(goal).toHaveAccessibleDescription(/목표를 적어 주세요/);
  expect(await probe.evaluate(p => p.count())).toBe(0);
  await goal.fill("작업 현황 확인");
  await expect(alert).toHaveCount(0);
  await submit.press("Enter");
  await expect.poll(() => probe.evaluate(p => p.count())).toBe(1);
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(/규칙을 만드는 중/);
  await expect(submit).toBeFocused();
  await page.keyboard.down("Enter");
  expect(await probe.evaluate(p => p.count())).toBe(1);
  await probe.evaluate(p => p.release());
  await expect(alert).toContainText("offline");
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();
  await expect(submit).toHaveAccessibleDescription(/offline/);
  // 대기 중 누른 Enter를 놓기 전에 실패해도 키 반복은 재시도가 아니다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await probe.evaluate(p => p.count())).toBe(1);
  await expect(goal).toHaveValue("작업 현황 확인");
  await page.keyboard.press("Enter");
  await expect(page.locator(".automation-rule [data-rule-status]")).toBeFocused();
  await expect(alert).toHaveCount(0);
  expect(await probe.evaluate(p => p.count())).toBe(2);
});

test("320px에서 생성 알림이 편집 중 키보드로 이동한 입력 방식 버튼을 가리지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").press("Enter");
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator(".automation-ai-intro button").press("Enter");
  await page.locator("#automation-goal").fill("작업 현황 확인");
  const submit = page.locator('.automation-form button[type="submit"]');
  await submit.press("Enter");
  await expect(page.locator(".automation-rule [data-rule-status]")).toBeFocused();
  await page.getByRole("button", { name: /^편집/ }).press("Enter");
  await submit.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  const mode = page.locator(".automation-plan button").last();
  await expect(mode).toBeFocused();
  await expect(page.locator(".toast")).toBeVisible();
  expect(await mode.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
});

for (const outcome of ["거절", "시간 초과", "성공"]) {
  test(`AI 생성 대기 중단에 초점을 둔 채 ${outcome} 응답을 받으면 결과를 안내하고 초점을 옮긴다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const gate = await page.evaluateHandle(async result => {
      const path = "/src/features/daemon/client.ts";
      const { RpcClientError } = await import(path);
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const create = client.automationCreate.bind(client);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      client.automationCreate = async params => {
        await pending;
        if (result === "거절") throw new RpcClientError("BUSY", "try later");
        if (result === "시간 초과") throw new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" });
        return create(params);
      };
      return { release };
    }, outcome);
    await page.locator(".automation-button").press("Enter");
    await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).press("Enter");
    const goal = page.getByRole("textbox", { name: /AI가 따라갈 목표/ });
    await expect(goal).toBeFocused();
    await page.keyboard.insertText("작업 현황 확인");
    const submit = page.getByRole("button", { name: "만들기", exact: true });
    await submit.press("Enter");
    await expect(page.locator('#automation-submit-notice[role="status"]')).toContainText("규칙을 만드는 중");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    const stop = page.getByRole("button", { name: "대기 중단" });
    await expect(stop).toBeFocused();
    await expect(stop).toHaveAccessibleDescription(/규칙을 만드는 중/);
    await gate.evaluate(g => g.release());
    await expect(stop).toHaveCount(0);
    if (outcome === "성공") {
      const status = page.locator(".automation-rule [data-rule-status]");
      await expect(status).toBeFocused();
      await expect(status).toHaveAccessibleName(/실행 중/);
      await expect(page.locator('.toast[role="status"][aria-live="polite"]')).toContainText("자동 입력 규칙을 만들었습니다");
    } else {
      const message = outcome === "거절" ? /try later/ : /rpc timed out/;
      await expect(page.locator(".automation-form").getByRole("alert")).toContainText(message);
      await expect(submit).toBeFocused();
      await expect(submit).toHaveAccessibleDescription(message);
      await expect(goal).toHaveValue("작업 현황 확인");
    }
  });
}
