import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { prepare } from "../mission-ui/helpers";

test("실패 기록에서 재실행해도 같은 규칙의 다른 터미널이나 과거 입력은 실행하지 않는다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
    } });
    const target = rule.targets[0];
    Object.assign(target, { reason_code: "ai-error", detail: "timeout" });
    const event = {
      rule_id: rule.rule_id, session_id: target.session_id, name: rule.spec.name, change: "failed" as const,
      reason_code: "ai-error", detail: "timeout", text: "최근 입력", event_id: "new", at_ms: Date.now(),
    };
    client.seedAutomationRules([rule], [event, { ...event, text: "과거 입력", event_id: "old", at_ms: event.at_ms - 1000 }]);
    const calls: AutomationUpdateParams[] = [];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = params => { calls.push(params); return update(params); };
    const writes: string[] = [];
    for (const method of ["automationCreate", "sessionInput", "scheduleCreate"] satisfies (keyof MockDaemonClient)[]) {
      Object.assign(client, { [method]: async () => { writes.push(method); throw new Error(method); } });
    }
    return { calls, writes, ruleId: rule.rule_id, sessionId: target.session_id };
  });
  await page.setViewportSize({ width: 640, height: 480 });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator("#automation-goal").fill("작성 중인 새 규칙");
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const search = panel.getByRole("searchbox");
  const rows = panel.locator(".automation-history-row");
  const retry = panel.getByRole("button", { name: /^이 터미널에서 재실행/ });
  await search.fill("과거 입력");
  await expect(rows.locator("code")).toHaveText(["과거 입력"]);
  await expect(rows.locator("summary")).toBeVisible();
  await rows.locator("summary").press("Enter");
  await expect(rows).not.toHaveClass(/collapsed/);
  await expect(rows.locator("details")).toHaveJSProperty("open", true);
  await expect(rows.locator("dl")).toBeVisible();
  await expect(retry).toHaveCount(0);
  await search.fill("최근 입력");
  await expect(rows.locator("code")).toHaveText(["최근 입력"]);
  const summary = rows.locator("summary");
  await summary.press("Enter");
  await retry.press("Enter");
  const dialog = page.getByRole("dialog", { name: /에서만 다시 시도할까요/ });
  await expect(dialog).toContainText("보호 모드");
  await expect(dialog).toContainText("과거 입력은 다시 보내지 않습니다");
  await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(retry).toBeFocused();
  expect(await probe.evaluate(data => data.calls)).toEqual([]);
  await retry.click();
  await dialog.getByRole("button", { name: "이 터미널만 재실행" }).press("Enter");
  await expect(summary).toBeFocused();
  await expect(retry).toHaveCount(0);
  await expect(page.locator(".automation-phase").first()).toHaveAccessibleName(/AI가 다음 지시를 쓰는 중/);
  await expect(page.locator(".automation-phase").nth(1)).toHaveText("감시 중");
  await expect(page.locator("[data-pending-review]")).toHaveCount(0);
  await expect(page.locator("#automation-goal")).toHaveValue("작성 중인 새 규칙");
  await expect(search).toHaveValue("최근 입력");
  const { calls, writes, ruleId, sessionId } = await probe.jsonValue();
  expect(calls).toEqual([{ rule_id: ruleId, action: "retry_target", session_id: sessionId }]);
  expect(writes).toEqual([]);
});
