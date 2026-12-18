import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("팔레트에서 연 단축키 안내가 숫자열과 구분되는 숫자패드 조합을 표시한다", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh)" });
  });
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]").getByRole("textbox", { name: "터미널 입력" })).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/store/preferences.ts";
    (await import(path)).usePreferences.getState().setShortcutOverride("new-tab", {
      code: "Numpad0", ctrl: true, shift: true, meta: false,
    });
  });

  await page.keyboard.press("Meta+k");
  await expect(page.getByRole("combobox", { name: "명령 팔레트" })).toBeFocused();
  await page.keyboard.press("Shift+Slash");
  await page.keyboard.press("Enter");
  const help = page.getByRole("dialog", { name: "키보드 단축키" });
  const keys = await help.getByRole("row").filter({ hasText: "새 탭" }).locator("td").innerText();
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);

  const tabs = page.getByRole("tab");
  const before = await tabs.count();
  await page.keyboard.press("Control+Shift+Digit0");
  await expect(tabs).toHaveCount(before);
  await page.keyboard.press("Control+Shift+Numpad0");
  await expect(tabs).toHaveCount(before + 1);
  expect(keys).toBe("⌃⇧Numpad0");
});
