import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const width of [640, 1200]) {
  test(`긴 기록의 Escape는 현재 행으로 초점을 돌리고 검색과 페이지를 유지한다 (${width}px)`, async ({ page, browserName }) => {
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await prepare(page);
    await page.setViewportSize({ width, height: 480 });
    test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
      "페이지 조회를 지원하는 데몬에서만 검색과 페이지 이동을 제공한다");
    await page.evaluate(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      client.seedAutomationRules([], Array.from({ length: 116 }, (_, i) => ({
        rule_id: "rule", name: "검토", event_id: "e-" + i, at_ms: 5000 - i, change: "fired",
        text: i === 115 ? "other" : "build " + i + "\n" + "line\n".repeat(65),
      })));
    });
    await page.locator(".automation-button").click();
    const panel = page.locator(".automation-history-disclosure");
    await panel.locator(":scope > summary").press("Enter");
    const search = panel.getByRole("searchbox");
    await search.fill("build");
    await expect(panel).toContainText("115건 일치");
    await panel.getByRole("button", { name: "다음 페이지" }).press("Enter");
    const rows = panel.locator(".automation-history-row");
    const row = rows.nth(10);
    await expect(row.locator("code")).toContainText("build 60");
    const summary = row.locator("summary");
    await summary.scrollIntoViewIfNeeded();
    await summary.press("Enter");
    await expect(row.locator("dl")).toBeVisible();
    const top = await summary.evaluate(el => el.getBoundingClientRect().top);
    await page.keyboard.press("Escape");
    await expect(row.locator("dl")).toHaveCount(0);
    await expect(summary).toBeFocused();
    expect(await summary.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);

    await page.keyboard.press("Space");
    const copy = row.getByRole("button", { name: /^결과 복사/ });
    await expect(copy).toBeVisible();
    await page.keyboard.press(tab);
    await expect(copy).toBeFocused();
    await expect(summary).not.toBeInViewport();
    await page.keyboard.down("Escape");
    await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await expect(row.locator("dl")).toHaveCount(0);
    await expect(summary).toBeFocused();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#automation-title")).toBeInViewport();
    await expect(search).toHaveValue("build");
    await expect(panel).toContainText("51–100건 표시");
    await page.keyboard.press(tab);
    await expect(rows.nth(11).locator("summary")).toBeFocused();
  });
}
