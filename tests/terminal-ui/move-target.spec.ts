import { expect, test } from "@playwright/test";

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
