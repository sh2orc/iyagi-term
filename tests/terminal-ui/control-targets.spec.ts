import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const coreTargets = [
  ".tab.active .tab-close",
  ".tab-add",
  ".pane-menu",
  ".pane-close",
  ".strip-subscription-button",
  ".strip-managed",
];

async function expectReachableTargets(page: Page): Promise<void> {
  for (const selector of coreTargets) {
    const target = page.locator(selector).first();
    await expect(target).toBeVisible();
    const box = await target.boundingBox();
    expect(box, selector).not.toBeNull();
    expect.soft(box!.width, `${selector} 너비`).toBeGreaterThanOrEqual(24);
    expect.soft(box!.height, `${selector} 높이`).toBeGreaterThanOrEqual(24);
    const hit = await target.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("button") === element;
    });
    expect(hit, `${selector} 중앙 클릭`).toBe(true);
  }
}

test("핵심 탭·창·상태줄 액션은 좁은 창에서도 24px 이상으로 누를 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  for (const width of [1280, 640]) {
    await page.setViewportSize({ width, height: 600 });
    await expectReachableTargets(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("셸 메뉴의 기본값 지정 액션도 24px 이상이다", async ({ page }) => {
  await prepare(page);
  await page.locator(".shell-picker-toggle").click();
  const targets = page.locator(".shell-picker-setdefault");
  expect(await targets.count()).toBeGreaterThan(0);
  for (const target of await targets.all()) {
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect.soft(box!.width).toBeGreaterThanOrEqual(24);
    expect.soft(box!.height).toBeGreaterThanOrEqual(24);
  }
});

test("커진 컨트롤로 새 탭·창 메뉴·대기열·사용량을 실제로 연다", async ({ page }) => {
  await prepare(page);
  await page.locator(".tab-add").click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.locator(".empty-project")).toBeVisible();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);

  await page.locator(".pane-menu").click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.locator(".strip-managed").click();
  await expect(page.locator(".queue-drawer")).toBeVisible();
  await page.locator(".strip-managed").click();
  await expect(page.locator(".queue-drawer")).toHaveCount(0);

  await page.locator(".strip-subscription-button").click();
  await expect(page.locator(".subscription-popover")).toBeVisible();
});
