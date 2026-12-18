import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function openRule(page: Page, protectedMode: boolean) {
  await page.setViewportSize({ width: 640, height: 480 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const actions = await page.evaluateHandle(async protectedMode => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, protected: protectedMode, submit: true, max_fires: 3,
      pause_on_user_input: true,
    } });
    const actions: string[] = [];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      actions.push(params.action ?? "edit");
      if (params.action !== "fire_now" || protectedMode) return update(params);
      await new Promise<void>(resolve => window.addEventListener("start-writing", () => resolve(), { once: true }));
      Object.assign(rule.targets[0], { reason_code: "ai-writing", in_flight: true });
      client.seedAutomationRules([rule]);
      return rule;
    };
    return actions;
  }, protectedMode);
  await page.locator(".automation-button").press("Enter");
  return actions;
}

test("직접 보내기 요청 중에도 규칙 상태에 초점을 두고 Esc로 돌아간다", async ({ page }) => {
  const actions = await openRule(page, false);
  const status = page.locator("[data-rule-status]");
  await page.getByRole("button", { name: "지금 보내기 · 검토" }).press("Enter");
  await expect(status).toBeFocused();
  await expect(status).toHaveAccessibleName("검토 · 실행 중");
  await expect(status).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await page.evaluate(() => window.dispatchEvent(new Event("start-writing")));
  const phase = page.locator(".automation-phase");
  await expect(phase).toHaveAccessibleName(/검토 · .+ · .*AI가 다음 지시를 쓰는 중/);
  const live = page.locator(".automation-target-live");
  await expect(live).toHaveAttribute("aria-live", "polite");
  await expect(live).toContainText(/검토 · .+ · AI가 다음 지시를 쓰는 중/);
  await expect(status).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  expect(await actions.jsonValue()).toEqual(["fire_now"]);
});

test("검토 중 상황이나 제안이 바뀌면 새 동작 대신 지시문을 다시 읽고 Tab으로 선택한다", async ({ page, browserName }) => {
  const actions = await openRule(page, true);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const draft = page.locator("[data-pending-review]");
  await page.getByRole("button", { name: "지금 작성 · 검토" }).press("Enter");
  await expect(draft).toBeFocused();
  await page.keyboard.press(tab);
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeFocused();
  const replace = (stale: boolean) => page.evaluate(async stale => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules, history } = await client.automationList();
    const target = rules[0].targets[0];
    target.draft_stale = stale;
    if (!stale) Object.assign(target, { review_id: "new-review", pending_text: "새 결과 검토" });
    client.seedAutomationRules(rules, history);
    const path = "/src/features/automation/automationStore.ts";
    await (await import(path)).useAutomationStore.getState().refresh(client);
  }, stale);
  await replace(true);
  await expect(draft).toHaveAccessibleDescription(/최신 내용으로 다시 작성하거나 거절/);
  await expect(draft).toBeFocused();
  await expect(draft).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await page.keyboard.press(tab);
  await expect(page.getByRole("button", { name: /^최신 초안으로 재생성/ })).toBeFocused();
  await replace(false);
  await expect(draft).toHaveAccessibleName(/검토 · .+ · 입력 후 Enter/);
  await expect(draft).toHaveAccessibleDescription("새 결과 검토");
  await expect(draft).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await actions.jsonValue()).toEqual(["fire_now"]);
  await page.keyboard.press(tab);
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".automation-phase")).toBeFocused();
  await expect(page.locator(".automation-phase")).toHaveAccessibleDescription("승인됨");
  await expect(page.locator(".automation-review-status")).toHaveText("승인됨");
  expect(await actions.jsonValue()).toEqual(["fire_now", "approve"]);
});
