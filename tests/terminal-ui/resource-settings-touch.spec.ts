import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("좁은 자원 관리 화면에서 켬·끔 문구와 주변 여백을 탭해 설정을 바꾼다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("resources");
  });
  await expect(page.locator(".settings-page")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });

  for (const [id, name] of [
    ["resourceAutoSuspend", "자동 일시정지"],
    ["resourceAutoResume", "자동 재개"],
    ["resourceAutoYield", "CPU 압력 시 자동 양보"],
  ]) {
    const row = page.locator(`[data-setting-id="${id}"]`);
    const checkbox = row.getByRole("checkbox");
    await expect(checkbox).toBeEnabled();
    await expect(checkbox).toHaveAccessibleName(name);
    const initial = await checkbox.isChecked();
    await row.locator(".setting-toggle-state").tap();
    await expect(checkbox).toBeChecked({ checked: !initial, timeout: 2000 });
    const toggle = row.locator(".setting-toggle");
    const size = await toggle.boundingBox();
    expect(size!.height).toBeGreaterThanOrEqual(44);
    expect(size!.width).toBeGreaterThanOrEqual(44);
    await toggle.tap({ position: { x: 5, y: 5 } });
    await expect(checkbox).toBeChecked({ checked: initial });
  }
});

test("320px 자원 관리에서 전체 복원 후 첫 설정으로 돌아가 키보드 탐색을 계속한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const nav = page.locator(".settings-nav");
  await expect(nav).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await nav.getByRole("button", { name: /^자원 관리/ }).press("Enter");

  const panel = page.locator(".settings-panel:visible");
  const first = panel.getByRole("checkbox", { name: "자동 일시정지" });
  const reset = panel.getByRole("button", { name: "모두 기본값으로", exact: true });
  await expect(first).toBeEnabled();
  const initial = await first.isChecked();
  await first.press("Space");
  await expect(reset).toBeEnabled();
  await reset.press("Enter");
  await expect(first).toBeChecked({ checked: initial });
  await expect(reset).toBeDisabled();
  await expect(first).toBeFocused({ timeout: 1500 });
  await expect(first).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("spinbutton").first()).toBeFocused();
});
