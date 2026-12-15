import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("키보드로 연 탭 합치기를 Esc나 취소로 닫으면 원래 탭에서 계속 조작할 수 있다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions .primary").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

  const tabs = page.getByRole("tab");
  const source = tabs.nth(1);
  const dialog = page.locator('[role="dialog"][data-kind="merge-tab"]');
  await source.focus();
  for (const cancel of ["Escape", "button"]) {
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menuitem", { name: "이름 바꾸기" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: /다른 탭에 합치기/ })).toBeFocused();
    // 두 번째에는 메뉴를 닫고 다음 프레임이 오기 전에 모달까지 취소한다.
    if (cancel === "button") await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("listbox")).toBeFocused();
    if (cancel === "button") {
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
      await page.keyboard.press("Enter");
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(dialog).toHaveCount(0);
    if (cancel === "button") await page.clock.runFor(32);
    else await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(tabs).toHaveCount(2);
    await expect(source).toHaveAttribute("aria-selected", "true");
    await expect(source).toBeFocused({ timeout: 1500 });
  }
});

test("keyboard navigation keeps the selected merge destination in view", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const count = 18;
  await page.evaluate(async n => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    for (let i = 1; i <= n; i++) {
      useWorkbenchStore.getState().addTab("dest-" + i, "Destination " + i);
    }
  }, count);
  await page.getByRole("tab", { selected: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /Merge into another tab|다른 탭에 합치기/ }).click();

  const list = page.getByRole("dialog").getByRole("listbox");
  const selected = list.getByRole("option", { selected: true });
  await expect(list).toBeFocused();
  await expect(list.getByRole("option")).toHaveCount(count);
  await list.getByRole("option").first().hover();
  for (let i = 1; i < count; i++) await page.keyboard.press("ArrowDown");
  await expect(selected).toContainText("Destination " + count);
  await expect(selected).toBeInViewport({ ratio: 0.99 });

  for (let i = count; i > 1; i--) await page.keyboard.press("ArrowUp");
  await expect(selected).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("data-tab-id", "dest-1");
});
