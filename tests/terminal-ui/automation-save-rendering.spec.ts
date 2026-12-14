import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 출력 중 AI 규칙을 저장해도 변경 없는 감시 행은 다시 그리지 않고 재시도는 잠근다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const session = state.panes[state.focusedLeafId].sessionId!;
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rules = Array.from({ length: 24 }, (_, i) => ({
      rule_id: "rule-" + i, status: "active" as const, created_at_ms: i, updated_at_ms: i, ended_reason: null,
      spec: {
        name: "작업 " + i, target: { kind: "all" as const }, agents: [], trigger: { kind: "idle" as const, quiet_ms: 300_000 },
        text: "", writer: { goal: "진행 상황 검토 " + i }, submit: true, pause_on_user_input: true,
      },
      targets: [{ session_id: session, phase: "watching" as const, fires: 1,
        ...(i === 0 ? { reason_code: "ai-error" } : { last_fired_at_ms: 1000 + i }) }],
    }));
    client.seedAutomationRules(rules);
    const update = client.automationUpdate.bind(client);
    const list = client.automationList.bind(client);
    // 저장 대기 표시만 바뀌는 구간을 측정한다. 응답 후에는 실제 모의 데몬 목록으로 갱신한다.
    const snapshot = await list();
    client.automationList = async () => snapshot;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      await pending;
      client.automationList = list;
      return update(params);
    };
    const bytes = new TextEncoder().encode("진행 상황 확인 중\r\n".repeat(100));
    for (let i = 0; i < 50; i++) client.emitProgramOutput(session, bytes);
    const format = Date.prototype.toLocaleTimeString;
    let redraws = 0;
    return {
      start() {
        Date.prototype.toLocaleTimeString = function (...args) {
          if (+this > 1000 && +this < 1024) redraws++;
          return format.apply(this, args);
        };
        client.emitProgramOutput(session, bytes);
      },
      finish() {
        Date.prototype.toLocaleTimeString = format;
        release();
        return redraws;
      },
    };
  });
  await page.locator(".automation-button").click();
  const cards = page.locator(".automation-rule");
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeLessThan(24);
  expect(await page.locator(".automation-virtual-spacer").count()).toBeGreaterThan(0);
  const retry = cards.first().getByRole("button", { name: /^이 터미널만 다시 시도/ });
  await expect(retry).toBeEnabled();
  await cards.nth(1).locator(".automation-rule-toggle").click();
  await cards.nth(1).getByRole("button", { name: /^편집/ }).click();
  await page.locator("#automation-goal").fill("수정한 목표");
  await probe.evaluate(p => p.start());
  let redraws: number;
  try {
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(retry).toBeDisabled();
  } finally {
    redraws = await probe.evaluate(p => p.finish());
    await probe.dispose();
  }
  await expect(retry).toBeEnabled();
  await expect(cards.nth(1)).toContainText("수정한 목표");
  expect(redraws).toBe(0);
});
