import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("한 규칙의 응답이 늦어져도 그 규칙과 다른 규칙을 모두 멈출 수 있다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const makeRule = (id: string, sessionId: string) => ({
      rule_id: id,
      status: "active",
      ended_reason: null,
      created_at_ms: 1,
      updated_at_ms: 1,
      spec: {
        name: id,
        target: { kind: "sessions", session_ids: [sessionId] },
        agents: [],
        trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue",
        submit: true,
        stop_phrase: null,
        max_fires: null,
        pause_on_user_input: true,
      },
      targets: [{ session_id: sessionId, phase: "held", fires: 0, reason_code: "approval-pending" }],
    });
    const first = makeRule("r-1", "sess-a");
    const second = makeRule("r-2", "sess-b");
    const calls: unknown[] = [];
    const browser = window as unknown as {
      __ruleCalls: unknown[];
      __releaseFirstRule?: () => void;
    };
    browser.__ruleCalls = calls;
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => ({ rules: [first, second], history: [] }),
      automationUpdate: async (params: unknown) => {
        calls.push(params);
        if ((params as { rule_id: string }).rule_id === "r-1") {
          return new Promise((resolve) => {
            browser.__releaseFirstRule = () => resolve(first);
          });
        }
        return second;
      },
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const cards = page.locator(".automation-rule");
  await cards.nth(0).getByRole("button", { name: /^지금 보내기(?: ·|$)/ }).click();
  const secondPause = cards.nth(1).getByRole("button", { name: /^멈춤(?: ·|$)/ });
  await expect(secondPause).toBeEnabled();
  await secondPause.click();
  await cards.nth(0).getByRole("button", { name: /^멈춤(?: ·|$)/ }).press("Enter");
  await expect.poll(() => page.evaluate(() => {
    const calls = (window as unknown as { __ruleCalls: Array<{ rule_id: string; action: string }> }).__ruleCalls;
    return calls.map((call) => `${call.rule_id}:${call.action}`);
  })).toEqual(["r-1:fire_now", "r-2:pause", "r-1:pause"]);
  await page.evaluate(() => {
    (window as unknown as { __releaseFirstRule?: () => void }).__releaseFirstRule?.();
  });
});
