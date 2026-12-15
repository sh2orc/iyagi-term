import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 메뉴에서 Enter와 Space는 초점을 받은 사용 가능한 항목만 실행한다", async ({ page, browserName }) => {
  await prepare(page);
  const pane = page.locator('.pane-body[data-phase="live"]').first();
  await pane.click({ button: "right", position: { x: 12, y: 40 } });
  const menu = page.getByRole("menu");
  const selectAll = menu.getByRole("menuitem", { name: "모두 선택" });
  const copy = menu.locator('[data-id="copy"]');
  await selectAll.hover();
  await expect(selectAll).toBeFocused();
  await expect(copy).toHaveAttribute("aria-disabled", "true");

  // Chromium에서는 비활성 버튼을 눌러도 초점이 옮겨진다. WebKit에서는 직접 초점을 옮긴다.
  if (browserName === "chromium") await copy.click({ force: true });
  else await copy.focus();
  await expect(copy).toBeFocused();
  for (const key of ["Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(copy).toBeFocused();
  }

  const find = menu.getByRole("menuitem", { name: /^찾기/ });
  await find.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".search-dialog .palette-input")).toBeFocused();
});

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
