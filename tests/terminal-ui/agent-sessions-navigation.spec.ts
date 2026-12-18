import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const entry of ["명령 팔레트", "네이티브 메뉴"]) {
  test(`${entry}에서 연 최근 세션은 Tab을 순환하고 닫으면 호출 위치로 돌아간다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
    const palette = entry === "명령 팔레트";
    const opener = palette ? page.getByTestId("command-palette-button") : page.getByRole("tab", { selected: true });
    await opener.focus();
    for (const key of ["Escape", "Enter"]) {
      await expect(opener).toBeFocused();
      if (palette) {
        await page.keyboard.press("Enter");
        await page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox").fill("최근 에이전트 세션");
        await page.keyboard.press("Enter");
      } else {
        await page.evaluate(async () => {
          const path = "/src/app/nativeMenuCommands.ts";
          const { runNativeMenuCommand } = await import(path);
          runNativeMenuCommand({ kind: "command", command: "agent-sessions" }, {});
        });
      }
      const dialog = page.getByRole("dialog", { name: "최근 에이전트 세션" });
      const close = dialog.getByRole("button", { name: "닫기" });
      await expect(close).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.locator(":focus")).toHaveCount(1);
      await expect(close).not.toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(close).toBeFocused();
      await page.keyboard.press(key);
      await expect(dialog).toHaveCount(0);
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(opener).toBeFocused();
    }
  });
}
