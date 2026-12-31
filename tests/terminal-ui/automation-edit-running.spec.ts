import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

test("작성 중 다른 탭에서 AI 규칙을 바꾸면 이전 목표와 대상으로 실행하지 않는다", async ({ page, context }) => {
  await page.clock.install();
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const daemon = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const [a, b] = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!);
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "sessions", session_ids: [a, b] }, trigger: { kind: "idle", quiet_ms: 300_000 },
      // CLI를 가리지 않는 AI 규칙은 폼이 보호 모드로 저장한다 — 편집한 뒤에도 바로 보내는 규칙이도록 AI CLI만 겨눈다.
      agents: [], text: "", writer: { goal: "기존 목표" }, submit: true, pause_on_user_input: true,
    } });
    const calls: string[] = [];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      calls.push(params.action ?? "edit");
      if (params.action === "fire_now" && calls.length === 1) {
        // 첫 터미널은 작성 중이고 두 번째 터미널은 여전히 전송 가능하다.
        Object.assign(rule.targets[0], { in_flight: true, reason_code: "ai-writing" });
        rule.targets[0].manual_fire = params.request_id ? {
          request_id: params.request_id, target_count: 1, status: "pending",
        } : undefined;
        client.seedAutomationRules([rule]);
        return structuredClone(rule);
      }
      return update(params);
    };
    return {
      list: () => client.automationList(),
      update: (params: AutomationUpdateParams) => client.automationUpdate(params),
      async read() {
        const { rules: [current] } = await client.automationList();
        return { calls, goal: current.spec.writer?.goal, fires: current.targets.map(target => target.fires) };
      },
    };
  });

  // 두 탭은 별도 웹뷰와 상태 저장소를 쓰고 같은 모의 데몬에 조회·실행을 요청한다.
  const other = await context.newPage();
  await prepare(other);
  await other.exposeFunction("sharedList", () => daemon.evaluate(d => d.list()));
  await other.exposeFunction("sharedUpdate", (params: AutomationUpdateParams) =>
    daemon.evaluate((d, request) => d.update(request), params));
  await other.evaluate(() => {
    const bridge = window as unknown as {
      sharedList: MockDaemonClient["automationList"];
      sharedUpdate: MockDaemonClient["automationUpdate"];
    };
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.automationList = () => bridge.sharedList();
    client.automationUpdate = params => bridge.sharedUpdate(params);
  });
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  const read = () => daemon.evaluate(d => d.read());
  await other.locator(".automation-button").click();
  const card = other.locator(".automation-rule");
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  await send.press("Enter");
  await expect(card).toContainText("AI가 다음 지시를 쓰는 중");
  await expect(send).toBeEnabled();

  await page.locator(".automation-button").click();
  await expandRuleCard(page);
  await page.getByRole("button", { name: "편집 · 검토" }).click();
  await page.locator("#automation-goal").fill("새 목표");
  await page.locator(".automation-picker-item input").last().uncheck();
  // 실행 탭의 재조회 응답을 늦춰 이전 설정으로 다시 보낼 수 없는지 확인한다.
  const release = await other.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const list = client.automationList.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationList = async () => { await gate; return list(); };
    return release;
  });
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator("#automation-goal")).toHaveCount(0);
  await expect.poll(read).toEqual({ calls: ["fire_now", "edit"], goal: "새 목표", fires: [0] });
  await expect(send).toBeDisabled();
  await send.evaluate(button => (button as HTMLButtonElement).click());
  await release.evaluate(unblock => unblock());
  await expect(card).toContainText("새 목표");
  await expect(card).not.toContainText("AI가 다음 지시를 쓰는 중");
  await expect(card.locator(".automation-target")).toHaveCount(1);
  await expect(send).toBeEnabled();
  expect(await read()).toEqual({ calls: ["fire_now", "edit"], goal: "새 목표", fires: [0] });

  await send.press("Enter");
  await expect.poll(read).toEqual({ calls: ["fire_now", "edit", "fire_now"], goal: "새 목표", fires: [1] });
});
