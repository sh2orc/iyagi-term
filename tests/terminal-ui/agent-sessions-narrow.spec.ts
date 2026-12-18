import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("640px과 390px에서 긴 경로 옆의 짧은 대화 제목과 이어서 열기·제거 버튼이 잘리지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const now = new Date().toISOString();
    (window.__mockDaemon!.client as MockDaemonClient).seedAgentSessions([{
      id: "rec-1", workload_id: "w-1", pty_session_id: "s-1", agent: "claude",
      agent_session_id: "agent-session-0001", cwd: "/work/" + "project-directory/".repeat(6), title: "배포 검토",
      program: "claude", source: "registry", first_seen_at: now, last_seen_at: now,
      ended_at: now, end_reason: "workload_exited", active: false,
    }]);
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openModal({ kind: "agent-sessions" });
  });
  const row = page.locator(".agent-session-row");
  await expect(row).toBeVisible();
  const title = row.locator(".agent-session-label");
  await expect(title).toHaveText("배포 검토");
  for (const viewport of [{ width: 640, height: 720 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const widths = await title.evaluate(el => ({ visible: el.clientWidth, full: el.scrollWidth }));
    expect(widths.visible).toBeGreaterThanOrEqual(widths.full);
    expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(row.locator(".primary")).toBeInViewport({ ratio: 1 });
    await expect(row.locator(".agent-session-forget")).toBeInViewport({ ratio: 1 });
  }
});
