import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("강제 색상에서 검색창으로 이동해도 팀 상태 필터 선택을 구별한다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "강제 색상 에뮬레이션은 Chromium에서 확인한다");
  await page.emulateMedia({ forcedColors: "active" });
  await prepare(page);
  await seedAndOpen(page, { agents: 3 });
  const all = page.getByTestId("filter-all");
  const done = page.getByTestId("filter-done");
  const search = page.getByTestId("team-search");
  await expect(page.getByTestId("team-row")).toHaveCount(3);
  await search.focus();
  const selectedAll = await all.screenshot();
  const normalDone = await done.screenshot();
  await done.press("Enter");
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await expect(done).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("team-row")).toHaveCount(0);
  expect((await done.screenshot()).equals(normalDone)).toBe(false);
  expect((await all.screenshot()).equals(selectedAll)).toBe(false);
  await all.press("Space");
  await expect(page.getByTestId("team-row")).toHaveCount(3);
  await search.focus();
  expect((await all.screenshot()).equals(selectedAll)).toBe(true);
  expect((await done.screenshot()).equals(normalDone)).toBe(true);
});
