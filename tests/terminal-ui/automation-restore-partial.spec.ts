import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import { prepare } from "../mission-ui/helpers";

test("복원한 AI 규칙에 미전송 입력이 남으면 성공한 터미널에 다시 보내지 않는다", async ({ playwright, browserName, baseURL }) => {
  // 데몬의 실행과 대상별 전송 횟수는 웹뷰와 별개로 유지된다.
  const rule: AutomationRule = {
    rule_id: "review", status: "active", created_at_ms: 1, updated_at_ms: 1,
    spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    },
    targets: [
      { session_id: "first", phase: "watching", fires: 0 },
      { session_id: "second", phase: "watching", fires: 0 },
    ],
  };
  const [first, second] = rule.targets;
  const actions: string[] = [];
  async function connect(context: BrowserContext) {
    await context.exposeFunction("readRule", () => rule);
    await context.exposeFunction("runRule", (action: string) => {
      actions.push(action);
      if (action === "fire_now") {
        first.fires++;
        if (second.phase === "watching") Object.assign(second, { in_flight: true, reason_code: "ai-writing" });
      }
      return rule;
    });
    await context.addInitScript(() => {
      const bridge = window as unknown as {
        readRule(): Promise<AutomationRule>;
        runRule(action: string): Promise<AutomationRule>;
      };
      let harness: { client: MockDaemonClient };
      Object.defineProperty(window, "__mockDaemon", {
        configurable: true,
        get: () => harness,
        set(value) {
          harness = value;
          const { client } = harness;
          client.automationList = async () => ({ rules: [await bridge.readRule()], history: [] });
          client.automationUpdate = params => bridge.runRule(params.action ?? "edit");
        },
      });
    });
  }
  async function open(page: Page) {
    // 새로고침이나 재시작으로 자동 입력 화면이 복원되면 툴바는 숨겨진다.
    const launcher = page.locator(".automation-button:visible");
    await expect(launcher.or(page.locator(".automation-page:visible")).first()).toBeVisible();
    if (await launcher.isVisible()) await launcher.click();
    const card = page.locator(".automation-rule");
    const send = card.getByRole("button", { name: /^지금 보내기/ });
    await expect(send).toBeVisible();
    return { card, send };
  }
  const profile = await mkdtemp(join(tmpdir(), "iyagi-partial-"));
  const launch = () => playwright[browserName].launchPersistentContext(profile, { headless: true, baseURL });
  let context = await launch();
  try {
    await connect(context);
    const page = context.pages()[0];
    await prepare(page);
    const original = await open(page);
    await original.send.press("Enter");
    await expect(original.card).toContainText("AI가 다음 지시를 쓰는 중");

    await page.reload();
    const running = await open(page);
    await expect(running.card).toContainText("AI가 다음 지시를 쓰는 중");
    await expect(running.send).toBeDisabled();
    expect(actions).toEqual(["fire_now"]);

    await context.close();
    Object.assign(second, { phase: "paused", in_flight: false, reason_code: "left-unsent" });
    context = await launch();
    await connect(context);
    const restored = context.pages()[0];
    await restored.goto(baseURL!);
    const { card, send } = await open(restored);
    await expect(card.locator(".automation-target-fires")).toHaveText(["1회", "0회"]);
    await expect(card).toContainText("Enter를 보내지 못해");
    await expect(send).toBeDisabled();
    await expect(send).toHaveAccessibleDescription(/중복 전송.*입력 줄/);
    await send.evaluate(button => (button as HTMLButtonElement).click());
    expect(actions).toEqual(["fire_now"]);
    expect(first.fires).toBe(1);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
