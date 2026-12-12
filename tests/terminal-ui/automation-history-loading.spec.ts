import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("검색한 다음 페이지를 다시 조회할 때 빈 결과와 오류를 구분하고 위치와 키보드 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
    "페이지 조회를 지원하는 데몬에서만 검색과 페이지 이동을 제공한다");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], Array.from({ length: 106 }, (_, i) => ({
      rule_id: "r", event_id: "id-" + i, change: "fired", text: "build " + i, at_ms: 3000 - i,
    })));
    const read = client.automationHistoryQuery.bind(client);
    const calls: string[] = [];
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    client.automationHistoryQuery = async query => {
      if (query.before) {
        calls.push(query.before);
        if (calls.length === 1) throw new Error("offline");
        await wait;
      }
      return read(query);
    };
    return { calls, release };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  const search = panel.getByRole("searchbox");
  const empty = panel.locator(".automation-empty");
  const notice = panel.locator(".automation-history-notice");
  const reload = panel.getByRole("button", { name: "기록 다시 조회" });
  await search.fill("no-match");
  await expect(empty).toHaveText("조건에 맞는 기록이 없습니다.");
  await expect(notice).toHaveCount(0);
  await search.fill("build");
  await expect(rows).toHaveCount(50);
  await panel.getByRole("button", { name: "다음 페이지" }).press("Enter");
  await expect(notice).toContainText("이 페이지의 기록을 불러오지 못했습니다");
  await expect(reload).toHaveAccessibleDescription(/같은 페이지/);
  await expect(rows).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await reload.press("Enter");
  await expect(notice).toContainText("불러오는 중");
  await expect(reload).toBeFocused();
  await expect(reload).toBeDisabled();
  await expect(empty).toHaveCount(0);
  await page.keyboard.press("Space");
  await probe.evaluate(p => p.release());
  await expect(rows.first().locator("code")).toHaveText("build 50");
  await expect(panel).toContainText("51–100건 표시");
  await expect(notice).toHaveCount(0);
  await expect(reload).toBeEnabled();
  await expect(reload).toBeFocused();
  await expect(search).toHaveValue("build");
  expect(await probe.evaluate(p => p.calls)).toEqual(["id-49", "id-49"]);
  await panel.getByRole("button", { name: "이전 페이지" }).press("Enter");
  await expect(rows.first().locator("code")).toHaveText("build 0");
});
