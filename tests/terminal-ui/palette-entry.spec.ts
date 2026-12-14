import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("상단 바에서 포인터로 팔레트를 열고 검색한 뒤 터미널로 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const trigger = page.getByTestId("command-palette-button");
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAccessibleName("명령 팔레트");
  await expect(trigger).toHaveAttribute("title", /명령 팔레트.*K/);

  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const search = dialog.getByRole("combobox");
  await expect(search).toBeFocused();
  await search.fill("탭 이동");
  await expect(dialog.getByRole("option")).toContainText(["탭을 왼쪽으로 이동", "탭을 오른쪽으로 이동"]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
});

test("좁은 창에서도 키보드로 열고 호출 버튼으로 돌아와 명령을 실행한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  const trigger = page.getByTestId("command-palette-button");
  await expect(trigger).toBeInViewport({ ratio: 1 });
  const box = await trigger.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(24);
  expect(box!.height).toBeGreaterThanOrEqual(24);

  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await dialog.getByRole("combobox").fill("새 탭");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
});
