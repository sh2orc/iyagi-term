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

test("초안 검토와 위험 확인 모달은 각각 초점을 순환하고 취소 시 호출 단추로 돌아간다", async ({ page }) => {
  const { probe, dialog, editor, review } = await openReview(page);
  const press = (key: string) => page.keyboard.press(key);
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog).toHaveAccessibleDescription(/Enter는 보내지 않으며/);
  const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
  await expect(apply).not.toHaveAttribute("aria-haspopup", "dialog");
  const line = "git push --dry-run origin example";
  await editor.fill(line);
  await press("Shift+Tab");
  await expect(apply).toBeFocused();
  await expect(apply).toHaveAccessibleDescription(/Enter는 보내지 않으며.*git push --dry-run/);
  await expect(apply).toHaveAttribute("aria-haspopup", "dialog");
  await press("Enter");

  const warning = page.getByRole("alertdialog", { name: /위험한 명령 확인/ });
  const cancel = warning.getByRole("button", { name: "취소하고 편집" });
  const confirm = warning.getByRole("button", { name: "위험을 확인하고 입력" });
  const command = warning.locator("pre");
  await expect(warning).toHaveAttribute("aria-modal", "true");
  await expect(warning).toHaveAccessibleDescription(/원격 저장소.*Enter는 보내지 않지만.*git push --dry-run/);
  await expect(confirm).toHaveAccessibleDescription(/원격 저장소.*git push --dry-run/);
  await expect(cancel).toHaveAttribute("aria-keyshortcuts", "Escape");
  await expect(cancel).toBeFocused();
  for (const [key, target] of [
    ["Tab", confirm], ["Tab", command], ["Tab", cancel],
    ["Shift+Tab", command], ["Shift+Tab", confirm], ["Shift+Tab", cancel],
  ] as const) {
    await press(key);
    await expect(target).toBeFocused();
  }
  await press("Enter");
  await expect(warning).toHaveCount(0);
  await expect(apply).toBeFocused();
  await expect(editor).toHaveValue(line);
  await press("Enter");
  await expect(cancel).toBeFocused();
  await press("Tab");
  await expect(confirm).toBeFocused();
  await press("Escape");
  await expect(warning).toHaveCount(0);
  await expect(apply).toBeFocused();
  await press("Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(line);
  await press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(review).toBeFocused();
  await expect(review).toHaveAttribute("aria-haspopup", "dialog");
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});

test("위험 확인에서 명시적으로 선택한 Enter만 모의 초안 적용을 한 번 요청한다", async ({ page }) => {
  const { probe, dialog, editor } = await openReview(page);
  await editor.fill("git push --dry-run origin example");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  const warning = page.getByRole("alertdialog");
  await expect(warning.getByRole("button", { name: "취소하고 편집" })).toBeFocused();
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
  await page.keyboard.press("Tab");
  await expect(warning.getByRole("button", { name: "위험을 확인하고 입력" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(warning).toHaveCount(0);
  const status = dialog.getByRole("status");
  await expect(status).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(status).toBeFocused();
  await probe.evaluate(p => p.finish());
  await expect(status).toContainText("Enter를 보내지 않았습니다");
  expect(await probe.evaluate(p => p.calls)).toEqual(["apply_draft"]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".automation-target")).toBeFocused();
});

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
