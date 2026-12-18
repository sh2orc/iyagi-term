import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("최대 규모의 가상화된 실행 결과에서 한 대상이 바뀌면 나머지 보이는 행은 다시 그리지 않는다", async ({ page }) => {
  test.setTimeout(120_000);
  await prepare(page);
  await page.evaluate(() => import("/src/features/automation/AutomationPage.tsx"));
  await page.evaluate(() => {
    const progress = {
      completed: "completed", remaining: "remaining", blocker: "", basis: "terminal output", strategy_change: false,
      steps: Array.from({ length: 8 }, (_, i) => ({ instruction: `step ${i} ` + "result ".repeat(20), submitted: true, outcome: "success" as const })),
    };
    const rules = Array.from({ length: 32 }, (_, rule) => ({
      rule_id: `rule-${rule}`, status: "active" as const, created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
      spec: {
        name: `작업 ${rule}`, target: { kind: "all" as const }, agents: [], trigger: { kind: "idle" as const, quiet_ms: 300_000 },
        text: "", writer: { goal: `검토 ${rule}` }, protected: true, submit: true, pause_on_user_input: true,
      },
      targets: Array.from({ length: 64 }, (_, target) => ({
        session_id: `session-${target}`, phase: "watching" as const, fires: 1,
        last_fired_at_ms: 10_000 + target, reason_code: null, detail: null, progress,
      })),
    }));
    const history = Array.from({ length: 500 }, (_, i) => ({
      rule_id: `rule-${i % 32}`, session_id: `session-${i % 64}`, event_id: `event-${i}`,
      change: "fired" as const, at_ms: 20_000 - i, reason_code: null, text: `result ${i}`,
    }));
    let tick = 0;
    Object.assign(window, {
      advanceAutomationResult() {
        tick++;
        rules[0].targets[0].fires++;
        rules[0].targets[0].last_fired_at_ms = 30_000 + tick;
        history.unshift({ ...history[0], event_id: `new-${tick}`, at_ms: 30_000 + tick });
        history.pop();
      },
    });
    window.__mockDaemon!.client.automationList = async () => structuredClone({ rules, history });
  });
  await page.locator(".automation-button").click();
  await page.evaluate(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
  });
  const rows = page.locator(".automation-target");
  const toggle = page.locator(".automation-rule-toggle").first();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(await page.locator(".automation-virtual-spacer").count()).toBeGreaterThan(0);
  await expect(rows).toHaveCount(0);
  await toggle.click();
  await expect(rows).toHaveCount(64);
  await expect(rows.first()).toBeVisible();
  await rows.first().locator(".automation-collapse-toggle").click();
  const progress = rows.first().locator(".automation-work-progress");
  await expect(page.locator(".automation-work-progress li")).toHaveCount(0);
  await progress.locator("summary").click();
  await expect(progress.locator("li")).toHaveCount(8);
  await toggle.click();
  await expect(progress).toBeHidden();
  await toggle.click();
  await expect(progress.locator("li").first()).toBeVisible();
  await progress.locator("summary").click();
  await expect(progress.locator("li")).toHaveCount(0);
  const probe = await page.evaluateHandle(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const format = Date.prototype.toLocaleTimeString;
    let redraws = 0;
    Date.prototype.toLocaleTimeString = function (...args) {
      if (+this >= 10_000 && +this < 10_064) redraws++;
      return format.apply(this, args);
    };
    return {
      async update() {
        for (let i = 0; i < 30; i++) {
          (window as unknown as { advanceAutomationResult(): void }).advanceAutomationResult();
          await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
          await new Promise(requestAnimationFrame);
        }
      },
      finish() {
        Date.prototype.toLocaleTimeString = format;
        return redraws;
      },
    };
  });
  let redraws: number;
  try {
    await probe.evaluate(probe => probe.update());
  } finally {
    redraws = await probe.evaluate(probe => probe.finish());
    await probe.dispose();
  }
  expect(redraws).toBe(0);
  await expect(rows.first().locator(".automation-target-fires")).toHaveText("31회");
  await expect(rows.nth(1).locator(".automation-target-fires")).toHaveText("1회");
});
