import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("가로로 돌린 새 작업 작성 화면에서 목표 입력란을 가리지 않고 작성과 취소가 가능하다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").tap();
  const form = page.getByTestId("mission-create");
  const goal = form.getByTestId("create-goal");
  await expect(goal).toBeVisible();
  const actions = form.locator(".mission-create-actions");
  const cancel = actions.getByRole("button", { name: "취소" });
  await page.setViewportSize({ width: 320, height: 568 });
  await goal.fill("모바일 화면 검토");
  await expect(cancel).toBeInViewport({ ratio: 1 });

  for (const [width, height] of [[568, 320], [600, 375]]) {
    await page.setViewportSize({ width, height });
    await goal.evaluate(el => {
      el.blur();
      el.scrollIntoView({ block: "start" });
    });
    await expect(goal).toBeInViewport({ ratio: 1 });
    // 교차 비율만으로는 고정된 버튼이 입력란을 덮는지 알 수 없다.
    const bottom = await goal.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.bottom - 10 };
    });
    await page.touchscreen.tap(bottom.x, bottom.y);
    await expect(goal).toBeFocused({ timeout: 1500 });
    await expect(goal).toHaveValue("모바일 화면 검토");
  }

  await actions.scrollIntoViewIfNeeded();
  await expect(form.getByTestId("create-submit")).toBeInViewport({ ratio: 1 });
  await cancel.tap();
  await expect(form).toBeHidden();
});

test("375×490에서 하단 버튼이 목표 입력란을 가리지 않고 탭한 뒤 계속 입력할 수 있다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("new-mission-button").tap();
  const goal = page.getByTestId("create-goal");
  await goal.fill("작성 중인 목표");
  await goal.blur();
  await page.setViewportSize({ width: 375, height: 490 });
  await expect(goal).toBeInViewport({ ratio: 1 });
  const actions = page.getByTestId("mission-create").locator(".mission-create-actions");
  const rect = await goal.boundingBox();
  const footer = await actions.boundingBox();
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(footer!.y);
  // Playwright의 자동 스크롤 없이 창을 줄인 직후 입력란 하단을 누른다.
  await page.touchscreen.tap(rect!.x + rect!.width / 2, rect!.y + rect!.height - 10);
  await expect(goal).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect(goal).toHaveValue("작성 중인 목표!");
});
