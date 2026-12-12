import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("두 번째 페이지에서 검색이 실패해도 실제 규칙과 대상이 선택된 채 검색을 고칠 수 있다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
    "페이지 조회를 지원하는 데몬에서만 검색과 페이지 이동을 제공한다");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], Array.from({ length: 140 }, (_, i) => ({
      rule_id: i < 120 ? "r1" : "r2", name: i < 120 ? "검토" : "요약",
      session_id: i < 110 ? "session-A" : "session-B", change: "fired",
      event_id: "id-" + i, text: "build " + i, at_ms: 3000 - i,
    })));
    const read = client.automationHistoryQuery.bind(client);
    const searches: string[][] = [];
    client.automationHistoryQuery = async query => {
      if (query.search) {
        searches.push([query.search, query.rule_id ?? "", query.session_id ?? "", query.before ?? ""]);
        if (query.search === "offline") throw new Error("offline");
      }
      return read(query);
    };
    return searches;
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rule = panel.getByRole("combobox", { name: "규칙으로 거르기" });
  const target = panel.getByRole("combobox", { name: "대상 터미널" });
  const search = panel.getByRole("searchbox");
  const rows = panel.locator(".automation-history-row");
  await rule.selectOption("r1");
  await expect(panel).toContainText("120건 일치");
  await target.selectOption("session-A");
  await expect(panel).toContainText("110건 일치");
  await panel.getByRole("button", { name: "다음 페이지" }).press("Enter");
  await expect(rows.first().locator("code")).toHaveText("build 50");
  await search.fill("offline");
  await expect(panel.locator(".automation-history-notice")).toContainText("불러오지 못했습니다");
  await expect(rows).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(rule).toHaveValue("r1");
  await expect(rule.locator("option:checked")).toHaveText("검토");
  await expect(target).toHaveValue("session-A");
  await expect(target.locator("option")).toHaveCount(3);
  await search.fill("build 1");
  await expect(panel).toContainText("21건 일치");
  await expect(rows.first().locator("code")).toHaveText("build 1");
  await expect(search).toBeFocused();
  await expect(panel.getByRole("button", { name: "이전 페이지" })).toBeDisabled();
  expect(await probe.jsonValue()).toEqual([
    ["offline", "r1", "session-A", ""], ["build 1", "r1", "session-A", ""],
  ]);
  await search.press("Escape");
  await expect(panel).toContainText("110건 일치");
  await expect(search).toBeFocused();
  await expect(rule).toHaveValue("r1");
  await expect(target).toHaveValue("session-A");
});
