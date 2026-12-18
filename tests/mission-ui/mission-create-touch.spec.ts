import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test.use({ hasTouch: true, isMobile: true });

for (const width of [320, 375, 390]) {
  test(`${width}px에서 팀 안내를 접을 때 바로 아래 설정 버튼을 누르지 않는다`, async ({ page }) => {
    await prepare(page);
    await page.getByTestId("new-mission-button").tap();
    await page.setViewportSize({ width, height: 667 });
    const form = page.getByTestId("mission-create");
    const help = form.locator(".mission-create-team-help");
    const summary = help.locator("summary");
    await summary.evaluate(el => el.scrollIntoView({ block: "center" }));
    await summary.tap();
    const manage = help.getByRole("button");
    await expect(manage).toBeVisible();
    const title = (await summary.boundingBox())!;
    const button = (await manage.boundingBox())!;

    // 제목 중심에서 10px 아래도 24px 터치 영역 안이다.
    await page.touchscreen.tap(title.x + 40, title.y + title.height / 2 + 10);
    await expect(help).toHaveJSProperty("open", false);
    await expect(form).toBeVisible();
    expect(title.height).toBeGreaterThanOrEqual(24);
    expect(button.height).toBeGreaterThanOrEqual(24);
    expect(button.y).toBeGreaterThan(title.y + title.height);
  });
}
