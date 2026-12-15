import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openReview(page: Page, viewport?: { width: number; height: number }) {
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
        if (action === "regenerate") {
          Object.assign(target, { reason_code: "ai-review-writing", in_flight: true });
        } else {
          target.reason_code = action === "apply_draft" ? "ai-draft-applied" : "ai-draft-discarded";
        }
        delete target.draft_id;
        delete target.draft_preview;
        return structuredClone(rule);
      },
    });
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    return {
      calls, finish,
      invalidate: async () => {
        target.draft_stale = true;
        await useAutomationStore.getState().refresh(client);
      },
      newDraft: async () => {
        Object.assign(target, { reason_code: "cli-draft", in_flight: false, draft_stale: false,
          draft_id: "d2", draft_preview: "new draft" });
        await useAutomationStore.getState().refresh(client);
      },
    };
  });
  await page.locator(".automation-button").press("Enter");
  const review = page.getByRole("button", { name: "초안 검토로" });
  if (viewport) await page.setViewportSize(viewport);
  await review.press("Enter");
  const dialog = page.getByRole("dialog", { name: /초안 검토/ });
  const editor = dialog.getByRole("textbox", { name: "적용할 내용" });
  await expect(editor).toBeFocused();
  return { probe, review, dialog, editor };
}

test("긴 초안 비교 내용을 키보드로 스크롤하고 짧게 고치면 비교 영역을 건너뛴다", async ({ page }) => {
  const { probe, dialog, editor } = await openReview(page);
  const text = "변경한 파일 목록을 확인하세요. ".repeat(48);
  await editor.fill(text);
  const comparison = dialog.getByRole("group", { name: "원안과 달라지는 내용" });
  expect(await comparison.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.keyboard.press("Shift+Tab");
  await expect(comparison).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect.poll(() => comparison.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(text);

  await editor.fill("짧은 수정");
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "입력줄에 적용" })).toBeFocused();
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});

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
  await expect(command).toHaveAccessibleName("입력할 명령");
  await expect(command).toHaveAccessibleDescription(line);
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

test("새 초안 요청 중과 접수 뒤에 같은 편집 칸에서 입력을 이어간다", async ({ page }) => {
  const { probe, review, dialog, editor } = await openReview(page);
  const status = dialog.getByRole("status");
  await editor.fill("my edit");
  await probe.evaluate(p => p.invalidate());
  await dialog.getByRole("button", { name: "새 초안 요청" }).press("Enter");
  await expect(status).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue("my edit");
  await page.keyboard.press("End");
  await page.keyboard.type("-pending");
  await page.keyboard.press("ArrowLeft");
  await probe.evaluate(p => p.finish());
  await expect(status).toContainText("새 초안을 요청했습니다");
  await expect(editor).toBeFocused();
  await expect(editor).toBeEditable();
  await page.keyboard.type("!");
  await expect(editor).toHaveValue("my edit-pendin!g");
  await probe.evaluate(p => p.newDraft());
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("my edit-pendin!g");
  await expect(dialog.getByRole("button", { name: /입력줄에 적용|초안 버리기|새 초안 요청/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await review.press("Enter");
  await expect(editor).toHaveValue("new draft");
  expect(await probe.evaluate(p => p.calls)).toEqual(["regenerate"]);
});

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

test("초안 오류를 고치기 위해 키보드로 도움말을 열면 사용 방법이 버튼 설명으로 전달된다", async ({ page }) => {
  const { dialog, editor, probe } = await openReview(page);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(editor).toHaveAccessibleDescription(/한 줄로 입력하세요/);
  await expect(dialog.getByRole("button", { name: "입력줄에 적용" })).toBeDisabled();
  await page.keyboard.press("Tab");
  await page.keyboard.press("?");
  const help = dialog.getByRole("button", { name: "초안 검토 도움말" });
  await expect(help).toBeFocused();
  await expect(help).toHaveAccessibleDescription(/Tab으로.*Esc는 도움말을 먼저 닫고/);
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "원본으로 되돌리기" })).toBeFocused();
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});

test("적용 거절 뒤 줄바꿈 오류를 고치면 편집 칸의 오류 설명이 재시도 안내로 바뀐다", async ({ page }) => {
  const { dialog, editor } = await openReview(page);
  await page.evaluate(() => {
    window.__mockDaemon!.client.automationUpdate = async () => {
      throw Object.assign(new Error("Rejected"), { code: "INVALID_STATE" });
    };
  });
  const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
  await page.keyboard.press("Shift+Tab");
  await expect(apply).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("같은 초안으로 다시 시도");
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(editor).toHaveAccessibleName("적용할 내용");
  await expect(editor).toHaveAttribute("aria-invalid", "true");
  const error = await editor.evaluate(el => document.getElementById(el.getAttribute("aria-errormessage")!)?.textContent);
  expect(error).toContain("한 줄로 입력하세요");
  await expect(apply).toBeDisabled();
  await expect(editor).toHaveAccessibleDescription(error!);
  await page.keyboard.press("Backspace");
  await expect(editor).toHaveAttribute("aria-invalid", "false");
  await expect(editor).not.toHaveAttribute("aria-errormessage");
  await expect(editor).toHaveAccessibleDescription(/같은 초안으로 다시 시도/);
  await expect(editor).not.toHaveAccessibleDescription(/줄바꿈/);
  await expect(apply).toBeEnabled();
  await expect(editor).toBeFocused();
});

test("새 초안 요청 중 키보드로 이동한 원본 복원 버튼은 응답 뒤에도 초점을 유지한다", async ({ page }) => {
  const { probe, dialog, editor } = await openReview(page);
  await editor.fill("my edit");
  await probe.evaluate(p => p.invalidate());
  await dialog.getByRole("button", { name: "새 초안 요청" }).press("Enter");
  const status = dialog.getByRole("status");
  await expect(status).toBeFocused();
  await expect(status).toContainText("새 초안을 요청하는 중");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "편집 취소" })).toBeDisabled();
  expect(await probe.evaluate(p => p.calls)).toEqual(["regenerate"]);

  await page.keyboard.press("Shift+Tab");
  const restore = dialog.getByRole("button", { name: "원본으로 되돌리기" });
  await expect(restore).toBeFocused();
  await probe.evaluate(p => p.finish());
  await expect(status).toContainText("새 초안을 요청했습니다");
  await expect(restore).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("original");
  expect(await probe.evaluate(p => p.calls)).toEqual(["regenerate"]);
});

test.describe("좁은 초안 검토", () => {
  test.use({ hasTouch: true });

  test("320px에서 긴 초안을 편집하고 도움말과 적용 버튼을 터치할 수 있다", async ({ page }) => {
    const { dialog, editor, probe } = await openReview(page, { width: 320, height: 568 });
    await editor.tap();
    await expect(editor).toBeFocused();
    await page.keyboard.press("End");
    const text = "abcdefghijk".repeat(32);
    await page.keyboard.insertText(text);
    await expect(editor).toHaveValue("original" + text);
    const help = dialog.getByRole("button", { name: "초안 검토 도움말" });
    const apply = dialog.getByRole("button", { name: "입력줄에 적용" });
    await page.keyboard.press("Enter");
    await expect(apply).toBeDisabled();
    await expect(editor).toHaveAccessibleDescription(/한 줄로 입력하세요/);
    await page.keyboard.press("Backspace");
    await expect(apply).toBeEnabled();
    expect(await dialog.evaluate(root => [root, ...root.querySelectorAll("pre, textarea, button")]
      .every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
    const box = await help.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await help.tap();
    await expect(dialog.getByRole("note")).toBeVisible();
    await help.tap();
    await expect(dialog.getByRole("note")).toBeHidden();
    await apply.tap();
    await expect.poll(() => probe.evaluate(p => p.calls)).toEqual(["apply_draft"]);
    await probe.evaluate(p => p.finish());
  });
});
