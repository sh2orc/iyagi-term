import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

for (const theme of ["dark", "light"] as const) {
  test(`미션 팀 검색창 안내 문구와 테두리 대비 (${theme})`, async ({ page }) => {
    await page.addInitScript(theme => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme }, version: 0 }));
    }, theme);
    await prepare(page);
    await seedAndOpen(page, { agents: 4 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const search = page.getByTestId("team-search");
    await expect(search).toBeVisible();
    const ratios = await search.evaluate(input => {
      const field = getComputedStyle(input);
      const panel = getComputedStyle(input.parentElement!);
      const ctx = document.createElement("canvas").getContext("2d")!;
      function luminance(...layers: string[]) {
        for (const layer of layers) {
          ctx.fillStyle = layer;
          ctx.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
          const c = byte / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const layers = [panel.backgroundColor, field.backgroundColor];
      const inside = luminance(...layers);
      const border = luminance(...layers, field.borderTopColor);
      return {
        hint: ratio(inside, luminance(...layers, getComputedStyle(input, "::placeholder").color)),
        inner: ratio(inside, border),
        outer: ratio(luminance(panel.backgroundColor), border),
      };
    });
    expect.soft(ratios.hint).toBeGreaterThanOrEqual(4.5);
    expect.soft(ratios.inner).toBeGreaterThanOrEqual(3);
    expect.soft(ratios.outer).toBeGreaterThanOrEqual(3);
  });
}
