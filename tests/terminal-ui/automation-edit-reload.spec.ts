import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const changed of [false, true]) {
  test(`승인 대기 없이 편집한 AI 목표는 재진입과 새로고침 뒤에도 유지된다 (규칙 변경 ${changed})`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" }));
    const open = page.locator(".automation-button");
    const goal = page.locator("#automation-goal");
    await open.click();
    await page.locator(".automation-ai-intro button").click();
    await goal.fill("원래 목표");
    await page.locator('.automation-form button[type="submit"]').click();
    const card = page.locator(".automation-rule");
    await card.getByRole("button", { name: /^편집/ }).click();
    const list = await page.evaluate(() => window.__mockDaemon!.client.automationList());
    expect(list.rules).toHaveLength(1);
    expect(list.rules[0].targets.some(t => t.review_status === "pending")).toBe(false);
    // 새 문서에서도 동일 규칙을 조회하되, 다른 창에서 변경한 경우에는 새 초안으로만 복원한다.
    if (changed) list.rules[0].rule_revision = "new-revision";
    await page.addInitScript(snapshot => {
      let api: typeof window.__mockDaemon;
      Object.defineProperty(window, "__mockDaemon", {
        configurable: true, get: () => api, set(value) {
          api = value;
          if (value) value.client.automationList = async () => structuredClone(snapshot);
        },
      });
    }, list);
    await goal.fill("검토 후 수정한 목표");
    await page.locator(".automation-return").click();
    await open.click();
    await expect(goal).toHaveValue("검토 후 수정한 목표");
    await page.reload();
    await expect(card).toHaveCount(1);
    await expect(goal).toHaveValue("검토 후 수정한 목표");
    await expect(page.locator('.automation-form button[type="submit"]')).toHaveText(changed ? "만들기" : "저장");
  });
}
