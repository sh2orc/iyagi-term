import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("스크롤백 줄 수 저장 실패 후 Tab 이동은 다시 저장을 대신하지 않는다", async ({ page }) => {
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
  await page.keyboard.press("Tab");
  await expect(lines).not.toBeFocused();
  await expect(lines).toHaveValue("4200");
  await expect(retry).toBeVisible();
  await retry.press("Enter");
  await expect(retry).toBeHidden();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("iyagi.terminal-preferences.v1")!).state.scrollbackLines);
  expect(saved).toBe(4200);
});
