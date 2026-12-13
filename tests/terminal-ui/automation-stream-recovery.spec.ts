import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("출력 중 AI를 멈췄다 재개하면 목록 장애 중에도 다시 멈추고 복구 후 대상만 재시도할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
    } });
    const target = rule.targets[0];
    target.in_flight = true;
    target.reason_code = "ai-writing";
    client.seedAutomationRules([rule]);

    const list = client.automationList.bind(client);
    const update = client.automationUpdate.bind(client);
    const actions: string[] = [];
    let offline = false;
    let received = 0;
    const output = client.events.subscribe(event => {
      if (offline && event.kind === "session.output" && event.payload.kind === "output" &&
        event.payload.session_id === target.session_id) received++;
    });
    const line = new TextEncoder().encode("검토 중\r\n");
    const stream = window.setInterval(() => {
      client.emitProgramOutput(target.session_id, line);
    }, 40);
    client.automationList = async () => {
      if (offline) throw new Error("list offline");
      return list();
    };
    client.automationUpdate = params => {
      actions.push(params.action ?? "edit");
      if (params.action === "resume") offline = true;
      return update(params);
    };
    Object.assign(window, {
      restoreList: async () => {
        window.clearInterval(stream);
        output.dispose();
        const { rules, history } = await list();
        Object.assign(rules[0].targets[0], { reason_code: "ai-error", in_flight: false, detail: "AI timeout" });
        client.seedAutomationRules(rules, history);
        offline = false;
      },
      readAutomation: async () => ({ actions, rule: (await list()).rules[0], received }),
    });
  });
  const read = () => page.evaluate(() => (window as unknown as { readAutomation(): Promise<{ received: number }> }).readAutomation());
  // Wait for the seeded rule's toolbar controls to settle before clicking.
  await expect(page.locator(".automation-button")).toHaveAccessibleDescription(/규칙 1개 실행 중/);
  await page.locator(".automation-button").click();
  const phase = page.locator(".automation-phase");
  const pause = page.getByRole("button", { name: "멈춤 · 검토", exact: true });
  const resume = page.getByRole("button", { name: "재개 · 검토", exact: true });
  await expect(phase).toHaveAccessibleName(/AI가 다음 지시를 쓰는 중/);
  await pause.press("Enter");
  await expect(resume).toBeEnabled();
  await expect(phase).not.toHaveAccessibleName(/AI가 다음 지시를 쓰는 중/);
  await resume.press("Enter");
  const error = page.getByRole("alert").filter({ hasText: "list offline" });
  await expect(error).toBeVisible();
  await expect.poll(async () => (await read()).received).toBeGreaterThan(1);
  expect(await read()).toMatchObject({ actions: ["pause", "resume"], rule: { status: "active" } });
  await expect(pause).toBeEnabled();
  await expect(page.locator(".automation-status")).toHaveText("실행 중");
  await pause.press("Enter");
  await expect(resume).toBeEnabled();
  await page.locator(".automation-return").click();
  await page.locator(".automation-button").click();
  await page.getByTestId("resume-all-automation").press("Enter");
  await expect(page.getByTestId("pause-all-automation")).toBeEnabled();
  await expect(pause).toBeEnabled();
  await page.evaluate(() => (window as unknown as { restoreList(): Promise<void> }).restoreList());
  // 주기 조회가 회복될 때까지 같은 재개 요청을 다시 보내지 않는다.
  await expect(error).toHaveCount(0);
  const retry = page.getByRole("button", { name: /^이 터미널만 다시 시도 · 검토 · / });
  await retry.press("Enter");
  await expect(phase).toHaveAccessibleName(/AI가 다음 지시를 쓰는 중/);
  await expect(retry).toHaveCount(0);
  expect(await read()).toMatchObject({
    actions: ["pause", "resume", "pause", "resume", "retry_target"],
    rule: { status: "active", targets: [{ in_flight: true, fires: 0 }] },
  });
});
