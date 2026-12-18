import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("좁은 창에서 키보드로 요약을 열고 Escape로 창 메뉴에 돌아간다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  const bash = page.locator(".shell-select-item").filter({ hasText: "bash" });
  await expect(live.or(bash).first()).toBeVisible();
  if (await bash.isVisible()) await bash.press("Enter");
  await expect(live).toBeVisible();
  const trigger = page.locator(".pane-menu").first();
  await trigger.press("Enter");
  const summary = page.getByRole("menuitem", { name: "AI 요약" });
  await expect(summary).toBeVisible();
  const count = await page.getByRole("menuitem").count();
  for (let i = 0; i < count && !await summary.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  const close = page.getByRole("button", { name: "요약 닫기" });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(close).toBeHidden();
  await expect(trigger).toBeFocused();
});
