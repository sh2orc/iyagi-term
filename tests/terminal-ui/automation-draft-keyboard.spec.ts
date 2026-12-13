import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openReview(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "private" }, submit: true, pause_on_user_input: true,
    } });
    Object.assign(rule, { status: "paused", rule_revision: "r1" });
    const target = rule.targets[0];
    Object.assign(target, { phase: "paused", reason_code: "cli-draft", draft_id: "d1", draft_preview: "original" });
    const calls: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async ({ action }: { action: string }) => {
        calls.push(action);
        await gate;
        target.reason_code = action === "apply_draft" ? "ai-draft-applied" : "ai-draft-discarded";
        delete target.draft_id;
        delete target.draft_preview;
        return structuredClone(rule);
      },
    });
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    return { calls, finish, invalidate: async () => {
      target.draft_stale = true;
      await useAutomationStore.getState().refresh(client);
    } };
  });
  await page.locator(".automation-button").press("Enter");
  const review = page.getByRole("button", { name: "초안 검토로" });
  await review.press("Enter");
  const dialog = page.getByRole("dialog", { name: /초안 검토/ });
  const editor = dialog.getByRole("textbox", { name: "적용할 내용" });
  await expect(editor).toBeFocused();
  return { probe, review, dialog, editor };
}

for (const action of ["apply_draft", "discard_draft"] as const) {
  test(`초안 편집부터 ${action} 결과 닫기까지 키보드 초점을 유지한다`, async ({ page }) => {
    const { probe, review, dialog, editor } = await openReview(page);
    const status = dialog.getByRole("status");
    const press = (key: string) => page.keyboard.press(key);
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(editor).toHaveAccessibleDescription(/Enter는 보내지 않으며/);
    await expect(status).toHaveAttribute("aria-live", "polite");
    await press("Escape");
    await expect(review).toBeFocused();
    await press("Space");
    await expect(editor).toBeFocused();
    await press("Tab");
    await expect(dialog.getByRole("button", { name: "편집 취소" })).toBeFocused();
    await press("Enter");
    await expect(review).toBeFocused();
    await press("Enter");
    await expect(editor).toBeFocused();
    await press("End");
    await page.keyboard.type("-edited");
    await expect(editor).toHaveValue("original-edited");
    await press("Shift+Tab");
    const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
    await expect(apply).toBeFocused();
    await press("Tab");
    await expect(editor).toBeFocused();
    await press("Shift+Tab");
    if (action === "discard_draft") {
      await press("Shift+Tab");
      await expect(dialog.getByRole("button", { name: "초안 버리기" })).toBeFocused();
    }
    await press("Enter");
    await expect(status).toHaveText("처리 중…");
    for (const key of ["Tab", "Shift+Tab", "Escape"]) {
      await press(key);
      expect(await dialog.evaluate(d => document.hasFocus() && d.contains(document.activeElement))).toBe(true);
    }
    await probe.evaluate(p => p.finish());
    await expect(status).toContainText(action === "apply_draft" ? "Enter를 보내지 않았습니다" : "초안을 버렸습니다");
    await expect(review).toHaveCount(0);
    for (const key of ["Shift+Tab", "Tab", "Shift+Tab"]) {
      await press(key);
      await expect(dialog.getByRole("button", { name: "닫기" })).toBeFocused();
    }
    await press(action === "apply_draft" ? "Enter" : "Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".automation-target")).toBeFocused();
    expect(await probe.evaluate(p => p.calls)).toEqual([action]);
  });
}

test("초점이 있는 적용 버튼이 비활성화되면 편집 내용과 키보드 초점을 보존한다", async ({ page }) => {
  const { probe, review, dialog, editor } = await openReview(page);
  await page.keyboard.press("End");
  await page.keyboard.type("-edited");
  await page.keyboard.press("Shift+Tab");
  const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
  await expect(apply).toBeFocused();
  await probe.evaluate(p => p.invalidate());
  await expect(apply).toBeDisabled();
  await expect(dialog.getByRole("status")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("original-edited");
  await expect(editor).toHaveAccessibleDescription(/바뀌어 적용할 수 없습니다/);
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "초안 버리기" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await editor.fill("first\nsecond");
  await expect(editor).toHaveAccessibleDescription(/바뀌어 적용할 수 없습니다.*한 줄/);
  await editor.fill("token=hidden-example");
  await expect(editor).toHaveValue("");
  await expect(editor).toHaveAccessibleDescription(/바뀌어 적용할 수 없습니다.*민감한 값/);
  await expect(dialog).not.toContainText("hidden-example");
  await editor.fill("fixed");
  await expect(editor).not.toHaveAttribute("aria-errormessage");
  await expect(editor).toHaveAccessibleDescription(/바뀌어 적용할 수 없습니다/);
  await expect(apply).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(review).toBeFocused();
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});
