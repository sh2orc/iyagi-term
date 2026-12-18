import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// AI 자동 입력도 직접 입력과 같은 시각 기록을 갱신해 user-input 해제 사유가 된다.
for (const [language, reason] of [
  ["ko", "연결 오류 이후 터미널 입력이 감지됐습니다"],
  ["en", "terminal input was detected after the connection error"],
] as const) {
  test(`복구 알림 해제 사유에서 터미널 입력을 직접 입력으로 단정하지 않는다 (${language})`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.locator(".automation-button").click();
    await expect(page.locator("main.automation-page")).toBeVisible();
    await page.evaluate(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
      const client = window.__mockDaemon!.client as unknown as { emit(event: unknown): void };
      client.emit({
        kind: "auto_continue.changed",
        payload: { session_id: "s", workload_id: "w", state: "disarmed", reason: "user-input", at_ms: Date.now() },
      });
    }, language);
    await expect(page.locator(".toast")).toContainText(reason, { timeout: 1500 });
  });
}
