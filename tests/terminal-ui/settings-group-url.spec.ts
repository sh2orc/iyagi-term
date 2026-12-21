import { expect, test, type Page } from "@playwright/test";
import { SETTINGS_GROUPS } from "../../src/features/settings/schema";
import { prepare } from "../mission-ui/helpers";

test.use({ locale: "ko-KR" });

async function expectGroup(page: Page, id: string, label: string) {
  const current = page.locator('.settings-nav [aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current.locator("span")).toHaveText(label);
  const content = page.locator(".settings-panel:visible");
  await expect(content).toHaveCount(1);
  await expect(content).toHaveAccessibleName(label);
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe(id);
}

test("키보드로 설정과 하위 경로를 열면 새 화면의 이름이 있는 본문에서 탐색을 이어간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await expect(page).toHaveURL(/#settings\/general$/);
  const main = page.getByRole("main", { name: "설정" });
  await expect(main.getByRole("heading", { name: "설정", exact: true })).toBeFocused();
  await main.getByRole("button", { name: /^터미널 / }).press("Enter");
  await expect(page).toHaveURL(/#settings\/terminal$/);
  await expectGroup(page, "terminal", "터미널");
  const panel = main.getByRole("region", { name: "터미널", exact: true });
  await expect(panel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel.locator(":focus")).toHaveCount(1);
});

test("각 설정 그룹의 주소를 새 탭에서 열고 새로고침하거나 앞뒤로 이동해도 같은 그룹을 표시한다", async ({ page, context }) => {
  test.slow(); // 그룹마다 새 창을 열고 새로고침한다.
  await prepare(page);
  await page.goto("/index.html?preview=2");
  const start = page.url();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const labels = page.locator(".settings-nav > button > span");
  await expect(labels).toHaveCount(SETTINGS_GROUPS.length);
  const names = await labels.allTextContents();
  const check = async (tab: Page, index: number) => {
    const { id } = SETTINGS_GROUPS[index];
    await expect(tab).toHaveURL(new URL("#settings/" + id, start).href);
    await expectGroup(tab, id, names[index]);
  };

  for (const [i] of SETTINGS_GROUPS.entries()) {
    if (i) await labels.nth(i).click();
    await check(page, i);
    const fresh = await context.newPage();
    try {
      await fresh.goto(page.url());
      await check(fresh, i);
      await fresh.reload();
      await check(fresh, i);
    } finally {
      await fresh.close();
    }
  }
  for (let i = SETTINGS_GROUPS.length - 2; i >= 0; i--) {
    await page.goBack();
    await check(page, i);
  }
  await page.goBack();
  await expect(page).toHaveURL(start);
  await expect(page.locator(".settings-page")).toBeHidden();
  for (const [i] of SETTINGS_GROUPS.entries()) {
    await page.goForward();
    await check(page, i);
  }
  await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
  await expect(page).toHaveURL(start);
});

test("새로고침 시 알 수 없는 화면 기록 대신 주소의 설정 그룹을 복원한다", async ({ page }) => {
  await page.goto("/index.html?preview=1#settings/terminal");
  await expectGroup(page, "terminal", "터미널");
  await page.evaluate(() => {
    const state = history.state;
    history.replaceState({ ...state, iyagiWorkbench: { ...state.iyagiWorkbench, page: "unknown" } }, "");
  });
  await page.reload();
  await expectGroup(page, "terminal", "터미널");
  await expect(page).toHaveURL(/\?preview=1#settings\/terminal$/);
});

test("기존 설정 링크와 좁은 창의 그룹 링크를 같은 문서에서 복원한다", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#settings-title");
  await expectGroup(page, "general", "일반");
  await page.goto("/#settings/terminal");
  await expectGroup(page, "terminal", "터미널");
  await page.reload();
  await expectGroup(page, "terminal", "터미널");
  await page.goBack();
  await expect(page).toHaveURL(/#settings-title$/);
  await expectGroup(page, "general", "일반");
  await page.goForward();
  await expectGroup(page, "terminal", "터미널");
});

test("Navigation API 없이 설정 그룹을 고른 직후 뒤로 갔다 앞으로 가도 주소와 화면이 일치한다", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await page.clock.install();
  await prepare(page);
  await page.goto("/index.html?preview=2#settings/general");
  await expectGroup(page, "general", "일반");
  // 다음 프레임이 오기 전에 뒤로 이동한다.
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).evaluate((el: HTMLElement) => el.click());
  await expectGroup(page, "terminal", "터미널");
  await page.goBack();
  await expectGroup(page, "general", "일반");
  await expect(page).toHaveURL(/\?preview=2#settings\/general$/);
  await page.clock.runFor(50);
  await page.clock.resume();
  await page.goForward();
  await expectGroup(page, "terminal", "터미널");
  await expect(page).toHaveURL(/\?preview=2#settings\/terminal$/);
});

test("Navigation API 없이도 그룹 주소와 다른 문서로 이동한 기록이 유지된다", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page).toHaveURL(/#settings\/general$/);
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(page).toHaveURL(/#settings\/terminal$/);
  await page.goto("/index.html?preview=2");
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#settings\/terminal$/);
  await expectGroup(page, "terminal", "터미널");
  await page.goForward();
  await expect(page).toHaveURL(/index\.html\?preview=2$/);
});
