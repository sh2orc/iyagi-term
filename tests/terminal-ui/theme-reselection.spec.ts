import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("테마 저장 실패 후 다른 테마를 선택해도 다른 탭이 저장한 커서 모양을 유지한다", async ({ page, context }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await prepare(tab);
    await tab.getByRole("button", { name: "설정", exact: true }).click();
  }
  const theme = page.getByRole("combobox", { name: "테마", exact: true });
  await other.locator(".settings-nav button").filter({ hasText: /^터미널/ }).click();
  const cursor = other.getByRole("combobox", { name: "커서 모양", exact: true });
  const retry = page.getByRole("button", { name: "다시 저장", exact: true });
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.terminal-preferences.v1") {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await theme.selectOption("light");
  await expect(retry).toBeVisible();
  await cursor.selectOption("bar");
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1") ?? "{}").state?.cursorStyle
  )).toBe("bar");
  await expect(theme).toHaveValue("light");

  await theme.selectOption("dark");
  await expect(retry).toBeHidden();
  await expect(other.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await other.reload();
  await expect(theme).toHaveValue("dark");
  await expect(cursor).toHaveValue("bar");
});
