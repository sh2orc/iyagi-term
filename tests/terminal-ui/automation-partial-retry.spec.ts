import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const reason of ["ai-error", "ai-auth"] as const) {
  test(`부분 성공 뒤 전체 전송으로 성공한 대상에 다시 보내지 않고 실패한 터미널만 재시도한다 (${reason})`, async ({ page }) => {
    await prepare(page);
    const panes = page.locator('.pane-body[data-phase="live"]');
    await expect(panes).toHaveCount(1);
    const darwin = await page.evaluate(async () =>
      (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.locator(".terminal-view").first().click();
    await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
    await expect(panes).toHaveCount(2);
    const probe = await page.evaluateHandle(async reason => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const rule = await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
      } });
      const [success, failed] = rule.targets;
      success.fires = 1;
      failed.phase = reason === "ai-auth" ? "paused" : "watching";
      failed.reason_code = reason;
      failed.detail = reason === "ai-auth" ? "HTTP 401" : "AI timeout";
      client.seedAutomationRules([rule]);
      const update = client.automationUpdate.bind(client);
      const list = client.automationList.bind(client);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const calls: string[] = [];
      client.automationList = async (...args) => {
        if (calls.length === 1) await pending;
        return list(...args);
      };
      client.automationUpdate = async params => {
        calls.push(params.action === "retry_target" && params.session_id === failed.session_id ? "failed-only" : params.action ?? "edit");
        if (calls.length === 1 && params.action === "retry_target") throw new Error("rpc timed out");
        return update(params);
      };
      return {
        release,
        async read() {
          const { rules } = await client.automationList();
          return { calls, fires: rules[0].targets.map(t => t.fires) };
        },
      };
    }, reason);
    await page.locator(".automation-button").click();
    const card = page.locator(".automation-rule");
    const send = card.getByRole("button", { name: /^지금 보내기/ });
    const retry = card.getByRole("button", { name: /^이 터미널만 다시 시도/ });
    const read = () => probe.evaluate(p => p.read());
    await expect(retry).toHaveCount(1);
    await expect(card).toContainText(reason === "ai-auth" ? "HTTP 401" : "AI timeout");
    await expect(send).toBeDisabled();
    await expect(send).toHaveAccessibleDescription(/이 터미널만 다시 시도/);
    await retry.press("Enter");
    await expect(card.getByRole("alert").first()).toContainText(
      "재시도 접수를 확인하지 못했습니다. 현재 상태를 확인하기 전까지 이 대상은 다시 시도할 수 없습니다.",
    );
    await probe.evaluate(p => p.release());
    await expect(retry).toBeEnabled();
    await expect(card).not.toContainText("재시도 접수를 확인하지 못했습니다.");
    await expect(send).toBeDisabled();
    await send.evaluate(button => (button as HTMLButtonElement).click());
    expect(await read()).toEqual({ calls: ["failed-only"], fires: [1, 0] });

    await retry.press("Enter");
    await expect(retry).toHaveCount(0);
    await expect(card).toContainText("AI가 다음 지시를 쓰는 중");
    await expect(send).toBeDisabled();
    await expect(send).toHaveAccessibleDescription(/처리 중/);
    await expect(card.getByRole("button", { name: "멈춤 · 검토" })).toBeEnabled();
    expect(await read()).toEqual({ calls: ["failed-only", "failed-only"], fires: [1, 0] });
  });
}
