import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true, isMobile: true });

for (const [width, height] of [[320, 568], [375, 667], [390, 844]]) {
  test(`${width}px에서 터미널과 트랙패드의 상태 문구와 여백을 탭해 설정을 바꾼다`, async ({ page }) => {
    await prepare(page);
    await page.getByRole("button", { name: "설정", exact: true }).tap();
    await page.setViewportSize({ width, height });
    const nav = page.getByRole("navigation", { name: "설정 그룹" });
    for (const [group, id] of [["터미널", "copyOnSelect"], ["트랙패드", "tabSwipe"]]) {
      await nav.getByRole("button", { name: new RegExp(`^${group}`) }).tap();
      const row = page.locator(`[data-setting-id="${id}"]`);
      const checkbox = row.getByRole("checkbox");
      const initial = await checkbox.isChecked();
      await row.locator(".setting-toggle-state").tap();
      await expect(checkbox).toBeChecked({ checked: !initial });
      const toggle = row.locator(".setting-toggle");
      const box = (await toggle.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
      const reset = (await row.locator(".setting-reset").boundingBox())!;
      expect(reset.x).toBeGreaterThanOrEqual(box.x + box.width);
      expect(reset.x + reset.width).toBeLessThanOrEqual(width);
      await toggle.tap({ position: { x: 5, y: 3 } });
      await expect(checkbox).toBeChecked({ checked: initial });
    }
  });
}
