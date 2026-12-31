import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 비밀번호나 토큰처럼 보이는 낱말이 든 AI 초안은 브라우저 저장소에 쓰지 않는다(안전 규칙). 그래서 새로고침하면
// 복원할 것이 없는데, 예전에는 묻지도 알리지도 않고 사라졌다 — "Run the basic tests" 같은 평범한 목표도 그랬다.
for (const goal of ["Run the basic tests and fix what fails", "토큰 갱신 흐름을 검토하고 테스트를 고친다"]) {
  test(`저장하지 않는 AI 초안은 새로고침 전에 묻고 이유를 알린다 (${goal})`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const field = page.locator("#automation-goal");
    await field.fill(goal);
    await field.press("End");
    const prompts: string[] = [];
    page.on("dialog", async prompt => {
      prompts.push(prompt.type());
      await prompt.dismiss();
    });
    await page.evaluate(() => location.reload());
    await expect.poll(() => prompts, { timeout: 2000 }).toEqual(["beforeunload"]);
    await expect(field).toHaveValue(goal);
    const notice = page.locator(".toast");
    await expect(notice).toContainText("브라우저에 저장하지 않습니다");
    await expect(notice).not.toContainText("저장 권한과 여유 공간");
    // 안전 규칙은 그대로다 — 목표는 저장소 어디에도 없다.
    expect(await page.evaluate(() => JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]))).not.toContain(goal);

    // 그 낱말을 고치면 묻지 않고 저장하고, 새 문서에서 복원한다.
    const safe = "기본 테스트를 돌리고 실패를 고친다";
    await field.fill(safe);
    await page.reload();
    expect(prompts).toEqual(["beforeunload"]);
    await expect(field).toHaveValue(safe);
  });
}
