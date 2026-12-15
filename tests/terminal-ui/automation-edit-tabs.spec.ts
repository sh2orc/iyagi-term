import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

for (const steps of [false, true]) {
  test(`텍스트 규칙 편집 중 뒤로 갔다가 돌아와 다른 규칙을 열 때 ${steps ? "단계별" : "반복"} 입력을 보호한다`, async ({ page }) => {
    await prepare(page);
    const terminal = page.locator('.pane-body[data-phase="live"]');
    await expect(terminal).toBeVisible();
    await page.evaluate(async steps => {
      const client = window.__mockDaemon!.client;
      const common = {
        target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        submit: true, pause_on_user_input: true,
      } as const;
      await client.automationCreate({ spec: {
        ...common, name: "원본", text: steps ? "" : "원래 지시", steps: steps ? ["준비", "원래 지시"] : null,
      } });
      await client.automationCreate({ spec: { ...common, name: "다음", text: "다음 지시" } });
    }, steps);
    await page.locator(".automation-button").click();
    const open = async (name: string) => {
      const card = page.locator(".automation-rule").filter({ has: page.locator(".automation-rule-title", { hasText: name }) });
      await expandRuleCard(card);
      await card.getByRole("button", { name: `편집 · ${name}` }).click();
    };
    await open("원본");
    const input = steps ? page.getByRole("textbox", { name: "2단계" }) : page.locator("#automation-text");
    await expect(input).toHaveValue("원래 지시");
    await input.fill("저장 전 수정");
    await page.goBack();
    await expect(terminal).toBeVisible();
    await page.goForward();
    await expect(input).toHaveValue("저장 전 수정");

    await open("다음");
    await expect(input).toHaveValue("저장 전 수정", { timeout: 1000 });
    const dialog = page.getByRole("dialog", { name: /다음/ });
    await expect(dialog).toHaveAccessibleDescription(/저장하지 않은 입력 내용/);
    const keep = dialog.getByRole("button", { name: "초안 유지" });
    await expect(keep).toBeFocused();
    await keep.click();
    await expect(input).toHaveValue("저장 전 수정");
    await open("다음");
    await dialog.getByRole("button", { name: "초안 버리고 규칙 열기" }).click();
    const next = page.locator("#automation-text");
    await expect(next).toHaveValue("다음 지시");

    // 원래 값으로 되돌리면 확인 없이 이동하고, 버린 수정은 저장되지 않는다.
    await next.fill("임시 수정");
    await next.fill("다음 지시");
    await open("원본");
    await expect(input).toHaveValue("원래 지시");
  });
}

test("두 탭의 AI 규칙 편집이 겹쳐도 먼저 저장한 목표와 다른 탭의 초안을 모두 보존한다", async ({ page, context }) => {
  const rule: AutomationRule = {
    rule_id: "shared", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "원래 목표" }, submit: true, pause_on_user_input: true,
    },
    targets: [],
  };
  const writes: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await context.exposeFunction("readRules", () => ({ rules: [rule], history: [] }));
  await context.exposeFunction("saveRule", async (params: AutomationUpdateParams) => {
    if (!params.spec) throw new Error("expected edit");
    writes.push(params.spec.name);
    if (writes.length === 1) await gate;
    rule.spec = params.spec;
    rule.updated_at_ms++;
    return rule;
  });
  await context.addInitScript(() => {
    const bridge = window as unknown as {
      readRules: MockDaemonClient["automationList"];
      saveRule: MockDaemonClient["automationUpdate"];
    };
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        harness.client.automationList = () => bridge.readRules();
        harness.client.automationUpdate = params => bridge.saveRule(params);
      },
    });
  });
  async function edit(tab: Page) {
    await prepare(tab);
    await tab.evaluate(() => window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost:11434/v1", model: "local",
    }));
    await tab.locator(".automation-button").click();
    await expandRuleCard(tab);
    await tab.getByRole("button", { name: "편집 · 검토" }).click();
    const goal = tab.locator("#automation-goal");
    await expect(goal).toHaveValue("원래 목표");
    return {
      goal, name: tab.locator("#automation-name"),
      save: tab.locator('.automation-form button[type="submit"]'),
    };
  }
  const other = await context.newPage();
  const first = await edit(page);
  const second = await edit(other);
  await first.goal.fill("변경 파일만 검토");
  await second.name.fill("최종 확인");
  await first.save.click();
  await expect.poll(() => writes).toEqual(["검토"]);
  await second.save.click();
  const alert = other.locator(".automation-form-actions [role=alert]");
  await expect(alert).toContainText("다른 탭에서 이 규칙을 저장 중");
  await expect(second.name).toHaveValue("최종 확인");
  expect(writes).toEqual(["검토"]);
  release();
  await expect(first.goal).toHaveCount(0);

  // 최신 목록이 도착해도 열어 둔 초안의 편집 기준은 바뀌지 않는다.
  await other.evaluate(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    await useAutomationStore.getState().refresh(window.__mockDaemon!.client);
  });
  await expect(second.save).toHaveAccessibleDescription(/편집을 시작한 뒤/);
  await second.save.click();
  await expect(alert).toContainText("저장하지 않았습니다");
  await expect(second.name).toHaveValue("최종 확인");
  await expect(second.goal).toHaveValue("원래 목표");
  expect(writes).toEqual(["검토"]);
  expect(rule.spec.writer?.goal).toBe("변경 파일만 검토");

  await other.locator(".automation-form-actions").getByRole("button", { name: "취소" }).click();
  await expandRuleCard(other);
  await other.getByRole("button", { name: "편집 · 검토" }).click();
  await expect(second.goal).toHaveValue("변경 파일만 검토");
  await second.name.fill("최종 확인");
  await second.save.click();
  await expect(second.goal).toHaveCount(0);
  expect(writes).toEqual(["검토", "최종 확인"]);
  expect(rule.spec).toMatchObject({ name: "최종 확인", writer: { goal: "변경 파일만 검토" } });
});


test("두 탭의 텍스트 규칙 편집이 겹치면 최신 저장을 덮지 않고 다른 탭의 초안을 유지한다", async ({ page, context }) => {
  const rule: AutomationRule = {
    rule_id: "shared-text", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "반복 지시", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "원래 지시", writer: null, submit: true, pause_on_user_input: true,
    },
    targets: [],
  };
  const writes: string[] = [];
  await context.exposeFunction("readTextRule", () => ({ rules: [rule], history: [] }));
  await context.exposeFunction("saveTextRule", (params: AutomationUpdateParams) => {
    if (!params.spec) throw new Error("expected edit");
    writes.push(params.spec.text);
    rule.spec = params.spec;
    rule.updated_at_ms++;
    return rule;
  });
  await context.addInitScript(() => {
    const bridge = window as unknown as {
      readTextRule: MockDaemonClient["automationList"];
      saveTextRule: MockDaemonClient["automationUpdate"];
    };
    let harness: { client: MockDaemonClient };
    Object.defineProperty(window, "__mockDaemon", {
      configurable: true,
      get: () => harness,
      set(value) {
        harness = value;
        harness.client.automationList = () => bridge.readTextRule();
        harness.client.automationUpdate = params => bridge.saveTextRule(params);
      },
    });
  });
  async function edit(tab: Page) {
    await prepare(tab);
    await tab.locator(".automation-button").click();
    await expandRuleCard(tab);
    await tab.getByRole("button", { name: "편집 · 반복 지시" }).click();
    const text = tab.locator("#automation-text");
    await expect(text).toHaveValue("원래 지시");
    return { text, save: tab.locator('.automation-form button[type="submit"]') };
  }
  const other = await context.newPage();
  const first = await edit(page);
  const second = await edit(other);
  await first.text.fill("첫 탭에서 저장한 지시");
  await second.text.fill("두 번째 탭에서 고친 지시");
  await first.save.click();
  await expect(first.text).toHaveValue("");
  await second.save.click();
  const alert = other.locator(".automation-form-actions [role=alert]");
  await expect(alert).toContainText("설정이 바뀌어 저장하지 않았습니다");
  await expect(second.text).toHaveValue("두 번째 탭에서 고친 지시");
  expect(writes).toEqual(["첫 탭에서 저장한 지시"]);
  expect(rule.spec.text).toBe("첫 탭에서 저장한 지시");

  await other.locator(".automation-form-actions").getByRole("button", { name: "취소" }).click();
  await expandRuleCard(other);
  await other.getByRole("button", { name: "편집 · 반복 지시" }).click();
  await expect(second.text).toHaveValue("첫 탭에서 저장한 지시");
  await second.text.fill("최신 규칙에 다시 쓴 지시");
  await second.save.click();
  await expect(second.text).toHaveValue("");
  expect(writes).toEqual(["첫 탭에서 저장한 지시", "최신 규칙에 다시 쓴 지시"]);
});
