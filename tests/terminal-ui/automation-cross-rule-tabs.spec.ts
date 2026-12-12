import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationUpdateParams } from "../../src/generated/AutomationUpdateParams";
import { prepare } from "../mission-ui/helpers";

test("다른 탭의 AI 규칙과 한 대상이라도 겹치면 중복 전송하지 않고 별도 터미널은 계속 쓴다", async ({ page, context }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const daemon = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const [a, b] = Object.values(useWorkbenchStore.getState().panes).map(pane => pane.sessionId!).sort();
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const make = (name: string, ids: string[]) => client.automationCreate({ spec: {
      name, target: { kind: "sessions", session_ids: ids }, agents: null, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: name }, submit: true, pause_on_user_input: true,
    } });
    const first = await make("선행", [b]);
    const both = await make("두 곳", [b, a]);
    const separate = await make("별도", [a]);
    const labels = new Map([first, both, separate].map(rule => [rule.rule_id, rule.spec.name]));
    const calls: string[] = [];
    const update = client.automationUpdate.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      calls.push(labels.get(params.rule_id) ?? "unknown");
      if (calls.length === 1) await gate;
      return update(params);
    };
    return {
      release,
      list: () => client.automationList(),
      update: (params: AutomationUpdateParams) => client.automationUpdate(params),
      async counts() {
        const { rules } = await client.automationList();
        const fires = (id: string) => rules.find(rule => rule.rule_id === id)!.targets.map(target => target.fires);
        return { calls, first: fires(first.rule_id), both: fires(both.rule_id), separate: fires(separate.rule_id) };
      },
    };
  });

  // 두 탭은 별도 웹뷰와 상태 저장소를 쓰고 같은 모의 데몬에 조회·실행을 요청한다.
  const other = await context.newPage();
  await prepare(other);
  await other.exposeFunction("sharedList", () => daemon.evaluate(d => d.list()));
  await other.exposeFunction("sharedUpdate", (params: AutomationUpdateParams) =>
    daemon.evaluate((d, request) => d.update(request), params));
  await other.evaluate(() => {
    const bridge = window as unknown as {
      sharedList: MockDaemonClient["automationList"];
      sharedUpdate: MockDaemonClient["automationUpdate"];
    };
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.automationList = () => bridge.sharedList();
    client.automationUpdate = params => bridge.sharedUpdate(params);
  });
  await page.locator(".automation-button").click();
  await other.locator(".automation-button").click();
  const first = page.getByRole("button", { name: "지금 보내기 · 선행" });
  const both = other.getByRole("button", { name: "지금 보내기 · 두 곳" });
  const separate = other.getByRole("button", { name: "지금 보내기 · 별도" });
  const counts = () => daemon.evaluate(d => d.counts());
  await expect(both).toBeEnabled();
  await first.press("Enter");
  await expect.poll(async () => (await counts()).calls).toEqual(["선행"]);
  await both.press("Enter");
  await expect(other.locator(".toast")).toContainText("다른 탭의 규칙과 대상 터미널이 겹쳐");
  await expect(both).toBeEnabled();
  expect(await counts()).toEqual({ calls: ["선행"], first: [0], both: [0, 0], separate: [0] });

  // 두 번째 잠금에서 충돌해도 먼저 확보한 터미널을 즉시 돌려준다.
  await separate.press("Enter");
  await expect.poll(counts).toEqual({ calls: ["선행", "별도"], first: [0], both: [0, 0], separate: [1] });
  await daemon.evaluate(d => d.release());
  await expect(first).toBeEnabled();
  expect(await counts()).toEqual({ calls: ["선행", "별도"], first: [1], both: [0, 0], separate: [1] });

  // 거절한 요청을 재생하지 않고 새로 누른 요청만 실행한다.
  await both.press("Enter");
  await expect.poll(counts).toEqual({ calls: ["선행", "별도", "두 곳"], first: [1], both: [1, 1], separate: [1] });
});
