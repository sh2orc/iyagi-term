import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationListResult } from "../../src/generated/AutomationListResult";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import { prepare } from "../mission-ui/helpers";

test("전송 접수 후 조회가 끊겨도 다시 보내지 않고 새로고침 뒤 작성 상태와 결과를 복구한다", async ({ page }) => {
  // 새로고침으로 웹뷰가 사라져도 데몬의 실행과 기록은 유지된다.
  const rule: AutomationRule = {
    rule_id: "review", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    },
    targets: [{ session_id: "terminal", phase: "watching", fires: 0, reason_code: "ai-error" }],
  };
  const snapshot: AutomationListResult = { rules: [rule], history: [] };
  const actions: string[] = [];
  let offline = false;
  await page.exposeFunction("readAutomation", () => {
    if (offline) throw new Error("list offline");
    return snapshot;
  });
  await page.exposeFunction("requestAutomation", (action: string) => {
    actions.push(action);
    Object.assign(rule.targets[0], { reason_code: "ai-writing", in_flight: true });
    offline = true;
    return rule;
  });
  await page.addInitScript(() => {
    const bridge = window as unknown as {
      readAutomation(): Promise<AutomationListResult>;
      requestAutomation(action: string): Promise<AutomationRule>;
    };
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        const { client } = harness;
        client.automationList = () => bridge.readAutomation();
        client.automationUpdate = params => bridge.requestAutomation(params.action ?? "edit");
      },
    });
  });

  await prepare(page);
  const open = page.locator(".automation-button");
  const card = page.locator(".automation-rule");
  const send = card.getByRole("button", { name: /^지금 (보내기|작성)/ });
  const retry = card.getByRole("button", { name: /^이 터미널만 다시 시도/ });
  const error = page.locator(".automation-side > .automation-error");
  await open.click();
  await send.press("Enter");
  await expect(error).toContainText("list offline");
  await page.locator(".automation-return").click();
  await open.click();
  await expect(error).toContainText("list offline");
  await send.evaluate(button => (button as HTMLButtonElement).click());
  await expect(send).toBeDisabled();
  await expect(retry).toBeDisabled();
  await expect(card.getByRole("button", { name: "멈춤 · 검토" })).toBeEnabled();
  expect(actions).toEqual(["fire_now"]);

  offline = false;
  await page.reload();
  await expect(page.locator(".automation-page")).toBeVisible();
  await expect(card).toContainText("AI가 다음 지시를 쓰는 중");
  await expect(send).toBeDisabled();
  await page.locator(".automation-return").click();
  await open.click();
  await expect(card).toContainText("AI가 다음 지시를 쓰는 중");
  await expect(send).toBeDisabled();
  await page.locator(".automation-return").click();
  Object.assign(rule.targets[0], { reason_code: null, in_flight: false, fires: 1 });
  snapshot.history.push({
    rule_id: rule.rule_id, session_id: "terminal", change: "fired",
    text: "작업 결과를 검토해 주세요", at_ms: Date.now(),
  });
  await open.click();
  await expect(send).toBeEnabled();
  await page.locator(".automation-history-disclosure > summary").click();
  const row = page.locator(".automation-history-row");
  await expect(row).toHaveCount(1);
  await row.locator("summary").click();
  await expect(row.locator("code").first()).toHaveText("작업 결과를 검토해 주세요");
  expect(actions).toEqual(["fire_now"]);
});


test("영수증 없는 접수 응답도 새로고침 뒤 미해결 상태를 복원하고 결과 확인 전에는 재전송하지 않는다", async ({ page }) => {
  const rule: AutomationRule = {
    rule_id: "missing-receipt", status: "active", created_at_ms: 1, updated_at_ms: 1, rule_revision: "rev-1",
    spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true,
    },
    targets: [{ session_id: "terminal", phase: "watching", fires: 0 }],
  };
  const snapshot: AutomationListResult = { rules: [rule], history: [] };
  const calls: string[] = [];
  await page.exposeFunction("readMissingReceipt", () => snapshot);
  await page.exposeFunction("recordMissingReceipt", (requestId: string) => {
    calls.push(requestId);
    return rule;
  });
  await page.addInitScript(() => {
    const bridge = window as unknown as {
      readMissingReceipt(): Promise<AutomationListResult>;
      recordMissingReceipt(requestId: string): Promise<AutomationRule>;
    };
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        harness.client.automationList = () => bridge.readMissingReceipt();
        harness.client.automationUpdate = params => params.action === "fire_now"
          ? bridge.recordMissingReceipt(params.request_id!)
          : Promise.reject(new Error("unexpected automation action"));
      },
    });
  });
  await prepare(page);
  const open = page.locator(".automation-button");
  const send = page.locator(".automation-rule").getByRole("button", { name: /^지금 작성/ });
  await open.click();
  await send.press("Enter");
  await expect(page.locator(".automation-recovery")).toContainText("중복 실행될 수 있습니다");
  await expect(send).toBeDisabled();
  expect(calls).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.getItem("iyagi.automation.unconfirmed.missing-receipt"))).toBe(calls[0]);

  await page.reload();
  await expect(page.locator(".automation-page")).toBeVisible();
  await expect(page.locator(".automation-recovery")).toContainText("중복 실행될 수 있습니다");
  await expect(send).toBeDisabled();
  Object.assign(rule.targets[0], {
    fires: 1, manual_fire: { request_id: calls[0], status: "completed", target_count: 1 },
  });
  await page.getByRole("button", { name: "확인 방법 보기" }).click();
  await page.getByRole("button", { name: "전송 없이 상태 확인" }).click();
  await expect(page.locator(".automation-rule")).toContainText("이전 요청 처리가 완료됐습니다");
  await page.getByRole("button", { name: "안내 닫기" }).click();
  await expect(send).toBeEnabled();
  expect(calls).toHaveLength(1);
});
