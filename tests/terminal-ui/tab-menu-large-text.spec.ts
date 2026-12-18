import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("낮은 창에서 글자를 키워도 탭 메뉴의 마지막 항목까지 스크롤할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 300 });
  await prepare(page);
  await page.addStyleTag({ content: ".tab-context-menu button { font-size: 26px; }" });
  await page.locator(".tab[role=tab]").first().press("Shift+F10");
  const menu = page.locator(".tab-context-menu");
  await expect(menu).toBeVisible();
  await page.keyboard.press("End");
  const last = menu.getByRole("menuitem", { name: "모두 닫기" });
  await expect(last).toBeFocused();
  await menu.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await last.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(300);
});
