import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 자동 입력은 잔여량이 있는 다른 코딩 CLI를 기본으로 골라 한도 전환을 예약한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { getManagedRunDeps } = await import("/src/features/workloads/managedRunDeps.ts");
    const state = useWorkbenchStore.getState();
    const pane = Object.values(state.panes)[0];
    useWorkbenchStore.setState({
      panes: {
        ...state.panes,
        [pane.leafId]: {
          ...pane,
          cwd: "/work",
          agent: { ...pane.agent!, agent: "claude", pid: 123, detected_at_ms: 1 },
        },
      },
    });
    if (pane.workloadId) window.__mockDaemon!.client.reportAgent(pane.workloadId, {
      agent: "claude", pid: 123, detected_at_ms: Date.now(),
    });
    getManagedRunDeps()!.probe.listClis = async () => [{
      kind: "codex", program: "/mock/codex", resolvedTarget: null, installForm: "native",
    }];
    (window as unknown as { __mockSubscriptionUsage: () => unknown }).__mockSubscriptionUsage = () => [{
      provider: "codex", displayName: "Codex", status: "ready", reasonCode: null, detail: null, plan: null,
      windows: [{
        id: "5h", label: "5 hours", usedPercent: 50, remainingPercent: 50,
        windowDurationMinutes: 300, resetsAt: null, used: 50, limit: 100,
      }],
      observedAt: Date.now() / 1000,
    }];
    await window.__mockDaemon!.client.automationAiSet({
      base_url: "http://localhost/v1", model: "local", api_key: null,
    });
    Object.assign(window.__mockDaemon!.client, {
      automationAiGet: async () => ({
        config: { base_url: "http://localhost/v1", model: "local", has_key: false }, supports_continuous: true,
      }),
      sessionHandoff: async () => ({
        recent: "existing terminal log", first_seq: "1", last_seq: "1", reader_argv: [],
        source_pid: 123, cwd: "/work", children: [],
      }),
    });
  });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.locator("#automation-goal").fill("한도가 닳아도 작업을 끝내기");
  await expect(page.locator("#automation-handoff")).toHaveValue("auto");
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const pane = Object.values(state.panes)[0];
    useWorkbenchStore.setState({
      panes: {
        ...state.panes,
        [pane.leafId]: {
          ...pane,
          cwd: "/work",
          agent: { agent: "claude", pid: 123, detected_at_ms: Date.now() },
        },
      },
    });
    if (pane.workloadId) window.__mockDaemon!.client.reportAgent(pane.workloadId, {
      agent: "claude", pid: 123, detected_at_ms: Date.now(),
    });
  });
  await page.locator('button[type="submit"]').press("Enter");
  await expect.poll(() => page.evaluate(async () => {
    const rows = await window.__mockDaemon!.client.handoffRules({ action: "list" });
    return rows.map(row => ({ provider: row.provider, status: row.status, ruleId: row.automation_rule_id }));
  })).toMatchObject([{ provider: "codex", status: "armed", ruleId: expect.any(String) }]);
  await expect(page.locator(".automation-rule")).toContainText("한도가 닳아도 작업을 끝내기");
});
