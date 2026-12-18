import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const theme of ["dark", "light"] as const) {
  test(`명령 팔레트에서 결과로 이동해도 검색란 테두리 안팎의 대비가 3:1 이상이다 (${theme})`, async ({ page }) => {
    await page.addInitScript(value => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByTestId("command-palette-button").press("Enter");
    const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
    const input = dialog.getByRole("combobox");
    await expect(input).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("option", { selected: true }).locator("button")).toBeFocused();

    const contrast = await input.evaluate(field => {
      const style = getComputedStyle(field);
      const panel = getComputedStyle(field.closest('[role="dialog"]')!);
      const ctx = document.createElement("canvas").getContext("2d")!;
      function luminance(...layers: string[]) {
        for (const color of layers) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
          const c = byte / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const outside = luminance(panel.backgroundColor);
      const inside = luminance(panel.backgroundColor, style.backgroundColor);
      const border = luminance(panel.backgroundColor, style.backgroundColor, style.borderTopColor);
      const ratio = (bg: number) => (Math.max(bg, border) + 0.05) / (Math.min(bg, border) + 0.05);
      return { inside: ratio(inside), outside: ratio(outside), width: parseFloat(style.borderTopWidth) };
    });
    expect(contrast.width).toBeGreaterThan(0);
    expect(contrast.inside).toBeGreaterThanOrEqual(3);
    expect(contrast.outside).toBeGreaterThanOrEqual(3);
  });
}
