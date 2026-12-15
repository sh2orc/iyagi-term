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

test("최소 창에서 셸 목록 끝까지 스크롤해 마지막 프로필로 터미널을 연다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { customProfile } = await load("/src/features/terminal/shellProfiles.ts");
    const { useShellProfileStore } = await load("/src/stores/shellProfileStore.ts");
    for (let i = 1; i <= 12; i++) {
      useShellProfileStore.getState().addCustom(customProfile(`Shell ${i}`, "/bin/zsh", []));
    }
  });
  const panes = page.locator(".terminal-pane");
  const before = await panes.count();
  await page.locator(".shell-picker-toggle").click();
  const last = page.locator(".shell-picker-start").filter({ hasText: "Shell 12" });
  await page.locator(".shell-picker-start").first().hover();
  await page.mouse.wheel(0, 1000);
  await expect(last).toBeInViewport({ ratio: 1, timeout: 2000 });
  await expect(page.locator(".shell-picker-toggle")).toBeInViewport();
  await last.click();
  await expect(panes).toHaveCount(before + 1);
});

test("좁은 상단 막대에서 셸 메뉴를 벗어나면 메뉴가 닫히고 Tab 순서를 유지한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const toggle = page.locator(".shell-picker-toggle");
  const menu = page.locator(".shell-picker-menu");
  const items = menu.locator(".shell-picker-start");
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await toggle.press("Enter");
  await page.keyboard.press(tab);
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await expect(items.last()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  if (await menu.locator(".shell-picker-item").last().locator(".shell-picker-setdefault").count()) {
    await page.keyboard.press(tab);
    await expect(menu.locator(".shell-picker-setdefault").last()).toBeFocused();
  }
  await page.keyboard.press(tab);
  await expect(page.getByRole("button", { name: "설정", exact: true })).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "false", { timeout: 1000 });
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Shift+" + tab);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Shift+" + tab);
  await expect(page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)")).toBeFocused();
  await expect(menu).toHaveCount(0);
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
