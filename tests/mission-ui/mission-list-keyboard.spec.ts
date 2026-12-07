import { expect, test } from "@playwright/test";
import { prepare } from "./helpers";

test("AI 작업 목록에서 검색한 작업을 키보드로 찾아 연다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const daemon = window.__mockDaemon!;
    daemon.reset();
    await daemon.seedMission({ title: "인증 정책" });
    await daemon.seedMission({ title: "배포 준비" });
  });
  await page.getByTestId("mission-list-button").click();
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  const search = dialog.getByRole("searchbox");
  await expect(search).toBeFocused();
  await search.fill("인증");
  await search.press("ArrowDown");
  const result = dialog.getByRole("button", { name: /인증 정책/ });
  await expect(result).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("mission-page").getByRole("heading", { name: "인증 정책" })).toBeVisible();
});
