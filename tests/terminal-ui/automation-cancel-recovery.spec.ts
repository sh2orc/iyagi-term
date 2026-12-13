import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 응답 대기를 취소하면 재개 뒤 옛 응답을 기다리지 않고 새 실행을 요청한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    const browser = window as unknown as { __cancelActions: string[] };
    browser.__cancelActions = [];
    const rule = {
      rule_id: "r-cancel", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "driver", target: { kind: "all" }, agents: [], trigger: { kind: "every", interval_ms: 3_600_000 },
        text: "", writer: { goal: "finish the task" }, protected: true, submit: true,
        stop_phrase: null, max_fires: 20, pause_on_user_input: true,
      },
      targets: [{ session_id: "sess-cancel", phase: "watching", reason_code: "ai-writing", fires: 0, in_flight: true }],
    };
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => ({ rules: [structuredClone(rule)], history: [] }),
      automationUpdate: async (params: { action: "pause" | "resume" | "fire_now" }) => {
        browser.__cancelActions.push(params.action);
        if (params.action === "pause") {
          rule.status = "paused";
          rule.targets[0].in_flight = false;
          rule.targets[0].reason_code = null;
        } else if (params.action === "resume") {
          rule.status = "active";
        } else {
          rule.targets[0].in_flight = true;
          rule.targets[0].reason_code = "ai-writing";
        }
        return structuredClone(rule);
      },
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "멈춤 · driver", exact: true }).click();
  await page.getByRole("button", { name: "재개 · driver", exact: true }).click();
  const send = page.getByRole("button", { name: "지금 작성 · driver", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __cancelActions: string[] }).__cancelActions,
  )).toEqual(["pause", "resume", "fire_now"]);
});
