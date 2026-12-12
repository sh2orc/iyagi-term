import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("긴 기록을 읽으며 AI 목표를 입력해도 새 전송 결과를 반영하고 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const rule = {
      rule_id: "driver", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "점검" }, submit: true, pause_on_user_input: true,
      },
      targets: [{ session_id: "s1", phase: "watching", fires: 0 }],
    };
    const request = {
      rule_id: rule.rule_id, session_id: "s1", at_ms: 5000,
      change: "updated", text: "검토 요청", reason_code: null,
    };
    const history = [request, ...Array.from({ length: 199 }, (_, i) => ({
      ...request, at_ms: 4000 - i,
    }))];
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => structuredClone({ rules: [rule], history }),
    });
    document.addEventListener("input", event => {
      if ((event.target as HTMLElement).id !== "automation-goal") return;
      const fires = ++rule.targets[0].fires;
      if (fires === 3) history.unshift({ ...request, change: "fired", text: "검토 완료", at_ms: 6000 });
    });
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator(".automation-history-disclosure > summary").click();
  const rows = page.locator(".automation-history-row");
  await expect(rows).toHaveCount(200);
  await rows.first().locator("summary").click();
  const expanded = rows.filter({ has: page.locator("details[open]") });
  await expect(expanded).toContainText("검토 요청");
  const goal = page.locator("#automation-goal");
  await goal.focus();
  // 매 입력마다 새 데몬 스냅샷을 적용한다. 처리 시간 대신 무관한 기록의 시각을 다시 그렸는지 센다.
  const probe = await page.evaluateHandle(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const format = Date.prototype.toLocaleString;
    let count = 0;
    Date.prototype.toLocaleString = function (...args) {
      if (+this >= 3802 && +this <= 4000) count++;
      return format.apply(this, args);
    };
    return {
      async refresh() {
        await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
        await new Promise(requestAnimationFrame);
      },
      finish() {
        Date.prototype.toLocaleString = format;
        return count;
      },
    };
  });
  let redraws: number;
  try {
    for (const letter of "review") {
      await page.keyboard.press(letter);
      await probe.evaluate(p => p.refresh());
    }
  } finally {
    redraws = await probe.evaluate(p => p.finish());
    await probe.dispose();
  }
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("review");
  await expect(expanded).toContainText("검토 요청");
  await expect(rows.first().locator("code")).toHaveText("검토 완료");
  expect(redraws).toBe(0);
});
