import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("겹친 규칙의 보류는 목록 순서가 아닌 같은 터미널의 처리 상태를 따르고 기록에는 미전송을 표시한다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const [a, b] = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const make = (name: string, ids: string[]) => client.automationCreate({ spec: {
      name, target: { kind: "sessions", session_ids: ids }, agents: null, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: name }, submit: true, pause_on_user_input: true,
    } });
    const first = await make("기존 작업", [a, b]);
    const second = await make("새 작업", [a]);
    const history = [{
      rule_id: first.rule_id, session_id: a, change: "held" as const, reason_code: "cooldown", at_ms: 1000, event_id: "held",
    }];
    const list = client.automationList.bind(client);
    Object.assign(client, {
      automationList: async () => ({ rules: (await list()).rules, history }),
      automationHistoryPage: async () => ({ history, pending_save: false }),
    });
    const updates: string[] = [];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = params => { updates.push(params.rule_id); return update(params); };
    const refresh = async (owner: "first" | "second" | "none") => {
      const [active, held] = owner === "first" ? [first, second] : [second, first];
      Object.assign(active.targets[0], {
        phase: "watching", reason_code: owner === "none" ? null : "ai-writing", in_flight: owner !== "none",
      });
      Object.assign(held.targets[0], { phase: "held", reason_code: "cooldown", in_flight: false });
      first.targets[1].fires = 1;
      client.seedAutomationRules([first, second]);
      await useAutomationStore.getState().refresh(client);
    };
    await refresh("first");
    return { refresh, updates };
  });

  await page.setViewportSize({ width: 680, height: 560 });
  await page.locator(".automation-button").click();
  const held = page.locator(".automation-target.phase-held .automation-phase");
  await expect(held).toContainText("‘기존 작업’");
  await expect(held).toContainText("이번 입력은 보내지 않았습니다");
  await probe.evaluate(p => p.refresh("second"));
  await expect(held).toContainText("‘새 작업’");
  await expect(held).not.toContainText("기존 작업");
  expect(await held.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
  const other = page.locator(".automation-rule").filter({ hasText: "기존 작업" }).locator(".automation-target").nth(1);
  await expect(other).toContainText("1회");
  await expect(other).not.toContainText("보류");
  await page.locator(".automation-history-disclosure > summary").click();
  const history = page.locator(".automation-history-row.change-held");
  await expect(history).toContainText("이번 입력은 보내지 않았습니다");
  await expect(history).not.toContainText("새 작업");
  await probe.evaluate(p => p.refresh("none"));
  await expect(held).not.toContainText("새 작업");
  await expect(held).toContainText("전송 직후");
  expect(await probe.evaluate(p => p.updates)).toEqual([]);
});
