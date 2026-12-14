import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const change of ["inFlight", "closed"] as const) {
  test(`재실행 확인 중 대상이 바뀌면 같은 기록으로 키보드 초점을 돌린다 (${change})`, async ({ page, browserName }) => {
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    const probe = await page.evaluateHandle(async () => {
      const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
      const client = window.__mockDaemon!.client;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const rule = await client.automationCreate({ spec: {
        name: "변경 검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
      } });
      const target = rule.targets[0];
      target.reason_code = "ai-error";
      const history = [{
        rule_id: rule.rule_id, session_id: target.session_id, event_id: "failure", at_ms: Date.now(),
        change: "failed" as const, reason_code: target.reason_code, text: "검토 결과\n".repeat(60),
      }];
      const writes: string[] = [];
      Object.assign(client, {
        automationList: async () => structuredClone({ rules: [rule], history }),
        automationHistoryPage: async () => ({ history, pending_save: false }),
        automationUpdate: async () => { writes.push("retry"); return rule; },
      });
      // 첫 실패를 이벤트로도 전달해 종료 시 누락된 알림으로 다시 표시되지 않게 한다.
      (client as unknown as { emit(event: unknown): void }).emit({ kind: "automation.changed", payload: history[0] });
      return {
        writes,
        async invalidate(reason: "inFlight" | "closed") {
          if (reason === "closed") client.killSession(target.session_id);
          else {
            target.in_flight = true;
            await useAutomationStore.getState().refresh(client);
          }
        },
      };
    });
    await page.setViewportSize({ width: 640, height: 480 });
    await page.locator(".automation-button").press("Enter");
    const panel = page.locator(".automation-history-disclosure");
    await panel.locator(":scope > summary").press("Enter");
    await panel.locator(".automation-history-row .automation-collapse-toggle").click();
    const summary = panel.locator(".automation-history-row summary");
    await summary.press("Enter");
    const retry = panel.getByRole("button", { name: /^이 터미널에서 재실행/ });
    const dialog = page.getByRole("dialog", { name: /에서만 다시 시도할까요/ });
    const cancel = dialog.getByRole("button", { name: "취소" });
    const confirm = dialog.getByRole("button", { name: "이 터미널만 재실행" });
    await retry.press("Enter");
    await expect(dialog).toHaveAccessibleDescription(/변경 검토.*과거 입력은 다시 보내지 않습니다/);
    await expect(cancel).toBeFocused();
    await page.keyboard.press(tab);
    await expect(confirm).toBeFocused();
    await page.keyboard.press(`Shift+${tab}`);
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel.locator("dialog.automation-history-edit")).toHaveCount(0);
    await expect(retry).toBeFocused();

    await page.keyboard.press("Space");
    await expect(cancel).toBeFocused();
    await page.keyboard.press(tab);
    await expect(confirm).toBeFocused();
    await probe.evaluate((p, reason) => p.invalidate(reason), change);
    await expect(dialog).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(summary).toBeFocused();
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.toast[role="status"]')).toContainText("터미널의 상태가 바뀌었습니다");
    await page.keyboard.press(tab);
    await expect(panel.getByRole("button", { name: /^결과 복사/ })).toBeFocused();
    expect(await probe.evaluate(p => p.writes)).toEqual([]);
  });
}
