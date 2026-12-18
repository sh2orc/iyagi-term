import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 규칙을 두 터미널에서 하나로 좁힐 때 저장 전에는 보내지 않고 저장 후 선택한 곳에만 보낸다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(panes).toHaveCount(2);
  const selectedId = await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    return state.panes[state.focusedLeafId].sessionId;
  });
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const update = client.automationUpdate.bind(client);
    const calls: string[] = [];
    client.automationUpdate = async params => {
      calls.push(params.action ?? "save");
      if (calls.length === 1 && params.spec) throw new Error("save offline");
      return update(params);
    };
    return {
      calls,
      async targets() {
        const { rules } = await client.automationList();
        return rules[0].targets.map(target => [target.session_id, target.fires]);
      },
    };
  });

  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator("#automation-goal").fill("선택한 터미널의 작업 검토");
  const boxes = page.locator(".automation-picker-item input");
  await expect(boxes.last()).toBeChecked();
  await boxes.first().check();
  const submit = page.locator('.automation-form button[type="submit"]');
  await submit.click();
  const card = page.locator(".automation-rule");
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  await expect(send).toBeEnabled();
  const before = await probe.evaluate(p => p.targets());
  expect(before).toHaveLength(2);

  await card.getByRole("button", { name: /^편집/ }).click();
  await boxes.first().uncheck();
  await expect(send).toBeDisabled();
  await expect(send).toHaveAccessibleDescription(/저장하거나 편집을 취소/);
  await expect(card.getByText(/자동 입력은 저장된 대상에 계속 적용됩니다/)).toBeVisible();
  await send.evaluate(button => (button as HTMLButtonElement).click());
  await submit.click();
  await expect(page.locator("#automation-form-error")).toContainText("save offline");
  await expect(send).toBeDisabled();
  expect(await probe.evaluate(p => p.calls)).toEqual(["save"]);
  expect(await probe.evaluate(p => p.targets())).toEqual(before);

  await submit.click();
  await expect(send).toBeEnabled();
  await expect(send).not.toHaveAttribute("aria-describedby");
  await send.press("Enter");
  await expect.poll(() => probe.evaluate(p => p.targets())).toEqual([[selectedId, 1]]);
  expect(await probe.evaluate(p => p.calls)).toEqual(["save", "save", "fire_now"]);
});

test("AI 목표를 고친 뒤 저장이 실패해도 이전 목표로 즉시 실행하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const update = client.automationUpdate.bind(client);
    const goals: string[] = [];
    let failSave = true;
    client.automationUpdate = async params => {
      if (params.spec && failSave) {
        failSave = false;
        throw new Error("save offline");
      }
      if (params.action === "fire_now") {
        const { rules } = await client.automationList();
        goals.push(rules.find(rule => rule.rule_id === params.rule_id)!.spec.writer!.goal);
      }
      return update(params);
    };
    return goals;
  });
  const sentGoals = () => probe.evaluate(goals => [...goals]);
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  const submit = page.locator('.automation-form button[type="submit"]');
  await goal.fill("기존 목표");
  await submit.click();
  const card = page.locator(".automation-rule");
  const send = card.getByRole("button", { name: /^지금 보내기/ });
  await card.getByRole("button", { name: /^편집/ }).click();
  await goal.fill("새 목표");
  await expect(send).toBeDisabled();
  await expect(send).toHaveAccessibleDescription(/목표.*저장/);
  await goal.fill("기존 목표");
  await expect(send).toBeEnabled();
  await goal.fill("새 목표");
  await submit.click();
  await expect(page.locator("#automation-form-error")).toContainText("save offline");
  await send.evaluate(button => (button as HTMLButtonElement).click());
  await expect(send).toBeDisabled();
  expect(await sentGoals()).toEqual([]);
  await submit.click();
  await expect(send).toBeEnabled();
  await send.press("Enter");
  await expect.poll(sentGoals).toEqual(["새 목표"]);
});
