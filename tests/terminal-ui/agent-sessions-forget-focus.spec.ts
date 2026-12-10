import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 에이전트 대화 목록에서 키보드로 "제거"를 누르면 그 행의 단추와 함께 초점이 body로 빠졌다 — Esc가 대화상자에
 * 닿지 않았고, WebKit에서는 Tab이 뒤의 탭 막대로 나갔다. 이제 초점은 다음 행(다 지우면 닫기)에 남는다.
 */
test("에이전트 대화 기록을 키보드로 제거해도 초점이 대화상자에 남고 Esc로 닫힌다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const record = (n: number) => ({
      id: `rec-${n}`, workload_id: `w-${n}`, pty_session_id: `s-${n}`, agent: "claude", agent_session_id: `agent-session-000${n}`,
      cwd: "/work/iyagi", title: `대화 ${n}`, program: "claude", source: "registry", first_seen_at: "2026-12-09T00:00:00Z",
      last_seen_at: `2026-12-09T0${n}:00:00Z`, ended_at: `2026-12-09T0${n}:05:00Z`, end_reason: "workload_exited", active: false,
    });
    (window as unknown as { __mockDaemon: { client: { seedAgentSessions(records: unknown[]): void } } })
      .__mockDaemon.client.seedAgentSessions([record(1), record(2), record(3)]);
  });
  await page.evaluate(() =>
    import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "agent-sessions" })));
  const rows = page.locator(".agent-session-row");
  const remove = (n: number) => page.getByRole("button", { name: `대화 ${n} 기록 제거` });
  await expect(rows).toHaveCount(3);

  await remove(2).focus();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(2);
  await expect(remove(1)).toBeFocused();
  // 마지막 행을 지우면 그 위 행으로.
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await expect(remove(3)).toBeFocused();
  // 다 지우면 닫기로 — Esc가 대화상자에 닿는다.
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".modal").getByRole("button", { name: "닫기" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".modal")).toHaveCount(0);
});
