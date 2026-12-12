import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const key of ["Enter", "Space"] as const) {
  test(`toast can be dismissed with ${key} without intercepting input elsewhere`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async () => {
      (await import("/src/store/workbenchStore.ts")).flashToast("keyboard notice");
      const input = document.createElement("input");
      input.id = "toast-keyboard-test-input";
      document.body.appendChild(input);
    });

    const toast = page.locator(".toast");
    const input = page.locator("#toast-keyboard-test-input");
    await expect(toast).toHaveText("keyboard notice");
    await input.focus();
    await page.keyboard.press(key);
    await expect(toast).toBeVisible();
    if (key === "Space") await expect(input).toHaveValue(" ");

    const dismiss = toast.getByRole("button", { name: /알림 닫기|Dismiss notification/ });
    await dismiss.focus();
    await expect(dismiss).toBeFocused();
    await page.keyboard.press(key);
    await expect(toast).toHaveCount(0);
  });
}
