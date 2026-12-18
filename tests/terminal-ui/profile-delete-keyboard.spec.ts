import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("실행 프로필 삭제 확인 중 Esc는 설정을 닫지 않고 삭제만 취소한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.locator(".settings-nav button").filter({ hasText: /^실행 프로필/ }).press("Enter");
  const rows = page.locator(".profile-list-item");
  const label = await rows.first().locator(".workload-title").innerText();
  const count = await rows.count();
  const remove = page.getByRole("button", { name: "삭제: " + label, exact: true });
  const confirm = page.getByRole("button", { name: "한 번 더 누르면 삭제: " + label, exact: true });
  for (const action of ["mouse", "keyboard"]) {
    if (action === "keyboard") await remove.press("Enter");
    else await remove.click();
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".settings-page")).toBeVisible();
    await expect(remove).toBeFocused();
    await expect(rows).toHaveCount(count);
  }
  await page.keyboard.press("Escape");
  await expect(page.locator(".settings-page")).toBeHidden();
});

test("실행 프로필 삭제는 별도 Enter로 확인하고 저장 실패 후 다시 확인할 수 있다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.locator(".settings-nav button").filter({ hasText: /^실행 프로필/ }).press("Enter");
  const rows = page.locator(".profile-list-item");
  const label = await rows.first().locator(".workload-title").innerText();
  const count = await rows.count();
  const remove = page.getByRole("button", { name: "삭제: " + label, exact: true });
  const confirm = page.getByRole("button", { name: "한 번 더 누르면 삭제: " + label, exact: true });
  await remove.focus();
  await page.keyboard.down("Enter");
  await expect(confirm).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await rows.count()).toBe(count);
  await expect(confirm).toBeFocused();

  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.profiles.v1") {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await page.keyboard.press("Enter");
  const warning = page.locator(".profiles-panel").getByRole("alert");
  await expect(warning).toContainText(`‘${label}’ 프로필을 삭제하지 못해 목록에 그대로 남아 있습니다.`);
  await expect(remove).toBeFocused();
  await expect(rows).toHaveCount(count);
  await page.keyboard.press("Enter");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(count - 1);
  await expect(remove).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(page.getByRole("button", { name: "+ 새 프로필", exact: true })).toBeFocused();
});
