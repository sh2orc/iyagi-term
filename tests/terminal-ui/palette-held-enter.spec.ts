import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("팔레트를 연 Enter를 길게 눌러도 첫 명령을 실행하지 않고 새 Enter로 선택한 명령만 실행한다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const trigger = page.getByTestId("command-palette-button");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const input = dialog.getByRole("combobox");
  await trigger.focus();
  await page.keyboard.down("Enter");
  await expect(input).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(input).toBeFocused();
  await expect(panes).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(panes).toHaveCount(2);
});
