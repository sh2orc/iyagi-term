import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("keyboard users can edit a setting directly from search results", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  // 결과 목록을 화살표로 고르는 칸이라 combobox다(명령 팔레트와 같다).
  const search = page.getByRole("combobox", { name: "설정 검색" });
  await search.fill("fontFamily");
  await search.press("Enter");
  const field = page.locator('[data-setting-id="fontFamily"] input');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await page.keyboard.type("Menlo");
  await expect(field).toHaveValue("Menlo");

  await search.fill("missionGuide");
  await search.press("Enter");
  const guide = page.locator('details[data-setting-id="missionGuide"]');
  await expect(guide.locator(":scope > summary")).toBeFocused();
  await expect(guide).toHaveJSProperty("open", false);
  await page.keyboard.press("Enter");
  await expect(guide).toHaveJSProperty("open", true);
});

test("검색 결과가 여럿이면 화살표로 고른 결과가 보이게 표시되고 Enter로 그 설정을 연다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.getByRole("combobox", { name: "설정 검색" });
  const options = page.locator('.settings-results [role="option"]');
  const background = (index: number) => options.nth(index).locator("button").evaluate((el) => getComputedStyle(el).backgroundColor);

  // 결과가 많으면 맨 아래까지 내려가도 고른 결과가 목록 안에 보인다.
  await search.fill("a");
  const count = await options.count();
  expect(count).toBeGreaterThan(5);
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
  for (let i = 0; i < count - 1; i++) await search.press("ArrowDown");
  await expect(options.nth(count - 1)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(count - 1)).toBeInViewport();
  await expect(search).toBeFocused();

  await search.fill("font");
  const target = (await options.locator("button > span").allTextContents()).indexOf("글꼴 패밀리");
  expect(target).toBeGreaterThan(0);
  for (let i = 0; i < target; i++) await search.press("ArrowDown");
  await expect(options.nth(target)).toHaveAttribute("aria-selected", "true");
  expect(await background(target)).not.toBe(await background(0));
  await search.press("Enter");
  const field = page.locator('[data-setting-id="fontFamily"] input');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
});
