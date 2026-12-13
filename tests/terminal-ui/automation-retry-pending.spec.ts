import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const scenario of ["retry_target", "fire_now", "fire_now 응답 유실"]) {
  const lost = scenario === "fire_now 응답 유실";
  const first = lost ? "fire_now" : scenario;
  test(`${scenario} · 화면을 다시 열어도 중복 실행을 막고 결과 확인 뒤 재시도와 멈춤을 허용한다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    const probe = await page.evaluateHandle(async lost => {
      const { RpcClientError } = await import("/src/features/daemon/client.ts");
      const client = window.__mockDaemon!.client as MockDaemonClient;
      await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
      const rule = await client.automationCreate({ spec: {
        name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
      } });
      rule.targets[0].reason_code = "ai-error";
      client.seedAutomationRules([rule]);
      const actions: string[] = [];
      const update = client.automationUpdate.bind(client);
      let fail!: () => void;
      // 전송 전 거절과 전송 뒤 응답 유실은 재시도 안전성이 다르다.
      // 응답 유실 시 모의 클라이언트도 접수 여부를 확정할 수 없다.
      if (lost) Object.assign(client, { automationFireAccepted: () => undefined });
      const pending = new Promise<never>((_, reject) => {
        fail = () => reject(lost ? new Error("offline") : new RpcClientError("INVALID_STATE", "offline"));
      });
      client.automationUpdate = params => {
        actions.push(params.action ?? "edit");
        return actions.length === 1 ? pending : update(params);
      };
      return { actions, fail };
    }, lost);
    const open = page.locator(".automation-button");
    const rule = page.locator(".automation-rule");
    const send = rule.getByRole("button", { name: /^지금 (보내기|작성)/ });
    const retry = rule.getByRole("button", { name: /^이 터미널만 다시 시도/ });
    const pause = rule.getByRole("button", { name: "멈춤 · 검토", exact: true });
    await open.click();
    await (first === "retry_target" ? retry : send).press("Enter");
    await expect(retry).toBeDisabled();
    await page.locator(".automation-return").click();
    await open.click();
    await expect(retry).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect(pause).toBeEnabled();
    expect(await probe.evaluate(p => p.actions)).toEqual([first]);

    await probe.evaluate(p => p.fail());
    if (lost) {
      const recovery = page.locator(".automation-recovery");
      await expect(recovery).toContainText("중복 실행될 수 있습니다");
      await expect(recovery).not.toContainText("재시도 옵션");
      await recovery.getByRole("button", { name: "확인 방법 보기" }).press("Enter");
      await expect(rule).toBeFocused();
      await rule.getByRole("button", { name: "전송 없이 상태 확인" }).click();
      await expect(send).toBeDisabled();
      expect(await probe.evaluate(p => p.actions)).toEqual([first]);
      await rule.getByRole("button", { name: "안내 닫기" }).click();
    } else {
      await expect(page.locator(".toast")).toContainText("offline");
    }
    await expect(send).toBeEnabled();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(send).toBeDisabled();
    await pause.click();
    await expect(rule.locator(".automation-status")).toHaveText("멈춤");
    expect(await probe.evaluate(p => p.actions)).toEqual([first, "retry_target", "pause"]);
  });
}
