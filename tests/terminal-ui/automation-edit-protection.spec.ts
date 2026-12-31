import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

/**
 * AI가 쓰는 규칙이 CLI를 가리지 않으면("가리지 않음") 폼은 보호 모드로 저장한다 — 맨 셸에 닿은 글은 명령이 된다.
 * 그렇게 저장되기 전의 비보호 규칙을 편집 폼에 올리면 '보호 모드'가 꺼져 보이고 "승인 없이 입력"한다고
 * 안내하면서(같은 화면의 요약은 "승인 후 입력") 저장할 때 말없이 승인 대기 규칙으로 바뀌었다.
 * 이제 편집 폼은 저장될 대로 보이고, 바로 보내는 규칙으로 두려면 보호 모드를 끈다(AI CLI만 겨눈다).
 */

const stored = (page: Page) => page.evaluate(async () => {
  const { rules: [rule] } = await window.__mockDaemon!.client.automationList();
  return { goal: rule.spec.writer?.goal, protected: rule.spec.protected ?? null, agents: rule.spec.agents ?? null };
});

async function editStoredRule(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "기존 목표" }, submit: true, pause_on_user_input: true,
    } });
  });
  await page.locator(".automation-button").click();
  // 저장된 규칙은 바로 보내는 규칙이다.
  await expect(page.locator(".automation-rule").getByRole("button", { name: /^지금 보내기/ })).toBeEnabled();
  expect(await stored(page)).toEqual({ goal: "기존 목표", protected: null, agents: null });
  await expandRuleCard(page);
  await page.getByRole("button", { name: "편집 · 검토" }).click();
  await expect(page.locator("#automation-goal")).toHaveValue("기존 목표");
}

test("CLI를 가리지 않는 비보호 AI 규칙의 편집 폼은 저장될 보호 모드를 보인다", async ({ page }) => {
  await editStoredRule(page);
  const protection = page.locator("#automation-protected");
  await expect(page.locator('input[name="automation-agents"][value="any"]')).toBeChecked();
  await expect(protection).toBeChecked();
  await expect(protection).toBeEnabled();
  await expect(page.locator("#automation-protection-note")).toContainText("승인하기 전까지 전송하지 않습니다");
  await expect(page.locator("#automation-plan")).toContainText("승인 후 입력");

  await page.locator("#automation-goal").fill("새 목표");
  await page.locator('.automation-form button[type="submit"]').click();
  await expect.poll(() => stored(page)).toEqual({ goal: "새 목표", protected: true, agents: null });
  const card = page.locator(".automation-rule");
  await expect(card.getByRole("button", { name: /^지금 작성/ })).toBeEnabled();
  await expect(card.getByRole("button", { name: /^지금 보내기/ })).toHaveCount(0);
});

test("편집 폼에서 보호 모드를 끄면 AI CLI만 겨누는 바로 보내는 규칙으로 저장한다", async ({ page }) => {
  await editStoredRule(page);
  await page.locator("#automation-protected").uncheck();
  await expect(page.locator('input[name="automation-agents"][value="anyAi"]')).toBeChecked();
  await expect(page.locator("#automation-protection-note")).toContainText("승인 없이 입력하고 Enter를 누릅니다");
  await expect(page.locator("#automation-plan")).not.toContainText("승인 후 입력");

  await page.locator("#automation-goal").fill("새 목표");
  await page.locator('.automation-form button[type="submit"]').click();
  await expect.poll(() => stored(page)).toEqual({ goal: "새 목표", protected: false, agents: [] });
  const card = page.locator(".automation-rule");
  await expect(card.getByRole("button", { name: /^지금 보내기/ })).toBeEnabled();
  await expect(card.getByRole("button", { name: /^지금 작성/ })).toHaveCount(0);
});
