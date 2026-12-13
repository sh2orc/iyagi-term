import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("페이지를 오간 뒤 초기화하면 첫 페이지의 검색 칸부터 키보드 탐색을 이어간다", async ({ page, browserName }) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
    "페이지 조회를 지원하는 데몬에서만 검색과 페이지 이동을 제공한다");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], Array.from({ length: 140 }, (_, i) => ({
      rule_id: "r", session_id: i < 110 ? "session-A" : "session-B",
      event_id: "id-" + i, change: "fired", text: "build " + i, at_ms: 3000 - i,
    })));
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const target = panel.getByRole("combobox", { name: "대상 터미널" });
  const next = panel.getByRole("button", { name: "다음 페이지" });
  const prev = panel.getByRole("button", { name: "이전 페이지" });
  const reset = panel.getByRole("button", { name: "필터 초기화" });
  const search = panel.getByRole("searchbox");
  const first = panel.locator(".automation-history-row").first().locator("code");
  await target.selectOption("session-A");
  await expect(panel).toContainText("110건 일치");
  await next.press("Enter");
  await expect(first).toHaveText("build 50");
  await expect(next).toBeFocused();
  await page.keyboard.press("Space");
  await expect(first).toHaveText("build 100");
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await expect(prev).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toHaveText("build 50");
  await expect(prev).toBeFocused();

  await reset.press("Enter");
  await expect(first).toHaveText("build 0");
  await expect(target).toHaveValue("");
  await expect(prev).toBeDisabled();
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(tab);
  await expect(panel.getByRole("combobox", { name: "상태", exact: true })).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await page.keyboard.type("missing");
  await expect(panel.locator(".automation-empty")).toBeVisible();
  await reset.press("Space");
  await expect(first).toHaveText("build 0");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();

  await target.selectOption("session-A");
  await expect(panel).toContainText("110건 일치");
  await reset.tap();
  await expect(panel).toContainText("140건 일치");
  await expect(search).not.toBeFocused();
});
