import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 tabindex 없는 단추·체크 상자를 지나쳐
// 설정 본문의 켜기/끄기 체크 상자가 Option+Tab으로만 닿았다. SettingsPage가 본문에 tabindex="0"을 적는다
// (keepTabStops, src/app/plainTabStops.ts). Chromium은 원래 닿는다 — 두 엔진에서 같은 줄을 밟는다.

async function openTerminalSettings(page: Page) {
  await prepare(page);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState().openSettings("terminal"))`);
  await expect(page.locator('[data-setting-id="scrollback"] input[type=number]')).toBeVisible();
}

test("설정 › 터미널: 입력 칸 다음 plain Tab이 체크 상자에 차례로 멈추고 Shift+Tab으로 돌아온다", async ({ page }) => {
  await openTerminalSettings(page);
  await page.locator('[data-setting-id="scrollback"] input[type=number]').focus();
  await page.keyboard.press("Tab");
  await expect(page.locator('[data-setting-id="osc52"] input[type=checkbox]')).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator('[data-setting-id="copyOnSelect"] input[type=checkbox]')).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator('[data-setting-id="osc52"] input[type=checkbox]')).toBeFocused();
});

test("설정 › 터미널: 기본 셸 선택란 다음 plain Tab이 '기본값으로' 단추에 멈춘다", async ({ page }) => {
  await openTerminalSettings(page);
  const shell = page.locator('[data-setting-id="defaultShell"] select');
  await shell.focus();
  await page.keyboard.press("Tab");
  await expect(page.locator('[data-setting-id="defaultShell"] button.setting-reset')).toBeFocused();
});
