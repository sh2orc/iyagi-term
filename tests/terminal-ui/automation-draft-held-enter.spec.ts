import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("AI 초안 적용과 재시도에서 Enter를 길게 눌러도 위험 확인창이 취소되지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const calls = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "검토" }, submit: true, pause_on_user_input: true,
    } });
    Object.assign(rule, { status: "paused", rule_revision: "r1" });
    Object.assign(rule.targets[0], { phase: "paused", reason_code: "cli-draft",
      draft_id: "d1", draft_preview: "git push --dry-run origin example" });
    const actions: string[] = [];
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async ({ action }: { action: string }) => {
        actions.push(action);
        throw { code: "BUSY" };
      },
    });
    return actions;
  });
  await page.locator(".automation-button").press("Enter");
  await page.getByRole("button", { name: "초안 검토로" }).press("Enter");
  const warning = page.getByRole("alertdialog", { name: /위험한 명령 확인/ });
  for (const name of ["입력줄에 적용", "같은 초안 적용 재시도"]) {
    await page.getByRole("button", { name, exact: true }).focus();
    await page.keyboard.down("Enter");
    await expect(warning.getByRole("button", { name: name === "입력줄에 적용" ? "취소하고 편집" : "재시도 취소" })).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(warning).toBeVisible({ timeout: 1000 });
    if (name === "입력줄에 적용") await warning.getByRole("button", { name: "위험을 확인하고 입력" }).press("Enter");
    else await page.keyboard.press("Enter");
  }
  await expect(warning).toBeHidden();
  expect(await calls.evaluate(actions => actions)).toEqual(["apply_draft"]);
});
