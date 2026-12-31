import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 좁은 창(폭 600px 이하)에서 Workbench가 붙잡힌 동안의 탭 이동. 붙잡힌 화면 — 새 작업 작성 화면, AI 작업 탭, 관제에서
 * 고른 탭 — 에서 탭을 고르거나 새 탭을 열면 예전에는 그 탭 대신 모바일 홈이 떴다. 고른 탭은 보이지 않았고 새 탭은
 * 보이지 않는 채로 쌓였다(0.1.44에서 탭 이동이 작성 화면을 닫기 시작한 뒤로는 작성 화면에서도).
 */

const tabsOf = (page: Page): Locator => page.getByRole("tablist").getByRole("tab");
const mobileHome = (page: Page): Locator => page.locator(".mobile-app");
const liveShell = (page: Page): Locator => page.locator('.terminal-pane:visible:has(.pane-body[data-phase="live"])');

/** 창을 좁히고 resize가 전달된 다음 프레임까지 기다린다 — 그 전에 누르면 좁아진 것을 모르는 화면을 누르게 된다. */
async function narrow(page: Page): Promise<void> {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** 셸 탭 하나와 빈 탭 하나를 두고 새 작업 작성 화면을 연 뒤 창을 좁힌다. */
async function composerOnNarrowWindow(page: Page): Promise<Locator> {
  await prepare(page);
  await expect(liveShell(page)).toHaveCount(1);
  await page.getByTestId("new-tab-button").click();
  await expect(tabsOf(page)).toHaveCount(2);
  await page.getByTestId("new-mission-button").click();
  const goal = page.getByTestId("create-goal");
  await expect(goal).toBeVisible();
  await narrow(page);
  await expect(tabsOf(page)).toHaveCount(2);
  return goal;
}

test("좁은 창의 작성 화면에서 고른 탭과 새로 연 탭이 모바일 홈 대신 보인다", async ({ page }) => {
  const goal = await composerOnNarrowWindow(page);
  const tabs = tabsOf(page);

  await tabs.nth(0).locator(".tab-title").click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(goal).toHaveCount(0);
  await expect(liveShell(page)).toHaveCount(1);
  await expect(mobileHome(page)).toHaveCount(0);

  await page.getByTestId("new-tab-button").click();
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".empty-project")).toBeVisible();
  await expect(mobileHome(page)).toHaveCount(0);
});

test("좁은 창에서 관제로 고른 탭을 보다가 다른 탭으로 옮겨도 그 탭이 보인다", async ({ page }) => {
  await prepare(page);
  const live = liveShell(page);
  await expect(live).toHaveCount(1);
  const first = await live.getAttribute("data-leaf-id");
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect(live).not.toHaveAttribute("data-leaf-id", first!);
  const second = await live.getAttribute("data-leaf-id");
  await page.getByRole("button", { name: "터미널 관제", exact: true }).click();
  const dialog = page.locator('.modal[data-kind="terminal-overview"]');
  await expect(dialog.getByRole("article")).toHaveCount(2);
  await narrow(page);
  await dialog.getByRole("article").first().getByRole("button").click();
  await expect(dialog).toBeHidden();
  await expect(live).toHaveAttribute("data-leaf-id", first!);

  const tabs = tabsOf(page);
  await tabs.nth(1).locator(".tab-title").click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(live).toHaveAttribute("data-leaf-id", second!);
  await expect(mobileHome(page)).toHaveCount(0);
});

test("좁은 창의 AI 작업 탭에서 터미널 탭을 고르면 그 터미널이 보인다", async ({ page }) => {
  await prepare(page);
  await expect(liveShell(page)).toHaveCount(1);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => { m.useWorkbenchStore.getState().openMissionTab("m-compact", "작업"); })`);
  const tabs = tabsOf(page);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await narrow(page);
  await expect(tabs).toHaveCount(2);

  await tabs.nth(0).locator(".tab-title").click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(liveShell(page)).toHaveCount(1);
  await expect(mobileHome(page)).toHaveCount(0);
});

test("좁은 창의 작성 화면을 탭 이동 없이 닫으면 전처럼 모바일 홈으로 돌아간다", async ({ page }) => {
  const goal = await composerOnNarrowWindow(page);
  await goal.press("Escape");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await expect(tabsOf(page)).toHaveCount(0);
});
