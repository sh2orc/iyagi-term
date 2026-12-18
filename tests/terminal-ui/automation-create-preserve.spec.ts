import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const withText of [true, false]) {
  test(`AI 규칙 생성 전 작성한 ${withText ? "문구와 단계" : "단계"}를 규칙에 보내지 않고 초안에 남긴다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await page.locator(".automation-button").click();
    const manual = page.locator("#automation-text");
    const steps = page.locator(".automation-steps textarea");
    const stepMode = page.getByText("차례대로 보내기", { exact: true });
    const text = "수동 문구\n공백  유지";
    if (withText) await manual.fill(text);
    await stepMode.click();
    await steps.first().fill("첫 단계");
    await steps.nth(1).fill("다음 단계");
    await page.locator(".automation-ai-intro button").click();
    await page.locator("#automation-goal").fill("빌드 확인");
    await page.locator('.automation-form button[type="submit"]').click();
    await expect(page.locator(".automation-rule [data-rule-status]")).toHaveCount(1);
    const rules = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules);
    expect(rules[0].spec).toMatchObject({ writer: { goal: "빌드 확인" }, text: "", steps: null });
    if (withText) await expect(manual).toHaveValue(text);
    else await expect(steps.first()).toHaveValue("첫 단계");
    await page.locator(".automation-return").click();
    await page.locator(".automation-button").click();
    if (withText) await stepMode.click();
    await expect(steps.first()).toHaveValue("첫 단계");
    await expect(steps.nth(1)).toHaveValue("다음 단계");
    await page.locator(".automation-ai-intro button").click();
    await expect(page.locator("#automation-goal")).toHaveValue("");
  });
}
