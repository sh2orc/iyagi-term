import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("저장 실패 뒤 AI 규칙 복사를 취소하면 수정한 목표와 오류를 유지하고 원래 규칙에 다시 저장한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const edits = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const update = client.automationUpdate.bind(client);
    const attempts: string[] = [];
    client.automationUpdate = async params => {
      attempts.push(params.rule_id);
      if (attempts.length === 1) throw new Error("save offline");
      return update(params);
    };
    return attempts;
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  const submit = page.locator('.automation-form button[type="submit"]');
  await goal.fill("원래 목표");
  await submit.click();
  const card = page.locator(".automation-rule");
  await card.getByRole("button", { name: /^편집/ }).click();
  await goal.fill("검토 후 수정한 목표");
  await submit.click();
  const error = page.locator("#automation-form-error");
  await expect(error).toContainText("save offline");

  const copy = card.getByRole("button", { name: /^복사해서 만들기/ });
  await copy.press("Enter");
  const dialog = page.getByRole("dialog", { name: /복사할까요/ });
  await expect(dialog).toHaveAccessibleDescription(/저장하지 않은 목표/);
  await expect(dialog.getByRole("button", { name: "초안 유지" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(copy).toBeFocused();
  await expect(goal).toHaveValue("검토 후 수정한 목표");
  await expect(error).toContainText("save offline");
  const [id] = await edits.jsonValue();
  await submit.click();
  await expect(goal).toHaveCount(0);
  expect(await edits.jsonValue()).toEqual([id, id]);

  // 편집기가 열리자마자 목표 칸으로 이동하면 다음 프레임에도 초점이 남아야 한다.
  await page.locator(".automation-form").evaluate(form => {
    const observer = new MutationObserver(() => {
      const field = form.querySelector<HTMLTextAreaElement>("#automation-goal");
      if (!field) return;
      observer.disconnect();
      field.focus();
    });
    observer.observe(form, { childList: true, subtree: true });
  });
  await card.getByRole("button", { name: /^편집/ }).click();
  await expect(goal).toHaveValue("검토 후 수정한 목표");
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(goal).toBeFocused();
  await goal.fill("버릴 수정");
  await copy.click();
  await dialog.getByRole("button", { name: "초안 버리고 복사하기" }).click();
  await expect(page.locator("#automation-form-title")).toBeFocused();
  await expect(goal).toHaveValue("검토 후 수정한 목표");
  await expect(card).toHaveCount(1);
  expect(await edits.jsonValue()).toEqual([id, id]);
});
