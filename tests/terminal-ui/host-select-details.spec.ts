import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("selected host details remain visible and accessible without a tooltip", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    window.__mockHosts!.add("a".repeat(64), "Shared host");
    window.__mockHosts!.add("b".repeat(64), "Shared host");
  });
  const hostId = "b".repeat(64);
  const select = page.locator(".shell-picker .host-select");
  await expect(select.locator(`option[value='${hostId}']`)).toHaveCount(1);
  await select.selectOption(hostId);
  await select.focus();
  await expect(select).toBeFocused();
  await expect(select).toHaveValue(hostId);
  const detail = page.locator(".shell-picker .host-select-detail");
  const fullDetails = `Shared host · 127.0.0.1:47391 · ${hostId}`;
  await expect(detail).toHaveText(fullDetails);
  await expect(detail).toBeVisible();
  await expect(select).toHaveAccessibleDescription(fullDetails);
  const size = await detail.evaluate((element) => ({
    width: element.clientWidth, scrollWidth: element.scrollWidth,
    height: element.clientHeight, scrollHeight: element.scrollHeight,
  }));
  expect(size.scrollWidth).toBeLessThanOrEqual(size.width + 1);
  expect(size.scrollHeight).toBeLessThanOrEqual(size.height + 1);
  await detail.tap();
  await expect(detail).toBeVisible();

  await page.getByTestId("new-mission-button").click();
  await expect(page.getByTestId("create-goal")).toBeFocused();
  for (const width of [320, 360, 375]) {
    await page.setViewportSize({ width, height: 568 });
    await select.focus();
    await expect(detail).toBeVisible();
    const bounds = await detail.evaluate(el => {
      const { left, right } = el.getBoundingClientRect();
      return { left, right, overflow: el.scrollWidth - el.clientWidth };
    });
    expect.soft(bounds.left, `${width}px`).toBeGreaterThanOrEqual(0);
    expect.soft(bounds.right, `${width}px`).toBeLessThanOrEqual(width);
    expect.soft(bounds.overflow, `${width}px`).toBeLessThanOrEqual(1);
  }
});
