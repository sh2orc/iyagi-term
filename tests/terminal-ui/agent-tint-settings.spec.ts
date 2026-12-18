import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("에이전트별 색은 저장 실패 후 다시 저장해도 직접 고른 옛 기본색을 유지한다", async ({ page }) => {
  await prepare(page);
  const open = async () => {
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await page.locator(".settings-nav button").filter({ hasText: /^터미널/ }).click();
  };
  const header = page.locator(".settings-header");
  const color = page.getByLabel("에이전트별 색 — Codex", { exact: true });
  const alert = header.getByRole("alert");
  await open();
  await color.fill("#a126bf");
  await expect(header).toContainText("바꾸는 즉시 적용·저장됩니다");
  await page.reload();
  await expect(color).toHaveValue("#a126bf");

  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "iyagi.terminal-preferences.v1") {
        Storage.prototype.setItem = save;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      save.call(this, key, value);
    };
  });
  await color.fill("#189a6c");
  await expect(alert).toContainText("설정 저장 공간이 부족합니다");
  await header.getByRole("button", { name: "터미널로 이동" }).click();
  await open();
  await expect(color).toHaveValue("#189a6c");
  await alert.getByRole("button", { name: "다시 저장" }).click();
  await expect(alert).toHaveCount(0);
  await expect(header).toContainText("바꾸는 즉시 적용·저장됩니다");
  await page.reload();
  await expect(color).toHaveValue("#189a6c");
});
