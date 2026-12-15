import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("설정에서 팔레트로 동시 입력을 취소하면 설정에 남고 실행하면 터미널에서 켜진 상태를 보여 준다", async ({ page }) => {
  await prepare(page);
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const shortcut = mac ? "Meta+Shift+p" : "Control+Shift+p";
  const toggle = page.locator(".broadcast-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const settings = page.getByRole("navigation", { name: "설정 그룹" });
  await expect(settings).toBeVisible();
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await page.keyboard.press(shortcut);
  await expect(search).toBeFocused();
  await search.fill("동시 입력");
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press(shortcut);
  await search.fill("동시 입력");
  await search.press("Enter");
  await expect(search).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toBeVisible();
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
});

test("도움말과 설정에 팔레트를 여는 두 기본 조합을 표시하고 재정의하면 함께 숨긴다", async ({ page }) => {
  await prepare(page);
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const keys = mac ? ["⌘", "K", "⇧", "⌘", "P"] : ["Ctrl", "K", "Ctrl", "Shift", "P"];
  await page.getByTestId("command-palette-button").press(mac ? "Meta+Shift+p" : "Control+Shift+p");
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await search.fill("단축키");
  await search.press("Enter");
  const cell = page.getByRole("row", { name: /명령 팔레트/ }).getByRole("cell");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^단축키/ }).press("Enter");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await page.getByText("고급 — 조합 재정의", { exact: true }).press("Enter");
  const editor = page.getByRole("listitem").filter({ hasText: "명령 팔레트" });
  const change = editor.getByRole("button", { name: /변경/ });
  const defaults = mac ? "⌘K / ⇧⌘P" : "Ctrl+K / Ctrl+Shift+P";
  await expect(change).toHaveAccessibleDescription(`기본 · ${defaults}`);
  await change.press("Enter");
  await page.keyboard.press(mac ? "Meta+Shift+y" : "Control+Shift+y");
  await expect(cell).toHaveText(mac ? "⇧⌘Y" : "Ctrl+Shift+Y");
  await editor.getByRole("button", { name: /통과/ }).press("Enter");
  await expect(cell).toHaveText("터미널로 전달");
  await editor.getByRole("button", { name: /기본값으로/ }).press("Enter");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await expect(change).toHaveAccessibleDescription(`기본 · ${defaults}`);
});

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
