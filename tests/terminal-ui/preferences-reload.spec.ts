import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("설정 그룹 전환 후 저장 실패한 값을 새로고침 취소로 보호하고 재저장한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^터미널/ }).press("Enter");
  const lines = page.getByRole("spinbutton", { name: "스크롤백 줄 수" });
  const retry = page.getByRole("button", { name: "다시 저장", exact: true });
  await lines.fill("4200");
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
  await lines.press("Enter");
  await expect(retry).toBeVisible();
  const groups = page.getByRole("navigation", { name: "설정 그룹" });
  await groups.getByRole("button").first().click();
  await groups.getByRole("button", { name: /^터미널/ }).click();
  await expect(lines).toHaveValue("4200");
  await expect(retry).toBeVisible();

  const warning = page.waitForEvent("dialog", { timeout: 3000 });
  const reload = page.evaluate(() => location.reload());
  const dialog = await warning;
  await dialog.dismiss();
  await reload;
  expect(dialog.type()).toBe("beforeunload");
  await expect(lines).toHaveValue("4200");
  await retry.click();
  await expect(retry).toBeHidden();

  const unexpected: string[] = [];
  page.on("dialog", async prompt => {
    unexpected.push(prompt.type());
    await prompt.accept();
  });
  await page.reload();
  expect(unexpected).toEqual([]);
  await expect(lines).toHaveValue("4200");
});
