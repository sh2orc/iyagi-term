import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

for (const stop of ["pause", "delete"] as const) {
  test(`다른 탭이 AI 규칙을 중단하면 다음 폴링 전에 작성 상태와 재시도를 해제한다 (${stop})`, async ({ page, context }) => {
    const rule: AutomationRule = {
      rule_id: "review", status: "active", created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
      },
      targets: [
        { session_id: "first", phase: "watching", fires: 0 },
        { session_id: "second", phase: "watching", fires: 0 },
      ],
    };
    const calls: string[] = [];
    let deleted = false;
    // 두 탭은 같은 데몬을 조회하지만 실행 탭에는 변경 이벤트가 도착하지 않는다.
    await context.exposeFunction("sharedList", () => ({ rules: deleted ? [] : [rule], history: [] }));
    await context.exposeFunction("sharedUpdate", (params: AutomationUpdateParams) => {
      calls.push(params.action ?? "edit");
      if (deleted || rule.status !== "active") throw new Error("rule stopped");
      if (params.action === "fire_now") {
        Object.assign(rule.targets[0], { in_flight: true, reason_code: "ai-writing" });
        rule.targets[1].reason_code = "ai-error";
      } else if (params.action === "pause") {
        rule.status = "paused";
        Object.assign(rule.targets[0], { in_flight: false, reason_code: null });
      }
      return rule;
    });
    await context.exposeFunction("sharedDelete", () => {
      calls.push("delete");
      deleted = true;
      return { deleted };
    });
    await context.addInitScript(() => {
      const bridge = window as unknown as {
        sharedList: MockDaemonClient["automationList"];
        sharedUpdate: MockDaemonClient["automationUpdate"];
        sharedDelete: MockDaemonClient["automationDelete"];
      };
      let harness: { client: MockDaemonClient };
      Object.defineProperty(window, "__mockDaemon", {
        configurable: true,
        get: () => harness,
        set(value) {
          harness = value;
          harness.client.automationList = () => bridge.sharedList();
          harness.client.automationUpdate = params => bridge.sharedUpdate(params);
          harness.client.automationDelete = params => bridge.sharedDelete(params);
        },
      });
    });
    // 두 탭의 주기 조회가 결과를 가리지 않도록 브라우저 시계만 멈춘다.
    await page.clock.install();
    const other = await context.newPage();
    await prepare(page);
    await prepare(other);
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    const card = page.locator(".automation-rule");
    const remote = other.locator(".automation-rule");
    const retry = card.getByRole("button", { name: /^이 터미널만 다시 시도/ });
    await page.locator(".automation-button").click();
    await card.getByRole("button", { name: /^지금 보내기/ }).press("Enter");
    await expect(card).toContainText("AI가 다음 지시를 쓰는 중");
    await expect(retry).toBeEnabled();
    await other.locator(".automation-button").click();
    await expect(remote).toContainText("AI가 다음 지시를 쓰는 중");
    if (stop === "delete") {
      await expandRuleCard(remote);
      await remote.getByRole("button", { name: /^삭제/ }).press("Enter");
      await remote.getByRole("button", { name: /^한 번 더 누르면 삭제/ }).press("Enter");
      await expect(remote).toHaveCount(0);
    } else {
      await remote.getByRole("button", { name: /^멈춤/ }).press("Enter");
      await expect(remote.locator(".automation-status")).toHaveText("멈춤");
    }
    if (stop === "delete") {
      await expect(card).toHaveCount(0);
    } else {
      await expect(card.locator(".automation-status")).toHaveText("멈춤");
      await expect(card).not.toContainText("AI가 다음 지시를 쓰는 중");
    }
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^지금 보내기 · 검토/ })).toHaveCount(0);
    expect(calls).toEqual(["fire_now", stop]);
  });
}
