import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("두 탭에서 각각 바꾼 테마와 커서 모양이 새로고침 후에도 유지된다", async ({ page, context }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await prepare(tab);
    await tab.getByRole("button", { name: "설정", exact: true }).click();
  }
  const theme = page.getByRole("combobox", { name: "테마", exact: true });
  await other.locator(".settings-nav button").filter({ hasText: /^터미널/ }).click();
  const cursor = other.getByRole("combobox", { name: "커서 모양", exact: true });
  await theme.selectOption("light");
  await cursor.selectOption("bar");
  await page.reload();
  await expect(theme).toHaveValue("light");
  await other.reload();
  await expect(cursor).toHaveValue("bar");
});

test("테마 저장 실패 후 다시 저장해도 다른 탭에서 저장한 커서 모양을 유지한다", async ({ page, context }) => {
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await prepare(tab);
    await tab.getByRole("button", { name: "설정", exact: true }).click();
  }
  const theme = page.getByRole("combobox", { name: "테마", exact: true });
  await other.locator(".settings-nav button").filter({ hasText: /^터미널/ }).click();
  const cursor = other.getByRole("combobox", { name: "커서 모양", exact: true });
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
  const retry = page.getByRole("button", { name: "다시 저장", exact: true });
  await expect(retry).toBeVisible();
  await cursor.selectOption("bar");
  await expect(theme).toHaveValue("light");
  await retry.click();
  await expect(retry).toBeHidden();
  await page.reload();
  await expect(theme).toHaveValue("light");
  await other.reload();
  await expect(cursor).toHaveValue("bar");
});
