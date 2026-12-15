import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test.use({ timezoneId: "America/New_York" });

test("서머타임 종료로 1시 30분이 반복돼도 +1시간 예약은 한 시간 뒤에 등록한다", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-11-01T01:30:00-04:00"));
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".automation-button").click();
  await page.locator('label:has(input[name="automation-trigger"][value="once"])').click();
  await page.locator("#automation-text").fill("echo scheduled");
  await page.locator("#automation-once ~ .automation-presets").getByText("+1시간", { exact: true }).click();
  await expect(page.locator("#automation-once")).toHaveValue("2026-11-01T01:30");
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-once-row")).toContainText("echo scheduled");
  const times = await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    return (await client.scheduleList()).map(item => item.fire_at_ms);
  });
  expect(times).toEqual([Date.parse("2026-11-01T01:30:00-05:00")]);
});
