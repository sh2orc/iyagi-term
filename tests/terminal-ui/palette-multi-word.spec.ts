import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 명령 팔레트는 검색어를 통째로 찾아, "탭 이동"이 조사·어순 때문에 "탭을 왼쪽으로 이동"을 못 찾고 빈 목록만
 * 보였다. 이제 낱말마다 따로 찾는다 — 찾은 명령을 키보드로 골라 실제로 실행되는지까지 본다.
 */
test("명령 팔레트는 떨어진 낱말로도 명령을 찾고, Enter로 실행한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".tab-add").click();
  const tabIds = () => page.evaluate(() =>
    import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().tabs.map((tab) => tab.id)));
  await expect.poll(async () => (await tabIds()).length).toBe(2);
  const [first, added] = await tabIds();

  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+p" : "Control+Shift+p");
  const input = page.locator(".palette-input");
  await input.fill("탭 이동");
  const options = page.locator(".palette-list [role=option]");
  await expect(options).toContainText(["탭을 왼쪽으로 이동", "탭을 오른쪽으로 이동"]);
  await input.fill("왼쪽 탭");
  await expect(options).toHaveText(["탭을 왼쪽으로 이동"]);
  await page.keyboard.press("Enter");
  await expect(page.locator(".palette-input")).toHaveCount(0);
  await expect.poll(tabIds).toEqual([added, first]);
});
