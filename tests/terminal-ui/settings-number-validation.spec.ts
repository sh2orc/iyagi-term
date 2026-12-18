import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const [name, invalid, min, max, key] of [
  ["기본 글꼴 크기", "25", 9, 24, "Enter"],
  ["스크롤백 줄 수", "99", 100, 100000, "Tab"],
] as const) {
  test(`${name} 범위 오류를 알리고 Escape로 복구한 뒤 키보드로 수정한다`, async ({ page }) => {
    await prepare(page);
    await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
    await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^터미널/ }).press("Enter");
    await page.setViewportSize({ width: 320, height: 568 });
    const input = page.getByRole("spinbutton", { name });
    const slider = page.getByRole("slider", { name });
    const saved = await input.inputValue();
    await input.fill(invalid);
    await input.press(key);
    await expect(slider).toHaveValue(saved, { timeout: 1000 });
    await expect(input).toHaveValue(invalid);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    const alert = page.getByRole("alert").filter({ hasText: name });
    await expect(alert).toContainText(new RegExp(min + ".*" + max + ".*Esc"));
    await expect(input).toHaveAccessibleDescription(await alert.innerText());
    if (key === "Tab") await page.keyboard.press("Shift+Tab");
    await expect(input).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(saved);
    await expect(alert).toHaveCount(0);
    await input.fill(String(min + 0.5));
    await input.press("Enter");
    await expect(alert).toBeVisible();
    await input.fill(String(min));
    await input.press("Enter");
    await expect(slider).toHaveValue(String(min));
    await expect(input).not.toHaveAttribute("aria-invalid", "true");
    await expect(alert).toHaveCount(0);
  });
}
