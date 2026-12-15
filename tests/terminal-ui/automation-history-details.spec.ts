import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const { timezoneId, earlier, later } of [
  {
    timezoneId: "America/New_York",
    earlier: { utc: "2026-11-01T05:30:00.000Z", local: "2026. 11. 1. 오전 1:30:00 GMT-04:00" },
    later: { utc: "2026-11-01T06:30:00.000Z", local: "2026. 11. 1. 오전 1:30:00 GMT-05:00" },
  },
  {
    timezoneId: "Asia/Seoul",
    earlier: { utc: "2026-10-31T14:59:59.000Z", local: "2026. 10. 31. 오후 11:59:59 GMT+09:00" },
    later: { utc: "2026-10-31T15:00:00.000Z", local: "2026. 11. 1. 오전 12:00:00 GMT+09:00" },
  },
]) {
  test.describe(timezoneId, () => {
    test.use({ timezoneId });

    test("최근 기록을 다시 조회해도 현지 시각과 시차가 제안별 이력 및 UTC 원본과 일치한다", async ({ page }) => {
      await prepare(page);
      const reads = await page.evaluateHandle(({ approval, sent }) => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        const common = { rule_id: "build", session_id: "target", audit: { proposal_id: "p1", trigger: "manual", submit: true } };
        client.seedAutomationRules([], [
          { ...common, change: "fired", event_id: "sent", at_ms: Date.parse(sent) },
          { ...common, change: "updated", reason_code: "approved", event_id: "approval", at_ms: Date.parse(approval) },
        ]);
        const read = client.automationHistoryQuery.bind(client);
        let count = 0;
        client.automationHistoryQuery = query => { if (!query.proposal_id) count++; return read(query); };
        return () => count;
      }, { approval: earlier.utc, sent: later.utc });
      await page.locator(".automation-button").click();
      const panel = page.locator(".automation-history-disclosure");
      await panel.locator(":scope > summary").press("Enter");
      const rows = panel.locator(".automation-history-row");
      const times = rows.locator(".automation-history-time");
      await expect(times).toHaveText([later.local, earlier.local]);
      const before = await reads.evaluate(count => count());
      await panel.getByRole("button", { name: "기록 다시 조회" }).click();
      await expect.poll(() => reads.evaluate(count => count())).toBeGreaterThan(before);
      await expect(times).toHaveText([later.local, earlier.local]);

      const latest = rows.first();
      await latest.locator(".automation-collapse-toggle").click();
      await latest.locator("summary").press("Enter");
      await expect(latest.locator("dl time")).toHaveText(later.utc);
      const steps = latest.locator("ol time");
      await expect(steps).toHaveText([earlier.local, later.local]);
      await expect(steps.first()).toHaveAttribute("datetime", earlier.utc);
      await expect(steps.last()).toHaveAttribute("datetime", later.utc);
    });
  });
}

test("오래된순에서도 상세 조회 대기·실패·복구 중 승인 이후의 전송 결과와 순서를 유지한다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
    "페이지 조회를 지원하는 데몬에서만 시간순 정렬을 제공한다");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const common = {
      rule_id: "rule", session_id: "terminal", name: "검토",
      audit: { proposal_id: "p1", trigger: "manual", submit: true },
    };
    client.seedAutomationRules([], [
      { ...common, change: "fired", event_id: "sent", text: "echo ready", at_ms: 3000 },
      { ...common, change: "updated", reason_code: "approved", event_id: "approval", at_ms: 2000 },
      { ...common, change: "paused", reason_code: "ai-approval", event_id: "request", at_ms: 1000 },
    ]);
    const read = client.automationHistoryQuery.bind(client);
    let fail!: () => void;
    const pending = new Promise<never>((_, reject) => { fail = () => reject(new Error("offline")); });
    let attempts = 0;
    client.automationHistoryQuery = query => query.proposal_id && ++attempts === 1 ? pending : read(query);
    return { fail };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  await expect(rows.first()).toContainText("보냄");
  const approval = rows.nth(1);
  const reason = approval.locator(".automation-history-reason");
  await expect(reason).toContainText("터미널에 입력을 보냈습니다");
  await panel.getByRole("combobox", { name: "시간순" }).selectOption("asc");
  await expect(rows.first()).toContainText("승인 요청");
  const summary = approval.locator("summary");
  await approval.locator(".automation-collapse-toggle").click();
  await summary.press("Enter");
  const steps = approval.getByRole("list", { name: "제안별 처리 이력" }).locator("li");
  const status = approval.locator(".automation-history-text > [role=status]");
  await expect(status).toContainText("불러오는 중");
  await expect(reason).toContainText("터미널에 입력을 보냈습니다");
  await probe.evaluate(p => p.fail());
  await expect(status).toContainText("일부 기록");
  await expect(steps).toHaveText([/승인 요청$/, /승인$/, /보냄$/]);
  await expect(reason).toContainText("터미널에 입력을 보냈습니다");
  await expect(summary).toBeFocused();
  await summary.press("Space");
  // 닫힌 details는 toggle 처리 전에도 접근성 트리에서 숨겨진다. 실제 상세 DOM 제거를 기다린다.
  await expect(approval.locator(".automation-history-text dl")).toHaveCount(0);
  await summary.press("Enter");
  await expect(steps).toHaveCount(3);
  await expect(status).toHaveCount(0);
  await expect(steps).toHaveText([/승인 요청$/, /승인$/, /보냄$/]);
  await expect(reason).toContainText("터미널에 입력을 보냈습니다");
});
