import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("상단 셸 메뉴에서 Tab으로 설정에 도달하고 Enter로 일반 설정을 연다", async ({ page }) => {
  await prepare(page);
  const settings = page.locator(".top-actions").getByRole("button", { name: "설정", exact: true });
  await expect(settings).toBeVisible();
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.locator(".shell-picker-toggle").focus();
  await page.keyboard.press("Tab");
  await expect(settings).toBeFocused({ timeout: 1500 });
  await expect(settings).toBeInViewport({ ratio: 1 });
  expect(await settings.evaluate(button => {
    const style = getComputedStyle(button);
    return button.matches(":focus-visible") && (style.outlineStyle !== "none" || style.boxShadow !== "none");
  })).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "설정", exact: true })).toBeFocused();
  await expect(page.getByRole("region", { name: "일반", exact: true })).toBeVisible();
});
