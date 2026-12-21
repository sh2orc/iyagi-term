import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// macOS WebKit의 기본 Tab은 tabindex 없는 단추를 지나쳐, 배치 편집에서 이름 변경·열기·삭제·순서·새 그룹 단추가
// Option+Tab으로만 닿았다. LayoutEditorPage가 화면 전체에 tabindex="0"을 적는다(keepTabStops).
test("배치 편집: plain Tab이 나중에 만든 그룹까지 모든 조작에 차례로 멈춘다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState().setPage("layout"))`);
  const heading = page.locator("#layout-editor-title");
  await expect(heading).toBeFocused();
  await page.locator(".layout-group-new").press("Enter");
  await page.locator(".layout-group-title-input").press("Enter");
  await expect(page.locator(".layout-group-rename")).toHaveCount(2);

  const controls = page.locator("main.layout-editor-page").locator("button:enabled:visible, input:visible, [role=button]:visible");
  const count = await controls.count();
  expect(count).toBeGreaterThan(10);
  await heading.focus();
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Tab");
    await expect(controls.nth(i)).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  await expect(controls.nth(count - 2)).toBeFocused();
});
