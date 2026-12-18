import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const [name, prefix, sections] of [
  ["settings", "settings", [".settings-nav", ".settings-content"]],
  ["layout", "layout-editor", [".layout-board", ".layout-roster"]],
  ["automation", "automation", [".automation-body", ".automation-form", ".automation-side"]],
] as const) {
  test(`${name} 화면은 창을 줄이거나 확대해도 본문과 복귀 버튼을 사용할 수 있다`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async name => {
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      useWorkbenchStore.getState().setPage(name);
    }, name);
    const root = page.locator(`.${prefix}-page`);
    await expect(root).toBeVisible();
    for (const [width, height, zoom] of [[1200, 800, 1], [1024, 768, 2], [640, 480, 2], [320, 568, 1]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(z => { document.documentElement.style.zoom = String(z); }, zoom);
      for (const selector of [`.${prefix}-header`, ...sections]) {
        const section = root.locator(selector);
        await expect(section).toBeVisible();
        const overflow = await section.evaluate(el => el.scrollWidth - el.clientWidth);
        expect(overflow, `${selector} at ${width}px × ${zoom}`).toBeLessThanOrEqual(1);
      }
      await expect(root.locator(sections[0])).toBeInViewport();
    }
    await root.locator(`.${prefix}-return`).click();
    await expect(root).toHaveCount(0);
  });
}
