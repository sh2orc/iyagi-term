import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const [label, file] of [
  ["설정", "app/SettingsPage.tsx"],
  ["자동화", "features/automation/AutomationPagePlainTab.tsx"],
] as const) {
  test(`${label} 화면을 불러오지 못해도 기존 터미널 탭으로 돌아갈 수 있다`, async ({ page }) => {
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toBeVisible();
    const tab = page.getByRole("tab", { selected: true });
    const id = await tab.getAttribute("data-tab-id");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**/src/${file}*`, async route => {
      await gate;
      await route.abort("failed");
    });
    const button = label === "설정"
      ? page.getByRole("button", { name: label, exact: true })
      : page.locator(".automation-button");
    await button.click();
    await expect(live).toBeHidden();
    release();
    await expect(page.getByRole("alert")).toContainText("화면을 불러오지 못했습니다");
    await page.getByRole("button", { name: "터미널로 이동", exact: true }).click();
    await expect(live).toBeVisible();
    await expect(tab).toHaveAttribute("data-tab-id", id!);
  });
}
