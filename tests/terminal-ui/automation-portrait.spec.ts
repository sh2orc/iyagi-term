import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

test("320px 규칙 편집에서 저장 전 실행 조건을 끝까지 읽고 해당 항목으로 이동한다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationCreate({ spec: {
    name: "배포 확인", target: { kind: "all" }, agents: null, trigger: { kind: "idle", quiet_ms: 12 * 60 * 60 * 1000 },
    text: "echo ready", protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
  } }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await expandRuleCard(page);
  await page.locator(".automation-rule").getByRole("button", { name: /^편집/ }).tap();
  const form = page.locator(".automation-form");
  await expect(form.locator("#automation-form-title")).toContainText("편집");
  const trigger = form.locator(".automation-plan button").filter({ hasText: "출력이 12시간 없으면" });
  const label = trigger.locator("b");
  await expect(label).toBeVisible();
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await trigger.tap();
  await expect(form.locator('[name="automation-trigger"]:checked')).toBeFocused();
});

test("320px 영어 텍스트 규칙 편집에서 Enter 전송 여부를 끝까지 읽고 변경해 저장한다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.locator(".lang-toggle").tap();
  await page.evaluate(() => window.__mockDaemon!.client.automationCreate({ spec: {
    name: "Review", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
    text: "Review the draft", submit: true, pause_on_user_input: true,
  } }));
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  await expandRuleCard(page);
  await page.locator(".automation-rule").getByRole("button", { name: /^Edit · Review/ }).tap();
  const form = page.locator(".automation-form");
  const text = form.locator("#automation-text");
  await expect(text).toHaveValue("Review the draft");
  await text.fill("Review the revised draft");
  const delivery = form.getByRole("button", { name: "Delivery · Type and press Enter" });
  const label = delivery.locator("b");
  await expect(label).toBeVisible();
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await delivery.tap();
  const enter = form.locator("#automation-submit-enter");
  await expect(enter).toBeInViewport();
  await enter.uncheck();
  await expect(form.locator(".automation-plan")).toContainText("Type only");
  await form.locator('button[type="submit"]').tap();
  await expect.poll(() => page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules[0].spec))
    .toMatchObject({ text: "Review the revised draft", submit: false });
});

test("320px에서 재시도 버튼이 있는 접힌 규칙도 이름으로 구분할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "배포 검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "변경 검토" }, submit: true, pause_on_user_input: true,
    } });
    rule.targets[0].reason_code = "ai-error";
    client.seedAutomationRules([rule]);
  });
  await page.locator(".automation-button").tap();
  await page.setViewportSize({ width: 320, height: 568 });
  const card = page.locator(".automation-rule");
  const toggle = card.locator(".automation-rule-toggle");
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.tap();
  await expect(card.locator(".automation-rule-retry")).toBeVisible();
  const title = card.locator(".automation-rule-title");
  await expect(title).toHaveText("배포 검토");
  expect(await title.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("세로로 돌려도 자동 입력 생성·규칙 목록·실행 기록을 유지하고 나가면 모바일 홈으로 돌아간다", async ({ page }) => {
  const landscape = { width: 844, height: 390 };
  const portrait = { width: 390, height: 844 };
  await page.setViewportSize(landscape);
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
  await page.locator(".automation-button").tap();
  await page.locator(".automation-ai-intro button").tap();
  const goal = page.locator("#automation-goal");
  await goal.fill("변경 검토");
  await page.setViewportSize(portrait);
  await expect(goal).toBeFocused();
  await expect(goal).toHaveValue("변경 검토");
  await goal.fill("변경 검토 후 결과 정리");
  await page.locator('.automation-form button[type="submit"]').tap();

  const card = page.locator(".automation-rule");
  await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: /^지금 보내기/ }).tap();
  const history = page.locator(".automation-history-disclosure");
  await history.locator(":scope > summary").tap();
  const result = history.locator(".automation-history-row").first();
  await expect(result).toContainText("보냄");
  await page.setViewportSize(landscape);
  await expect(result).toBeVisible();
  await page.setViewportSize(portrait);
  await expect(result).toBeVisible();
  await expect(page.locator(".automation-return")).toBeInViewport({ ratio: 1 });
  // 본문에서 넘침을 가려도 접힌 행의 상세 근거와 펼치기 단추가 잘리면 안 된다.
  for (const change of ["created", "fired"]) {
    const row = history.locator(`.automation-history-row.change-${change}.collapsed`);
    await expect(row).toBeVisible();
    const expand = row.getByRole("button", { name: /^펼치기 · / });
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    for (const control of [row.locator(".automation-history-text:not([open]) > summary"), expand]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(portrait.width);
    }
    const overflow = await row.evaluate(el => el.scrollWidth - el.clientWidth);
    expect(overflow, `접힌 ${change} 기록 행의 가로 넘침(px)`).toBeLessThanOrEqual(1);
  }
  expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(async () => {
    const { rules } = await window.__mockDaemon!.client.automationList();
    return rules.map(rule => [rule.spec.writer?.goal, rule.targets[0].fires]);
  })).toEqual([["변경 검토 후 결과 정리", 1]]);

  await page.locator(".automation-return").tap();
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await expect(page.locator(".automation-page")).toHaveCount(0);
});
