import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("검토한 AI 입력 적용 후 긴 규칙명 뒤의 대상 터미널도 화면에 표시한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 720 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const apply = await page.evaluateHandle(async () => {
    const workbenchPath = "/src/store/workbenchStore.ts";
    const automationPath = "/src/features/automation/automationStore.ts";
    const workbench = (await import(workbenchPath)).useWorkbenchStore.getState();
    const store = (await import(automationPath)).useAutomationStore;
    const session_id = workbench.panes[workbench.focusedLeafId].sessionId;
    const target = { session_id, phase: "paused", fires: 1, reason_code: "cli-draft" };
    const rule = {
      rule_id: "build", rule_revision: "1", status: "paused", created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "PRODUCTION-RELEASE-VERIFICATION-AND-INTEGRATION-TESTS-FOR-BACKEND-SERVICES",
        target: { kind: "sessions", session_ids: [session_id] }, writer: { goal: "verify" },
        trigger: { kind: "idle", quiet_ms: 300000 }, text: "", submit: false, pause_on_user_input: true },
      targets: [target],
    };
    const client = window.__mockDaemon!.client;
    Object.assign(client, { automationList: async () => structuredClone({ rules: [rule], history: [] }) });
    await store.getState().refresh(client);
    workbench.setPage("automation");
    return async () => {
      Object.assign(target, { reason_code: "ai-draft-applied", last_pty_submitted: false });
      await store.getState().refresh(client);
    };
  });
  await expect(page.locator(".automation-page")).toBeVisible();
  await apply.evaluate(run => run());
  const row = page.locator(".automation-delivery-row");
  await expect(row).toContainText("Enter 미전송");
  const label = row.locator("span[title]");
  await expect(label).toHaveText(/BACKEND-SERVICES · .+/);
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await row.getByRole("button", { name: /^터미널 보기/ }).press("Enter");
  await expect(page.locator(".pane-body[data-phase=live]").first()).toBeVisible();
});
