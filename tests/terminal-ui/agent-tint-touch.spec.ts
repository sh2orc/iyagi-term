import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true, isMobile: true });

for (const [width, height] of [[320, 568], [375, 667], [390, 844]]) {
  test(`${width}px에서 마지막 색상 행의 아래쪽을 탭해도 전체 색상이 초기화되지 않는다`, async ({ page }) => {
    await prepare(page);
    await page.getByRole("button", { name: "설정", exact: true }).tap();
    await page.setViewportSize({ width, height });
    await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^터미널/ }).tap();

    const row = page.locator('[data-setting-id="agentBackgroundColors"]');
    const color = row.locator("input[type=color]").first();
    const original = await color.inputValue();
    await color.fill("#a126bf");
    const reset = row.locator(".setting-reset");
    await reset.evaluate(el => el.scrollIntoView({ block: "center" }));
    const button = (await reset.boundingBox())!;
    const label = row.locator(".agent-tint").last();
    const box = (await label.boundingBox())!;

    // 마지막 행에서 복원 버튼 바로 위에 있는 색상 항목을 누른다.
    const x = button.x + 24;
    const y = box.y + box.height / 2 + 11;
    await row.locator("input[type=color]").evaluateAll(inputs => {
      // 네이티브 색상 선택기 대신 연결된 입력의 클릭을 관찰한다.
      for (const input of inputs) {
        input.addEventListener("click", event => {
          event.preventDefault();
          input.setAttribute("data-clicked", "true");
        }, { once: true });
      }
    });
    await page.touchscreen.tap(x, y);
    await expect(row.locator("[data-clicked]")).toHaveCount(1);
    await expect(color).toHaveValue("#a126bf");
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(button.y).toBeGreaterThan(box.y + box.height);
    await reset.tap();
    await expect(color).toHaveValue(original);
  });
}
