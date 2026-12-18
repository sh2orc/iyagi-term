import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ timezoneId: "America/New_York" });

for (const manual of [false, true]) {
  test(`AI 규칙의 ${manual ? "직접 입력한" : "+3시간"} 종료는 서머타임 종료로 반복되는 두 번째 1시 30분에 적용된다`, async ({ page }) => {
    const start = Date.parse(manual ? "2026-11-01T01:10:00-05:00" : "2026-10-31T23:30:00-04:00");
    await page.clock.setFixedTime(start);
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    await page.locator("#automation-goal").fill("테스트 결과 검토");
    await page.locator(".automation-advanced > summary").click();
    if (manual) await page.locator("#automation-end").fill("2026-11-01T01:30");
    else await page.getByRole("button", { name: "+3시간", exact: true }).click();
    await expect(page.locator("#automation-end")).toHaveValue("2026-11-01T01:30");
    expect(await page.locator("#automation-end-picked").innerText()).toContain("GMT-05:00");
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(page.locator(".automation-rule")).toHaveCount(1);
    const end = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules[0].spec.end_at_ms);
    expect(end).toBe(Date.parse("2026-11-01T01:30:00-05:00"));
  });
}

test("AI 규칙 종료 시각을 키보드로 지우면 종료 시각 입력란에서 계속 편집할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").press("Enter");
  await page.locator(".automation-ai-intro button").press("Enter");
  await page.locator(".automation-advanced > summary").press("Enter");
  const advanced = page.locator(".automation-advanced");
  await advanced.getByRole("button", { name: "+3시간", exact: true }).press("Enter");
  const end = page.locator("#automation-end");
  await expect(end).not.toHaveValue("");
  await advanced.getByRole("button", { name: "지우기", exact: true }).press("Enter");
  await expect(end).toHaveValue("");
  await expect(end).toBeFocused({ timeout: 1500 });
});
