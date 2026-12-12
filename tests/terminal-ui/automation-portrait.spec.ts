import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("세로로 돌려도 자동 입력 생성·규칙 목록·실행 기록을 유지하고 나가면 모바일 홈으로 돌아간다", async ({ page }) => {
  const landscape = { width: 844, height: 390 };
  const portrait = { width: 390, height: 844 };
  await page.setViewportSize(landscape);
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").tap();
  await page.locator(".automation-ai-intro button").tap();
  const goal = page.locator("#automation-goal");
  await goal.fill("변경 검토");
  await page.setViewportSize(portrait);
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("변경 검토");
  await goal.fill("변경 검토 후 결과 정리");
  await page.locator('.automation-form button[type="submit"]').tap();

  const card = page.locator(".automation-rule");
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: /^지금 보내기/ }).tap();
  const history = page.locator(".automation-history-disclosure");
  await history.locator(":scope > summary").tap();
  const result = history.locator(".automation-history-row").first();
  await expect(result).toContainText("보냄");
  await page.setViewportSize(landscape);
  await expect(result).toBeVisible();
  await page.setViewportSize(portrait);
  await expect(result).toBeVisible();
  await expect(page.locator(".automation-return")).toBeInViewport({ ratio: 1 });
  expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(async () => {
    const { rules } = await window.__mockDaemon!.client.automationList();
    return rules.map(rule => [rule.spec.writer?.goal, rule.targets[0].fires]);
  })).toEqual([["변경 검토 후 결과 정리", 1]]);

  await page.locator(".automation-return").tap();
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await expect(page.locator(".automation-page")).toHaveCount(0);
});
