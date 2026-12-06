import { expect, test } from "@playwright/test";

test("a long terminal menu stays inside a short window and scrolls to keyboard and wheel targets", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await page.setViewportSize({ width: 800, height: 300 });
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await pane.click({ button: "right", position: { x: 12, y: 40 } });
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const bounds = await menu.boundingBox();
    return bounds !== null && bounds.y >= 8 && bounds.y + bounds.height <= 292;
  }).toBe(true);
  expect(await menu.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);

  const last = menu.locator('[data-id="close"]');
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await expect.poll(() => last.evaluate(el => {
    const item = el.getBoundingClientRect();
    const bounds = el.closest('[role="menu"]')!.getBoundingClientRect();
    const pixel = 1 / window.devicePixelRatio;
    return item.top >= bounds.top - pixel && item.bottom <= bounds.bottom + pixel;
  })).toBe(true);
  expect(await menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await menu.hover({ position: { x: 8, y: 8 } });
  await page.mouse.wheel(0, -1000);
  await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBe(0);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});
