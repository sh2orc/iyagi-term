import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const queued of [true, false]) {
  test(`AI 재시도 ${queued ? "접수" : "작성"} 뒤 목록이 지연돼도 중복 요청 없이 멈춘다`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 480 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    await page.evaluate(async queued => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
      const rule = await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
      } });
      Object.assign(rule.targets[0], { reason_code: "ai-error", detail: "AI timeout" });
      client.seedAutomationRules([rule]);
      const list = client.automationList.bind(client);
      const update = client.automationUpdate.bind(client);
      const actions: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let waiting = false;
      client.automationList = async () => {
        const snapshot = await list();
        if (actions.length) {
          waiting = true;
          await gate;
        }
        return snapshot;
      };
      client.automationUpdate = async params => {
        actions.push(params.action ?? "edit");
        const result = await update(params);
        // 데몬은 다음 틱에 재시도를 시작한다. 접수 직후에는 이전 실패가 남을 수 있다.
        return queued && params.action === "retry_target" ? structuredClone(rule) : result;
      };
      Object.assign(window, { retryStatus: () => ({ actions, waiting }), releaseList: release });
    }, queued);
    const read = () => page.evaluate(() => (window as unknown as {
      retryStatus(): { actions: string[]; waiting: boolean };
    }).retryStatus());
    await page.locator(".automation-button").click();
    const phase = page.locator(".automation-phase");
    const retry = page.getByRole("button", { name: /^이 터미널만 다시 시도/ });
    const pause = page.getByRole("button", { name: "멈춤 · 검토", exact: true });
    const all = page.getByRole("button", { name: /^모두 멈춤/ });
    await expect(page.locator(".automation-target")).toContainText("AI timeout");
    await retry.press("Enter");
    await expect.poll(async () => (await read()).waiting).toBe(true);
    await expect(phase).toHaveAccessibleName(queued ? /재시도 접수 · 진행 상태 확인 중/ : /AI가 다음 지시를 쓰는 중/);
    await expect(phase).toBeFocused();
    await expect(page.locator(".automation-target")).not.toContainText("AI timeout");
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("button", { name: "지금 작성 · 검토" })).toBeDisabled();
    await expect(pause).toBeEnabled();
    await expect(all).toBeEnabled();
    await (queued ? all : pause).press("Enter");
    await expect(page.locator(".automation-status")).toHaveText("멈춤");
    await page.evaluate(() => (window as unknown as { releaseList(): void }).releaseList());
    await expect(page.getByRole("button", { name: "재개 · 검토" })).toBeEnabled();
    await expect(phase).toHaveAccessibleName(/규칙을 재개할 때까지/);
    expect((await read()).actions).toEqual(["retry_target", "pause"]);
  });
}
