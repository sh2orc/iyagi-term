import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("승인 이력은 페이지 경계와 필터를 넘어 같은 제안의 결과를 연결하고 민감한 입력을 가린다", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 640 });
  await page.evaluate(() => {
    const a = {
      rule_id: "deleted-rule", name: "배포", session_id: "session-A", at_ms: 3000,
      audit: { proposal_id: "proposal-a", submit: true, trigger: "manual" },
    };
    const b = { ...a, session_id: "session-B", audit: { ...a.audit, proposal_id: "proposal-b" } };
    const head = { ...b, change: "updated", reason_code: "rejected", event_id: "rejected", text: "비밀번호: hide-me" };
    const first = [head, { ...a, change: "failed", reason_code: "write-failed", detail: "API_KEY=hide-me", event_id: "failed" }];
    const rest = [
      { ...a, change: "updated", reason_code: "approved", event_id: "approved", text: "echo ready" },
      { ...a, change: "paused", reason_code: "ai-approval", event_id: "prompt", at_ms: 1000 },
      { ...b, change: "fired", audit: null, event_id: "sent", at_ms: 500 },
    ];
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => ({ rules: [], history: [head] }),
      automationHistoryPage: async (before?: string) => {
        if (before && before !== "failed") throw new Error("unexpected cursor");
        return before ? { history: rest, pending_save: false } : { history: first, next_before: "failed", pending_save: false };
      },
    });
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  const status = panel.getByRole("combobox", { name: "상태", exact: true });
  const target = panel.getByRole("combobox", { name: "대상 터미널", exact: true });
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText("거절");
  expect(await panel.innerHTML()).not.toContain("hide-me");
  await expect(rows.first().locator("code")).toHaveText("[redacted]");
  await panel.getByRole("combobox", { name: "시간순" }).selectOption("asc");
  await expect(rows.first()).toContainText("보냄");
  await target.selectOption("session-A");
  await expect(rows).toHaveCount(3);
  await status.selectOption("approved");
  await expect(rows).toHaveCount(1);
  await rows.locator("summary").press("Enter");
  await expect(rows).toContainText("proposal-a");
  await expect(rows).toContainText("지금 작성");
  await expect(rows).toContainText("입력 후 Enter");
  await expect(rows.locator("code")).toHaveText("echo ready");
  const steps = rows.getByRole("list", { name: "제안별 처리 이력" }).locator("li");
  await expect(steps).toHaveText([/승인 요청/, /승인/, /실패/]);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await target.selectOption("session-B");
  await expect(rows).toHaveCount(0);
  await status.selectOption("rejected");
  await expect(rows).toHaveCount(1);
  await panel.getByRole("button", { name: "필터 초기화" }).click();
  await expect(rows).toHaveCount(5);
});
