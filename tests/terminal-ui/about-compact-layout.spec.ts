import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const language of ["ko", "en"]) {
  test(`낮은 정보 창에서 확인 영역이 버전 입력란을 가리지 않는다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); } },
      });
    });
    await prepare(page);
    await page.evaluate(`import("/src/i18n/index.ts").then(m => m.useI18nStore.setState({ language: "${language}" }))`);
    await page.evaluate(`import("/src/store/workbenchStore.ts").then(m =>
      m.useWorkbenchStore.getState().openModal({ kind: "about", version: "1.2.3" }))`);
    const confirm = page.locator(".about-footer button");
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    const field = page.locator(".about-manual-copy input");
    await expect(field).toBeFocused();
    await page.setViewportSize({ width: 640, height: 260 });
    const footer = page.locator(".about-footer");
    expect(await field.evaluate(el => el.getBoundingClientRect().bottom))
      .toBeLessThanOrEqual(await footer.evaluate(el => el.getBoundingClientRect().top));
    await expect(field).toBeFocused();
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await field.click({ trial: true });
    await confirm.click();
    await expect(field).toBeHidden();
  });
}
