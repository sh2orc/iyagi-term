import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true, isMobile: true });

for (const width of [320, 375]) {
  test(`${width}px에서 탭 선택·닫기·추가 터치 영역은 각각 44px 이상이다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const tabs = page.getByRole("tablist").getByRole("tab");
    const add = page.getByTestId("new-tab-button");
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await add.tap();
    await add.tap();
    await expect(tabs).toHaveCount(3);
    await page.getByTestId("new-mission-button").tap();
    await expect(page.getByTestId("create-goal")).toBeVisible();
    await page.setViewportSize({ width, height: 667 });

    const tab = tabs.last();
    const close = tab.locator(".tab-close");
    await expect(close).toBeInViewport({ ratio: 1 });
    const sizes = await tab.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const close = el.querySelector(".tab-close")!.getBoundingClientRect();
      const add = el.closest(".tab-bar")!.querySelector(".tab-add")!.getBoundingClientRect();
      return { select: [close.left - rect.left, rect.height], close: [close.width, close.height], add: [add.width, add.height] };
    });
    for (const [name, size] of Object.entries(sizes)) {
      expect.soft(Math.min(...size), name + " " + size.join("×")).toBeGreaterThanOrEqual(44);
    }
    await close.tap();
    await expect(tabs).toHaveCount(2);
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    // 탭을 고르면 작성 화면이 닫히므로 이 폭에서는 휴대폰 화면으로 넘어간다.
    await tabs.first().locator(".tab-title").tap();
    await expect(page.locator(".mobile-app")).toBeVisible();
  });
}
