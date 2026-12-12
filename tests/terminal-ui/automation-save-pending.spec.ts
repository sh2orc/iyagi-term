import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("화면을 다시 열어 편집해도 늦은 저장이 최신 AI 목표를 덮어쓰지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const update = client.automationUpdate.bind(client);
    const goals: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.automationUpdate = async params => {
      if (params.spec?.writer) {
        goals.push(params.spec.writer.goal);
        if (goals.length === 1) await pending;
      }
      return update(params);
    };
    return { goals, release, async saved() {
      const { rules } = await client.automationList();
      return rules.map(rule => rule.spec.writer?.goal);
    } };
  });

  const open = page.locator(".automation-button");
  const goal = page.locator("#automation-goal");
  const submit = page.locator('.automation-form button[type="submit"]');
  const card = page.locator(".automation-rule");
  await open.click();
  await page.locator(".automation-ai-intro button").click();
  await goal.fill("원래 목표");
  await submit.click();
  await card.getByRole("button", { name: /^편집/ }).click();
  await goal.fill("가".repeat(1400));
  await submit.click();
  await expect(goal).toBeFocused();
  await expect(goal).toHaveAttribute("aria-invalid", "true");
  expect(await probe.evaluate(p => p.goals)).toEqual([]);

  await goal.fill("첫 저장");
  await submit.click();
  await expect(submit).toBeDisabled();
  await page.locator(".automation-return").click();
  await open.click();
  await expect(goal).toHaveValue("첫 저장");
  await goal.fill("최종 수정");
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(/저장 중/);
  await page.locator(".automation-form").evaluate(form => (form as HTMLFormElement).requestSubmit());
  expect(await probe.evaluate(p => p.goals)).toEqual(["첫 저장"]);

  await probe.evaluate(p => p.release());
  await expect(submit).toBeEnabled();
  await expect(goal).toHaveValue("최종 수정");
  expect(await probe.evaluate(p => p.saved())).toEqual(["첫 저장"]);
  await submit.click();
  await expect(goal).toHaveCount(0);
  expect(await probe.evaluate(p => p.goals)).toEqual(["첫 저장", "최종 수정"]);
  expect(await probe.evaluate(p => p.saved())).toEqual(["최종 수정"]);
});
