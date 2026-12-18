import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function openReview(page: Page, viewport?: { width: number; height: number }, original = "original") {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async original => {
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "검토", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "private" }, submit: true, pause_on_user_input: true,
    } });
    Object.assign(rule, { status: "paused", rule_revision: "r1" });
    const target = rule.targets[0];
    Object.assign(target, { phase: "paused", reason_code: "cli-draft", draft_id: "d1", draft_preview: original });
    const calls: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async ({ action, draft_id, draft_text }: { action: string; draft_id?: string; draft_text?: string }) => {
        calls.push(action);
        await gate;
        if (action === "regenerate") {
          Object.assign(target, { reason_code: "ai-review-writing", in_flight: true });
        } else {
          target.reason_code = action === "apply_draft" ? "ai-draft-applied" : "ai-draft-discarded";
        }
        delete target.draft_id;
        delete target.draft_preview;
        if (action === "apply_draft") {
          const data = new TextEncoder().encode(`apply_draft\0${draft_id}\0${draft_text}`);
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
          return { ...structuredClone(rule), applied_draft_key: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") };
        }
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
  }, original);
  await page.locator(".automation-button").press("Enter");
  const review = page.getByRole("button", { name: "초안 검토로" });
  if (viewport) await page.setViewportSize(viewport);
  await review.press("Enter");
  const dialog = page.getByRole("dialog", { name: /초안 검토/ });
  const editor = dialog.getByRole("textbox", { name: "적용할 내용" });
  await expect(editor).toBeFocused();
  return { probe, review, dialog, editor };
}

test("한 줄 AI 초안에서 Home으로 맨 앞에 지시문을 덧붙인다", async ({ page }) => {
  const { editor, probe } = await openReview(page);
  await expect(editor).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Home");
  await page.keyboard.insertText("검토 후 ");
  await expect(editor).toHaveValue("검토 후 original", { timeout: 1000 });
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});

for (const method of ["범위 교체", "입력 이벤트"] as const) {
  test(`초안 ${method} 후 도움말과 이어 쓰기·실행 취소·다시 실행에서 편집값과 비교가 일치한다`, async ({ page }) => {
    const { editor, dialog, probe } = await openReview(page);
    await editor.evaluate((field: HTMLTextAreaElement, method) => {
      field.setSelectionRange(2, 5);
      if (method === "범위 교체") field.setRangeText("ABC", 2, 5, "end");
      else {
        field.value = "orABCnal";
        field.setSelectionRange(5, 5);
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      }
    }, method);
    const check = async (value: string) => {
      await expect(editor).toHaveValue(value);
      await expect(dialog.locator("ins")).toHaveText(value);
    };
    await dialog.locator("button[aria-expanded]").click();
    await editor.focus();
    await check("orABCnal");
    await page.keyboard.type("z");
    await check("orABCznal");
    await page.evaluate(() => document.execCommand("undo"));
    await check("orABCnal");
    await page.evaluate(() => document.execCommand("redo"));
    await check("orABCznal");
    expect(await probe.evaluate(p => p.calls)).toEqual([]);
  });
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

test("초안 검토와 적용·버리기 확인 전환 시 접근성 트리에 최상위 창과 그 제목·설명만 노출한다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium 접근성 트리를 CDP로 확인한다.");
  const session = await page.context().newCDPSession(page);
  await session.send("Accessibility.enable");
  const { editor, review, probe } = await openReview(page);
  const exposed = async () => (await session.send("Accessibility.getFullAXTree")).nodes.filter(node => !node.ignored);
  const check = async (role: "dialog" | "alertdialog", title: RegExp, description: RegExp, focus: string) => {
    const nodes = await exposed();
    const dialogs = nodes.filter(node => ["dialog", "alertdialog"].includes(node.role?.value));
    expect(dialogs).toHaveLength(1);
    const [current] = dialogs;
    const property = (name: string) => current.properties?.find(p => p.name === name)?.value;
    expect(current.role?.value).toBe(role);
    expect(current.name?.value).toMatch(title);
    expect(current.description?.value).toMatch(description);
    expect(property("modal")?.value).toBe(true);
    const heading = nodes.find(node => node.role?.value === "heading" && node.name?.value === current.name?.value);
    expect(heading?.backendDOMNodeId).toBeDefined();
    expect(property("labelledby")?.relatedNodes?.[0].backendDOMNodeId).toBe(heading?.backendDOMNodeId);
    expect(property("describedby")?.relatedNodes?.length).toBeGreaterThan(0);
    expect(nodes.some(node => node.role?.value === "main")).toBe(false);
    expect(nodes.some(node => node.role?.value === "textbox")).toBe(role === "dialog");
    expect(nodes.find(node => node.properties?.some(p => p.name === "focused" && p.value.value) &&
      node.role?.value !== "RootWebArea")?.name?.value).toBe(focus);
  };
  const checkReview = (focus: string) => check("dialog", /^초안 검토 · .+/, /Enter는 보내지 않으며/, focus);
  await checkReview("적용할 내용");
  await editor.fill("git push --dry-run origin example");
  for (const [button, title, description, cancel] of [
    ["입력줄에 적용", /^위험한 명령 확인 · .+/, /원격 저장소.*git push --dry-run origin example/, "취소하고 편집"],
    ["초안 버리기", /^수정한 초안을 버릴까요\? · .+/, /되돌릴 수 없습니다.*아무것도 입력되지 않습니다/, "검토로 돌아가기"],
  ] as const) {
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await check("alertdialog", title, description, cancel);
    await page.keyboard.press("Escape");
    await checkReview(button);
  }
  await page.keyboard.press("Escape");
  await expect(review).toBeFocused();
  const roles = (await exposed()).map(node => node.role?.value);
  expect(roles).toContain("main");
  expect(roles).not.toContain("dialog");
  expect(roles).not.toContain("alertdialog");
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});

test("위험 확인 중 명령이 바뀌면 확정을 차단하고 수정한 초안에 초점을 돌린다", async ({ page }) => {
  const { dialog, editor, probe } = await openReview(page, undefined, "git push origin main");
  await dialog.getByRole("button", { name: "입력줄에 적용" }).press("Enter");
  const warning = page.getByRole("alertdialog", { name: /위험한 명령 확인/ });
  await expect(warning).toBeVisible();
  await page.locator("dialog.automation-draft-review textarea").evaluate((field: HTMLTextAreaElement) => {
    field.setRangeText("topic", field.value.indexOf("main"), field.value.length, "end");
  });
  await warning.getByRole("button", { name: "위험을 확인하고 입력" }).press("Enter");
  await expect(warning).toHaveCount(0);
  await expect(editor).toHaveValue("git push origin topic");
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
  await expect(editor).toBeFocused();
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
      await editor.evaluate((field: HTMLTextAreaElement) => field.setRangeText("corrected", 0, field.value.length));
      await press("Enter");
      const warning = page.getByRole("alertdialog");
      await expect(warning.getByRole("button", { name: "검토로 돌아가기" })).toBeFocused();
      await press("Escape");
      await expect(editor).toHaveValue("corrected");
      await expect(dialog.getByRole("button", { name: "초안 버리기" })).toBeFocused();
      await press("Enter");
      await press("Tab");
      await expect(warning.getByRole("button", { name: "수정한 초안 버리기" })).toBeFocused();
      expect(await probe.evaluate(p => p.calls)).toEqual([]);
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
    const close = dialog.getByRole("button", { name: "닫기" });
    const undo = dialog.getByRole("button", { name: "초안 적용 되돌리기" });
    await expect(undo).toHaveCount(action === "apply_draft" ? 1 : 0);
    const last = action === "apply_draft" ? undo : close;
    for (const [key, target] of [
      ["Shift+Tab", last], ["Tab", close], ["Shift+Tab", last], ["Tab", close],
    ] as const) {
      await press(key);
      await expect(target).toBeFocused();
    }
    await press(action === "apply_draft" ? "Enter" : "Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".automation-target")).toBeFocused();
    expect(await probe.evaluate(p => p.calls)).toEqual([action]);
  });
}

test("새 초안 재시도 응답이 범위 교체 직후 도착해도 최신 편집을 유지한다", async ({ page }) => {
  const { probe, dialog, editor } = await openReview(page);
  await editor.fill("edited");
  await probe.evaluate(p => p.invalidate());
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const update = client.automationUpdate;
    client.automationUpdate = async () => {
      client.automationUpdate = update;
      throw Object.assign(new Error("Rejected"), { code: "REVISION_CONFLICT" });
    };
  });
  const renew = dialog.getByRole("button", { name: "새 초안 요청" });
  await renew.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("새 초안을 요청할 수 없습니다");
  await expect(editor).toHaveValue("edited");
  await renew.press("Enter");
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await editor.evaluate((field: HTMLTextAreaElement, p) => {
    field.setRangeText("latest", 0, field.value.length, "end");
    p.finish();
  }, probe);
  await expect(dialog.getByRole("status")).toContainText("새 초안을 요청했습니다");
  await expect(editor).toHaveValue("latest", { timeout: 1000 });
  await expect(dialog.locator("ins")).toHaveText("latest");
  expect(await probe.evaluate(p => p.calls)).toEqual(["regenerate"]);
});

for (const timing of ["접수 전", "접수 후"] as const) {
  test(`새 초안 요청 ${timing}에 범위 교체와 동시에 새 초안이 도착해도 편집을 유지한다`, async ({ page }) => {
    const { probe, dialog, editor } = await openReview(page);
    await probe.evaluate(p => p.invalidate());
    await dialog.getByRole("button", { name: "새 초안 요청" }).press("Enter");
    await editor.fill("user value");
    if (timing === "접수 후") {
      await probe.evaluate(p => p.finish());
      await expect(dialog.getByRole("status")).toContainText("새 초안을 요청했습니다");
    }
    await editor.evaluate((field: HTMLTextAreaElement, p) => {
      field.setRangeText("change", 5, 10, "end");
      return p.newDraft();
    }, probe);
    if (timing === "접수 전") await probe.evaluate(p => p.finish());
    await expect(editor).toHaveValue("user change");
    await expect(dialog.locator("ins")).toHaveText("user change");
    await expect(editor).toBeFocused();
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

test("연결이 끊겨 새 초안 재시도 버튼이 사라져도 안내에서 편집을 이어가고 취소할 수 있다", async ({ page }) => {
  const { probe, dialog, editor } = await openReview(page);
  await editor.fill("my edit");
  await probe.evaluate(p => p.invalidate());
  await page.evaluate(() => {
    window.__mockDaemon!.client.automationUpdate = async () => {
      throw Object.assign(new Error("Rejected"), { code: "REVISION_CONFLICT" });
    };
  });
  const retry = dialog.getByRole("button", { name: "새 초안 요청" });
  await retry.press("Enter");
  const status = dialog.getByRole("status");
  await expect(status).toContainText("새 초안을 요청할 수 없습니다");
  await retry.focus();
  await page.evaluate(async () => {
    const { publishTransportStatus } = await import("/src/features/daemon/transportFeed.ts");
    publishTransportStatus({ connected: false, generation: 1 });
  });
  await expect(retry).toHaveCount(0);
  await expect(status).toBeFocused({ timeout: 1500 });
  await expect(status).toContainText("재연결");
  await page.keyboard.press("Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("my edit");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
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

  test("320×667에서 긴 초안의 커서와 도움말을 펼친 뒤의 작업 버튼이 보인다", async ({ page }) => {
    const original = "변경 파일을 확인하세요. ".repeat(48) + "끝";
    const { dialog, editor, probe } = await openReview(page, { width: 320, height: 667 }, original);
    await expect(editor).toHaveValue(original);
    expect(await editor.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await page.keyboard.press("End");
    expect.soft(await editor.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Home");
    expect(await editor.evaluate(el => el.scrollTop)).toBe(0);
    await page.keyboard.press("End");
    await page.keyboard.insertText(" 검토");
    await expect(editor).toHaveValue(original + " 검토");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
    const help = dialog.getByRole("button", { name: "초안 검토 도움말" });
    await expect(help).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("note")).toBeVisible();
    await expect(help).toBeFocused();
    for (const button of await dialog.locator("footer button").all()) {
      await expect(button).toBeInViewport({ ratio: 1, timeout: 1500 });
    }
    await page.keyboard.press("Escape");
    await expect(dialog.getByRole("note")).toHaveCount(0);
    await expect(help).toBeFocused();
    expect(await probe.evaluate(p => p.calls)).toEqual([]);
  });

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
for (const action of ["초안 버리기", "입력줄에 적용"]) {
  test(`${action} 확인에서 Enter로 취소한 뒤 키를 계속 눌러도 확인창이 다시 열리지 않는다`, async ({ page }) => {
    const { probe, dialog, editor } = await openReview(page);
    const text = "git push --dry-run origin example";
    await editor.fill(text);
    const button = dialog.getByRole("button", { name: action, exact: true });
    await button.focus();
    await page.keyboard.down("Enter");
    const warning = page.getByRole("alertdialog");
    const cancel = warning.getByRole("button", { name: action === "초안 버리기" ? "검토로 돌아가기" : "취소하고 편집" });
    await expect(cancel).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(cancel).toBeFocused();
    await page.keyboard.down("Enter");
    await expect(button).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(warning).toHaveCount(0);
    await expect(editor).toHaveValue(text);
    expect(await probe.evaluate(p => p.calls)).toEqual([]);
  });
}

for (const replace of [false, true]) {
  test(`AI 초안 삽입 시 복원된 본문에 초점을 맞추고 ${replace ? "선택한 부분만 바꾼다" : "커서 위치에 추가한다"}`, async ({ page }) => {
    const { dialog, probe } = await openReview(page, undefined, "AI 결과");
    await page.evaluate(async () => {
      const path = "/src/store/projectFiles.ts";
      const { writeFileDraft }: typeof import("../../src/store/projectFiles") = await import(path);
      await writeFileDraft("default", { name: "note.txt", text: "앞😀수정 중" });
    });
    await dialog.getByRole("button", { name: "편집기에 삽입…" }).press("Enter");
    const files = page.locator(".projects details");
    const body = files.getByRole("textbox", { name: "파일 내용" });
    await expect(body).toHaveValue("앞😀수정 중");
    await expect(body).toBeFocused();
    await body.evaluate((field: HTMLTextAreaElement, end) => field.setSelectionRange(3, end, "backward"), replace ? 5 : 3);
    await page.keyboard.press("Tab");
    await expect(files.getByRole("button", { name: "편집기에 삽입", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(body).toHaveValue(replace ? "앞😀AI 결과 중" : "앞😀AI 결과수정 중");
    await expect(body).toBeFocused();
    expect(await body.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd])).toEqual([8, 8]);
    expect(await probe.evaluate(p => p.calls)).toEqual([]);
  });

  test(`AI 초안을 편집기에 삽입해 ${replace ? "선택 영역을 교체" : "커서에 추가"}하고 한 번에 되돌린다`, async ({ page }) => {
    const { probe, dialog, editor } = await openReview(page, undefined, "AI 결과");
    await page.evaluate(async () => {
      const path = "/src/store/projectFiles.ts";
      const { saveFile }: typeof import("../../src/store/projectFiles") = await import(path);
      await saveFile("default", "note.txt", "left middle right");
      await saveFile("default", "other.txt", "untouched");
    });
    const text = replace ? "수정한 결과" : "AI 결과";
    if (replace) await editor.fill(text);
    await dialog.getByRole("button", { name: "편집기에 삽입…" }).press("Enter");
    const files = page.locator(".projects details");
    await files.getByRole("button", { name: "note.txt" }).click();
    const body = files.getByRole("textbox", { name: "파일 내용" });
    await expect(body).toHaveValue("left middle right");
    // 직전 타이핑까지 한꺼번에 취소하면 안 된다.
    await body.focus();
    await body.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(5, 5));
    await page.keyboard.type("X");
    const before = "left Xmiddle right";
    const end = replace ? 12 : 6;
    const selection = () => body.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd]);
    if (replace) await body.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 12, "backward"));
    const insert = files.getByRole("button", { name: "편집기에 삽입", exact: true });
    if (replace) await insert.press("Enter");
    else await insert.click();
    const expected = before.slice(0, 6) + text + before.slice(end);
    await expect(body).toHaveValue(expected);
    await expect(body).toBeFocused();
    expect(await selection()).toEqual([6 + text.length, 6 + text.length]);
    await expect(insert).toHaveCount(0);
    const draft = () => page.evaluate(async () => {
      const path = "/src/store/projectFiles.ts";
      return (await import(path)).readFileDraft("default");
    });
    await expect.poll(draft).toMatchObject({ name: "note.txt", text: expected });
    await page.keyboard.press("ControlOrMeta+z");
    await expect(body).toHaveValue(before);
    expect(await selection()).toEqual([6, end]);
    await expect.poll(draft).toMatchObject({ name: "note.txt", text: before });
    if (replace) await page.evaluate(() => document.execCommand("redo"));
    else await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(body).toHaveValue(expected);
    await expect(body).toBeFocused();
    expect(await selection()).toEqual([6 + text.length, 6 + text.length]);
    await expect.poll(draft).toMatchObject({ name: "note.txt", text: expected });
    await page.keyboard.press("ControlOrMeta+z");
    await expect(body).toHaveValue(before);
    expect(await selection()).toEqual([6, end]);
    expect(await probe.evaluate(p => p.calls)).toEqual([]);
  });
}
