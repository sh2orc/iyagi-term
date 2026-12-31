import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

for (const delay of ["저장 응답", "탭 알림"]) {
  test(delay === "탭 알림"
    ? "비보호 AI 규칙은 저장 직후 탭 알림 전에 눌러도 저장된 최신 목표로 한 번 전송한다"
    : "AI 규칙 저장 응답 전에 누른 전송은 새 목표에 적용되지 않는다", async ({ page, context }) => {
    await page.clock.install();
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    const daemon = await page.evaluateHandle(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        // CLI를 가리지 않는 AI 규칙은 폼이 보호 모드로 저장한다 — 편집한 뒤에도 바로 보내는 규칙이도록 AI CLI만 겨눈다.
        agents: [], text: "", writer: { goal: "기존 목표" }, submit: true, pause_on_user_input: true,
      } });
      const update = client.automationUpdate.bind(client);
      let release!: () => void;
      const reply = new Promise<void>(resolve => { release = resolve; });
      const calls: string[] = [];
      client.automationUpdate = async params => {
        const saved = await update(params);
        calls.push(params.action ?? "edit");
        if (params.spec) await reply;
        return saved;
      };
      return {
        release,
        list: () => client.automationList(),
        update: (params: AutomationUpdateParams) => client.automationUpdate(params),
        async read() {
          const { rules: [current] } = await client.automationList();
          return { calls, goal: current.spec.writer?.goal, fires: current.targets[0].fires };
        },
      };
    });

    const runner = await context.newPage();
    // 실행 탭에 변경 알림이나 주기 조회가 도착하기 전의 화면을 유지한다.
    if (delay === "탭 알림") {
      await runner.addInitScript(() => Object.defineProperty(window, "BroadcastChannel", { value: undefined }));
    }
    await prepare(runner);
    await runner.exposeFunction("sharedList", () => daemon.evaluate(d => d.list()));
    await runner.exposeFunction("sharedUpdate", (params: AutomationUpdateParams) =>
      daemon.evaluate((d, request) => d.update(request), params));
    await runner.evaluate(() => {
      const bridge = window as unknown as {
        sharedList: MockDaemonClient["automationList"];
        sharedUpdate: MockDaemonClient["automationUpdate"];
      };
      const client = window.__mockDaemon!.client as MockDaemonClient;
      client.automationList = () => bridge.sharedList();
      client.automationUpdate = params => bridge.sharedUpdate(params);
    });
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    await runner.locator(".automation-button").click();
    const card = runner.locator(".automation-rule");
    const send = card.getByRole("button", { name: /^지금 보내기/ });
    await expect(card).toContainText("기존 목표");
    await page.locator(".automation-button").click();
    await expandRuleCard(page);
    await page.getByRole("button", { name: "편집 · 검토" }).click();
    const goal = page.locator("#automation-goal");
    await goal.fill("새 목표");
    await page.locator('.automation-form button[type="submit"]').click();
    const read = () => daemon.evaluate(d => d.read());
    const saved = { calls: ["edit"], goal: "새 목표", fires: 0 };
    await expect.poll(read).toEqual(saved);
    if (delay === "탭 알림") {
      await daemon.evaluate(d => d.release());
      await expect(goal).toHaveCount(0);
    }
    await expect(card).toContainText("기존 목표");
    await send.press("Enter");
    await expect(runner.locator(".toast")).toBeVisible();
    if (delay === "탭 알림") {
      await expect.poll(read).toEqual({ calls: ["edit", "fire_now"], goal: "새 목표", fires: 1 });
      await expect(runner.locator(".toast")).toContainText("이전 요청 처리가 완료됐습니다");
      await expect(goal).toHaveCount(0);
      await expect(card).toContainText("새 목표");
      await expect(send).toBeEnabled();
      return;
    }
    expect(await read()).toEqual(saved);
    await expect(runner.locator(".toast")).toContainText("요청을 보내지 않았습니다");
    await daemon.evaluate(d => d.release());
    await expect(goal).toHaveCount(0);
    await expect(card).toContainText("새 목표");
    await expect(send).toBeEnabled();
    expect(await read()).toEqual(saved);
    await send.press("Enter");
    await expect.poll(read).toEqual({ calls: ["edit", "fire_now"], goal: "새 목표", fires: 1 });
  });
}
