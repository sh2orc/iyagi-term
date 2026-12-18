import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("다른 기록의 복사가 늦게 실패해도 읽던 수동 복사 칸의 행에서 탐색을 계속한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin = await page.evaluate(async () => {
    window.__mockDaemon!.client.sessionSearch = async () => ({
      matches: [
        { session_id: "closed", seq: "2", line: "build first" },
        { session_id: "closed", seq: "1", line: "build second" },
      ],
      truncated: false, sessions_scanned: 1,
    });
    navigator.clipboard.writeText = async text => {
      if (text === "build second") {
        await new Promise<void>(resolve => window.addEventListener("deny-copy", () => resolve(), { once: true }));
      }
      throw new DOMException("denied", "NotAllowedError");
    };
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const dialog = page.getByRole("dialog", { name: "터미널 검색" });
  await dialog.getByRole("radio", { name: "모든 기록(저널)" }).check();
  const query = dialog.locator(".palette-input");
  await query.fill("build");
  await query.press("Enter");
  const copy = dialog.getByRole("button", { name: "발췌 복사" });
  await expect(copy).toHaveCount(2);
  await query.press("ArrowDown");
  await expect(copy.first()).toBeFocused();
  await page.keyboard.press("Enter");
  const manual = dialog.locator("textarea");
  await expect(manual).toBeFocused();
  await expect(manual).toHaveValue("build first");
  await page.keyboard.press("Tab");
  await expect(copy.last()).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await expect(manual).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("deny-copy")));
  await expect(manual).toHaveValue("build second");
  await expect(copy.first()).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("ArrowDown");
  await expect(copy.last()).toBeFocused();
});
