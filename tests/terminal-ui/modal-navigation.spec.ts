import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("Tab and Shift+Tab stay in the bulk resume confirmation until it is dismissed", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "resume-agents", workloadIds: ["finished-task"] });
  });

  const dialog = page.getByRole("dialog");
  const cancel = dialog.getByRole("button", { name: "취소", exact: true });
  const confirm = dialog.getByRole("button", { name: "재개", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
});


test("Tab and Shift+Tab stay inside a simple notice until Escape dismisses it", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "Keyboard focus check" });
  });

  const dialog = page.getByRole("dialog");
  const confirm = dialog.locator("button").first();
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await expect(dialog).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
