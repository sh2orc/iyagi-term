import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("AI 자동 입력 완료를 초점 이동 없이 알린다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const finish = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "private goal" }, submit: true, max_fires: 4, pause_on_user_input: true,
    } });
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const target = rule.targets[0];
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      if (params.action !== "fire_now") return update(params);
      Object.assign(target, {
        reason_code: "ai-writing", in_flight: true,
        manual_fire: params.request_id ? {
          request_id: params.request_id, target_count: 1, status: "pending" as const,
        } : undefined,
      });
      client.seedAutomationRules([structuredClone(rule)]);
      return structuredClone(rule);
    };
    return async (result: "ok" | "error") => {
      Object.assign(target, {
        in_flight: false, reason_code: result === "error" ? "ai-error" : null,
        detail: result === "error" ? "timeout" : null,
      });
      if (result === "ok") {
        target.fires++;
        target.last_fired_at_ms = Date.now();
      }
      if (target.manual_fire) target.manual_fire.status = result === "ok" ? "completed" : "failed";
      client.seedAutomationRules([structuredClone(rule)]);
      await useAutomationStore.getState().refresh(client);
    };
  });
  await page.locator(".automation-button").press("Enter");
  const card = page.locator(".automation-rule").first();
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  const phase = card.locator(".automation-phase");
  const live = page.locator(".automation-target-live");
  await send.press("Enter");
  await expect(phase).toContainText("AI가 다음 지시를 쓰는 중");
  // WebKit on macOS uses Option+Tab to include buttons in keyboard navigation.
  const nextAction = card.getByRole("button", { name: /^한도 전환 자동 예약/ });
  await expect(nextAction).toBeEnabled();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  // 상태 바로 뒤는 카드의 펼치기 단추다(한 줄 요약) — 그다음이 다음 동작이다.
  await expect(card.locator(".automation-rule-toggle")).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(nextAction).toBeFocused();
  const focused = await card.locator("button:focus").elementHandle();
  await finish.evaluate(run => run("ok"));
  await expect(card.locator(".automation-target-fires")).toHaveText("1회");
  await expect(live).toHaveText("검토 · zsh · AI 입력 완료 · 누적 1회");
  await expect(live).toHaveRole("status");
  await expect(live).toHaveAttribute("aria-live", "polite");
  await expect(live).toHaveAttribute("aria-atomic", "true");

  // 다음 실행이 조회 사이에 끝나면 감시 상태는 그대로이고 횟수만 바뀐다.
  const region = await live.elementHandle();
  await finish.evaluate(run => run("ok"));
  await expect(live).toHaveText("검토 · zsh · AI 입력 완료 · 누적 2회");
  expect(await region.evaluate(node => node.isConnected)).toBe(true);
  expect(await focused.evaluate(node => node === document.activeElement)).toBe(true);

  const search = page.locator('.automation-side input[type="search"]').first();
  await search.fill("unmatched");
  await expect(card).toHaveCount(0);
  await finish.evaluate(run => run("ok"));
  const completed = "검토 · zsh · AI 입력 완료 · 누적 3회";
  await expect(page.getByRole("status").filter({ hasText: completed })).toHaveCount(1, { timeout: 2000 });
  expect(await live.ariaSnapshot()).toContain(completed);
  await expect(search).toBeFocused();
  await search.fill("");
  expect(await region.evaluate(node => node.isConnected)).toBe(true);

  await send.press("Enter");
  await expect(phase).toContainText("AI가 다음 지시를 쓰는 중");
  await finish.evaluate(run => run("error"));
  await expect(card).toContainText("timeout");
  await expect(live).toBeEmpty();
});
