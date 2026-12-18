import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const width of [320, 375]) {
  test(`단축키 도움말을 연 채 ${width}px로 줄여도 마지막 행까지 읽고 닫을 수 있다`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(`import("/src/store/workbenchStore.ts").then(m =>
      m.useWorkbenchStore.getState().openModal({ kind: "shortcut-help" }))`);
    const help = page.locator('[data-kind="shortcut-help"]');
    await expect(help).toBeVisible();
    await page.setViewportSize({ width, height: 640 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(help).toBeInViewport({ ratio: 1, timeout: 2000 });
    const list = help.getByRole("region");
    for (const area of [help, list]) {
      expect(await area.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(list.getByRole("row").last()).toBeInViewport({ ratio: 1 });
    const close = help.getByRole("button");
    await expect(close).toBeInViewport({ ratio: 1 });
    await close.click();
    await expect(help).toBeHidden();
  });
}
