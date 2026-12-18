import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const path of ["/index.html?preview=2", "/"]) {
  test(`설정 제목 딥링크로 진입한 뒤 새로고침과 뒤로·앞으로 이동 시 선택을 복원한다 (${path})`, async ({ page }) => {
    await prepare(page);
    const start = page.url();
    const url = new URL(`${path}#settings-title`, start).href;
    const panel = page.locator(".settings-panel:not([hidden])");
    await page.goto(url);
    await expect(panel).toHaveAccessibleName("일반");
    await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
    await expect(panel).toHaveAccessibleName("터미널");
    const selected = new URL("#settings/terminal", url).href;
    await expect(page).toHaveURL(selected);
    await page.reload();
    await expect(page).toHaveURL(selected);
    await expect(panel).toHaveAccessibleName("터미널");
    await page.goBack();
    await expect(page).toHaveURL(url);
    await expect(panel).toHaveAccessibleName("일반");
    await page.goBack();
    await expect(page).toHaveURL(start);
    await expect(page.getByTestId("new-tab-button")).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(url);
    await expect(panel).toHaveAccessibleName("일반");
    await page.goForward();
    await expect(page).toHaveURL(selected);
    await expect(panel).toHaveAccessibleName("터미널");
  });
}

test("설정 링크에서 터미널로 돌아온 주소를 새 탭에서 열어도 터미널을 표시한다", async ({ page }) => {
  await prepare(page);
  const terminal = new URL("/index.html?preview=2", page.url()).href;
  const settings = terminal + "#settings-title";
  await page.goto(settings);
  await page.locator(".settings-return").click();
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  const copied = page.url();
  await page.reload();
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(settings);
  await expect(page.locator(".settings-return")).toBeVisible();
  await page.goForward();
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  const fresh = await page.context().newPage();
  await fresh.goto(copied);
  await expect(fresh.getByTestId("new-tab-button")).toBeVisible();
  await expect(fresh).toHaveURL(terminal);
});
