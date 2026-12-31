/**
 * 터미널이 끝난 뒤의 자동 입력 — 끝난 터미널에는 보내지 않고, 작성 중이던 AI 입력은 보내지 않은 채 중단을 알린다.
 * 모의 데몬이 실제 데몬처럼 대상을 닫아야(`mockAutomationExit.ts`) 화면이 이 경로를 탄다.
 */
import { expect, test, type Page } from "@playwright/test";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/** 한 탭에 터미널 둘을 띄우고 그 둘을 대상으로 하는 규칙을 심는다. 첫 터미널의 대상 상태는 `first`를 덧붙인다. */
async function openRule(page: Page, spec: Record<string, unknown>, first: Record<string, unknown> = {}) {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    const { currentPlatform } = await import(path) as typeof import("../../src/features/terminal/shortcuts");
    return currentPlatform() === "darwin";
  });
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const gate = await page.evaluateHandle(async ({ spec, first }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path) as typeof import("../../src/store/workbenchStore");
    const ids = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    client.seedAutomationRules([{
      rule_id: "exit-rule", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
      spec: {
        name: "종료 확인", target: { kind: "sessions", session_ids: ids }, agents: [],
        trigger: { kind: "every", interval_ms: 60_000 }, text: "make test", submit: true, stop_phrase: null, max_fires: null, ...spec,
      },
      targets: ids.map((session_id, i) => ({ session_id, phase: "watching", fires: 0, ...(i === 0 ? first : {}) })),
    } as unknown as AutomationRule]);
    return {
      client,
      // 종료 코드 1이면 끝난 터미널이 제자리에 남는다.
      end: () => client.killSession(ids[0], 1),
      retry: () => client.automationUpdate({ rule_id: "exit-rule", action: "retry_target", session_id: ids[0] }),
      targets: async () => (await client.automationList()).rules[0].targets.map(target =>
        [target.phase, target.fires, target.reason_code ?? null, target.pending_text ?? null, target.in_flight ?? null]),
    };
  }, { spec, first });
  await page.locator(".automation-button").click();
  const rows = page.locator(".automation-rule .automation-target");
  await expect(rows).toHaveCount(2);
  return { gate, rows };
}

test("끝난 터미널에는 지금 보내기가 가지 않는다 — 그 대상은 '끝'으로 닫히고 남은 터미널만 받는다", async ({ page }) => {
  const { gate, rows } = await openRule(page, {});
  await expect(rows.nth(0)).toContainText("감시 중");
  await gate.evaluate(g => g.end());
  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect(rows.nth(1)).toContainText("감시 중");

  await page.locator(".automation-rule").getByRole("button", { name: /^지금 보내기/ }).click();
  await expect(rows.nth(1)).toContainText("1회");
  await expect(rows.nth(0)).toContainText("끝 · 터미널이 끝났습니다");
  await expect(rows.nth(0)).toContainText("0회");
  expect(await gate.evaluate(g => g.targets())).toEqual([
    ["done", 0, "session-exited", null, null],
    ["watching", 1, null, null, null],
  ]);
});

test("AI가 입력을 작성하던 터미널이 끝나면 보내지 않고 중단을 알린다", async ({ page }) => {
  const { gate, rows } = await openRule(page, { text: "", writer: { goal: "검토" } }, { reason_code: "ai-error" });
  await gate.evaluate(async g => {
    await g.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await g.retry();
  });
  expect((await gate.evaluate(g => g.targets()))[0]).toEqual(["watching", 0, "ai-writing", null, true]);

  await gate.evaluate(g => g.end());
  const stopped = "대상 터미널이 종료되어 AI 작성을 중단했습니다";
  // 알림은 어느 터미널의 입력이 중단됐는지 이름으로 알린다.
  await expect(page.locator(".toast")).toContainText(`종료 확인 · 탭 1 · zsh #1 · ${stopped}`);
  await expect(rows.nth(0)).toContainText(`끝 · ${stopped}`);
  // 초안도 전송도 남지 않는다 — 다른 터미널은 그대로다.
  await expect(page.locator(".automation-review-text")).toHaveCount(0);
  expect(await gate.evaluate(g => g.targets())).toEqual([
    ["done", 0, "ai-session-ended", null, null],
    ["watching", 0, null, null, null],
  ]);
});
