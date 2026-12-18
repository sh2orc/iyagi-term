import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("설정 URL 새로고침 중 로딩이 실패해도 뒤로 가면 선택한 그룹을 다시 불러온다", async ({ page }) => {
  await prepare(page);
  await page.goto("/index.html#settings-title");
  const panel = page.locator(".settings-panel:not([hidden])");
  await expect(panel).toHaveAccessibleName("일반");
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(panel).toHaveAccessibleName("터미널");
  let offline = true;
  await page.route("**/src/app/SettingsPage.tsx*", route =>
    offline ? route.abort("failed") : route.continue());
  await page.reload();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("화면을 불러오지 못했습니다");
  await page.getByRole("button", { name: "터미널로 이동", exact: true }).press("Enter");
  await expect(page.getByRole("banner")).toBeVisible();
  await expect(page).toHaveURL(/\/index\.html$/);
  offline = false;
  await page.goBack();
  await expect(page).toHaveURL(/#settings\/terminal$/);
  await expect(panel).toHaveAccessibleName("터미널");
});

test("설정 로딩 실패 후 키보드로 바로 기존 터미널에 복귀한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.route("**/src/app/SettingsPage.tsx*", route => route.abort("failed"));
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("화면을 불러오지 못했습니다");
  await expect(page.getByRole("button", { name: "터미널로 이동", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(live).toBeVisible();
});

test("배치 편집 로딩 실패 후 기존 터미널로 돌아가 다시 열 수 있다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const tab = page.getByRole("tab", { selected: true });
  const id = await tab.getAttribute("data-tab-id");
  const open = page.locator(".layout-editor-button");
  await page.route("**/src/app/LayoutEditorPage.tsx*", route => route.abort("failed"), { times: 1 });
  await open.click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("화면을 불러오지 못했습니다");
  await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
  await expect(live).toBeVisible();
  await expect(tab).toHaveAttribute("data-tab-id", id!);
  await open.click();
  await expect(page.locator("#layout-editor-title")).toBeVisible();
});

for (const [label, file] of [
  ["설정", "app/SettingsPage.tsx"],
  ["자동화", "features/automation/AutomationPagePlainTab.tsx"],
] as const) {
  test(`${label} 화면을 불러오지 못해도 기존 터미널 탭으로 돌아갈 수 있다`, async ({ page }) => {
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toBeVisible();
    const tab = page.getByRole("tab", { selected: true });
    const id = await tab.getAttribute("data-tab-id");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**/src/${file}*`, async route => {
      await gate;
      await route.abort("failed");
    });
    const button = label === "설정"
      ? page.getByRole("button", { name: label, exact: true })
      : page.locator(".automation-button");
    await button.click();
    await expect(live).toBeHidden();
    release();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("화면을 불러오지 못했습니다");
    await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
    await expect(live).toBeVisible();
    await expect(tab).toHaveAttribute("data-tab-id", id!);
  });
}

test("자동화 화면 로딩이 한 번 실패해도 키보드로 기존 탭에 복귀해 다시 연다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const tab = page.getByRole("tab", { selected: true });
  const id = await tab.getAttribute("data-tab-id");
  const open = page.locator(".automation-button");
  let requests = 0;
  await page.route("**/src/features/automation/AutomationPagePlainTab.tsx*", route =>
    ++requests === 1 ? route.abort("failed") : route.continue());
  await open.press("Enter");
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText("화면을 불러오지 못했습니다");
  await expect(page.getByRole("button", { name: "터미널로 이동", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(live).toBeVisible();
  await expect(tab).toHaveAttribute("data-tab-id", id!);
  await open.press("Enter");
  await expect(page.locator(".automation-page")).toBeVisible();
  await expect(alert).toHaveCount(0);
  expect(requests).toBe(2);
});
