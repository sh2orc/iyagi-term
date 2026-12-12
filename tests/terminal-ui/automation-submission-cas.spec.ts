import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRuleUpdate, RpcClientError } from "../../src/features/daemon/client";
import { prepare } from "../mission-ui/helpers";

test("전송 중 편집이 먼저 반영되면 공유 데몬이 이전 버전의 요청을 거절한다", async ({ page, context }) => {
  // 잠금을 공유하지 않는 편집 클라이언트도 같은 데몬에 연결할 수 있다.
  await page.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const daemon = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const created = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "최초 목표" }, submit: true, pause_on_user_input: true,
    } });
    // 이미 한 번 저장한 비초기 버전이어야 누락된 토큰도 구별할 수 있다.
    await client.automationUpdate({
      rule_id: created.rule_id, spec: { ...created.spec, writer: { goal: "기존 목표" } },
    });
    return {
      list: () => client.automationList(),
      async update(params: AutomationRuleUpdate) {
        try {
          return { rule: await client.automationUpdate(params) };
        } catch (error) {
          const { code, message, details } = error as RpcClientError;
          return { error: { code, message, details } };
        }
      },
    };
  });

  const runner = await context.newPage();
  await prepare(runner);
  const outcomes: string[] = [];
  const requests: AutomationRuleUpdate[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await runner.exposeFunction("sharedList", () => daemon.evaluate(d => d.list()));
  await runner.exposeFunction("sharedUpdate", async (params: AutomationRuleUpdate) => {
    // 탭의 잠금·최신 조회가 모두 끝난 뒤, 데몬이 요청을 받기 직전에서만 멈춘다.
    requests.push(params);
    await gate;
    const result = await daemon.evaluate((d, request) => d.update(request), params);
    outcomes.push(result.error?.code ?? "accepted");
    return result;
  });
  await runner.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const bridge = window as unknown as {
      sharedList: MockDaemonClient["automationList"];
      sharedUpdate(params: AutomationRuleUpdate): Promise<
        { rule: Awaited<ReturnType<typeof client.automationUpdate>> } | { error: RpcClientError }>;
    };
    client.automationList = () => bridge.sharedList();
    client.automationUpdate = async params => {
      const result = await bridge.sharedUpdate(params);
      if ("rule" in result) return result.rule;
      const { code, message, details } = result.error;
      throw new RpcClientError(code, message, false, details);
    };
  });

  await runner.locator(".automation-button").click();
  const card = runner.locator(".automation-rule");
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  await expect(card).toContainText("기존 목표");
  await page.locator(".automation-button").click();
  await page.getByRole("button", { name: "편집 · 검토" }).click();
  const goal = page.locator("#automation-goal");
  await goal.fill("새 목표");
  const read = () => daemon.evaluate(d => d.list());
  const before = await read();
  await send.press("Enter");
  await expect.poll(() => requests.length).toBe(1);
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(goal).toHaveCount(0);
  const saved = await read();
  expect(saved.rules[0].spec.writer?.goal).toBe("새 목표");
  expect(saved.rules[0].targets[0].fires).toBe(0);
  release();
  await expect.poll(() => outcomes.length).toBe(1);
  expect(await read()).toEqual(saved);
  expect(outcomes).toEqual(["REVISION_CONFLICT"]);
  await expect(card).toContainText("새 목표");
  await expect(runner.locator(".toast")).toContainText("실행하지 않았습니다");
  await expect(send).toBeEnabled();
  await send.press("Enter");
  await expect.poll(() => outcomes).toEqual(["REVISION_CONFLICT", "accepted"]);
  expect((await read()).rules[0].targets[0].fires).toBe(1);
  expect(before.rules[0].rule_revision).not.toBe(saved.rules[0].rule_revision);
  expect(requests.map(request => request.expected_rule_revision))
    .toEqual([before.rules[0].rule_revision, saved.rules[0].rule_revision]);
});
