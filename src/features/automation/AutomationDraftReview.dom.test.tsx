import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { sha256Hex } from "../daemon/sha256";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { clearTerminalActivity, recordSessionOutput } from "../terminal/activity";
import type { TerminalRegistry } from "../terminal/registry";
import { AutomationDraftReview, captureDraft } from "./AutomationDraftReview";
import type { AutomationPageClient } from "./AutomationPage";
import { useAutomationStore } from "./automationStore";

function setup(terminalLine?: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const trigger = document.body.appendChild(document.createElement("button"));
  trigger.focus();
  const root = createRoot(host);
  const { panes } = useWorkbenchStore.getState();
  const pane = {
    phase: "live", sessionId: "s", viewId: "local", leafId: "local", workloadId: "w",
    title: "zsh", cwd: null, error: null, usage: null, flowBlocked: false,
  } as const;
  useWorkbenchStore.setState({ panes: {
    remote: { ...pane, leafId: "remote", viewId: "remote", hostId: "remote" }, local: pane,
  } });
  const get = vi.fn(() => ({ terminal: { buffer: { active: {
    baseY: 7, cursorY: 3, getLine: (n: number) => ({ translateToString: () => terminalLine ?? "terminal " + n }),
  } } } }));
  const update = vi.fn().mockResolvedValue({});
  const client = { automationUpdate: update } as unknown as AutomationPageClient;
  vi.spyOn(useAutomationStore.getState(), "refresh").mockResolvedValue();
  const proto = Object.getPrototypeOf(document.createElement("dialog"));
  const show = proto.showModal;
  const close = proto.close;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute("open"); };
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    trigger.remove();
    proto.showModal = show;
    proto.close = close;
    useWorkbenchStore.setState({ panes });
    useI18nStore.setState({ language });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const target = { session_id: "s", phase: "paused", reason_code: "cli-draft", fires: 0,
    draft_id: "one", draft_preview: "original" } as const;
  const rule = { rule_id: "r", rule_revision: "v", status: "paused", targets: [target] } as AutomationRuleSnapshot;
  const draft = captureDraft(rule, "s", { get } as unknown as TerminalRegistry)!;
  const render = (current = rule) => act(() => root.render(
    <AutomationDraftReview draft={draft} rules={[current]} client={client} label="zsh" onClose={() => root.render(null)} />,
  ));
  render();
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!;
  return { host, button, get, update, render, rule, target, trigger };
}

function edit(input: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("초안 검토는 설명과 편집 칸을 연결하고 비활성 단추를 건너뛰며 취소 후 호출 위치로 돌아간다", () => {
  const { host, button, update, trigger } = setup();
  const dialog = host.querySelector("dialog")!;
  const editor = dialog.querySelector("textarea")!;
  const status = dialog.querySelector('[role="status"]')!;
  const apply = button("입력줄에 적용");
  expect(document.activeElement).toBe(editor);
  expect(editor.closest("label")!.htmlFor).toBe(editor.id);
  for (const control of [dialog, editor, apply]) expect(control.getAttribute("aria-describedby")).toBe(status.id);
  const tab = (shiftKey = false) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
  });
  tab(true);
  expect(document.activeElement).toBe(apply);
  tab();
  expect(document.activeElement).toBe(editor);
  edit(editor, "one\ntwo");
  expect(editor.getAttribute("aria-invalid")).toBe("true");
  expect(apply.disabled).toBe(true);
  tab(true);
  expect(document.activeElement).toBe(button("초안 버리기"));
  act(() => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(host.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(update).not.toHaveBeenCalled();
});

function pressKey(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  act(() => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

function pressEscape(options: KeyboardEventInit = {}) {
  return pressKey("Escape", options);
}

it("초안의 ? 도움말은 편집 입력과 구분하며 Esc로 수정값과 호출 위치를 복원한다", () => {
  const { host, button, update, trigger } = setup();
  const editor = setDraft(host, "echo why?");
  const help = host.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="?"]')!;
  const apply = button("입력줄에 적용");
  expect(pressKey("?", { shiftKey: true })).toBe(false);
  apply.focus();
  for (const modifier of [{ ctrlKey: true }, { isComposing: true }, { repeat: true }]) {
    expect(pressKey("?", modifier)).toBe(false);
  }
  expect(help.getAttribute("aria-expanded")).toBe("false");
  expect(pressKey("?", { shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(help);
  const note = host.querySelector('[role="note"]')!;
  expect(note.textContent).toContain("Esc");
  expect(help.getAttribute("aria-controls")).toBe(note.id);
  expect(help.getAttribute("aria-describedby")).toBe(note.id);
  expect(help.getAttribute("aria-expanded")).toBe("true");
  expect(pressEscape()).toBe(true);
  expect(note.isConnected).toBe(false);
  expect(document.activeElement).toBe(apply);
  expect(host.querySelector("ins")?.textContent).toBe("echo why?");
  expect(editor.value).toBe("echo why?");
  expect(pressEscape()).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(update).not.toHaveBeenCalled();
});

it("도움말을 연 뒤 적용이 막히면 비활성 버튼 대신 편집 칸에 초점을 돌린다", () => {
  const { host, button, render, rule, target, update } = setup();
  button("입력줄에 적용").focus();
  expect(pressKey("?")).toBe(true);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(pressKey("?")).toBe(true);
  expect(document.activeElement).toBe(host.querySelector("textarea"));
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("위험 확인과 초안 검토를 Esc 한 번에 한 단계씩 닫고 각 호출 위치로 돌아간다", () => {
  const { host, button, update, trigger } = setup();
  const editor = setDraft(host, "git reset --hard");
  const comparison = document.getElementById(editor.getAttribute("aria-details")!)!;
  expect(comparison.querySelector("ins")?.textContent).toBe(editor.value);
  expect(document.getElementById(comparison.getAttribute("aria-labelledby")!)?.textContent).toBeTruthy();
  const restore = button("원본으로 되돌리기");
  expect(restore.getAttribute("aria-controls")).toBe(editor.id);
  expect(restore.getAttribute("aria-details")).toBe(comparison.id);
  const apply = button("입력줄에 적용");
  act(() => { apply.click(); });
  expect(document.activeElement).toBe(button("취소하고 편집"));
  expect(pressEscape()).toBe(true);
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(apply);
  expect(pressEscape({ repeat: true })).toBe(true);
  expect(document.activeElement).toBe(apply);
  pressTab();
  expect(document.activeElement).toBe(editor);
  expect(pressEscape({ isComposing: true })).toBe(false);
  expect(editor.isConnected).toBe(true);
  expect(pressEscape()).toBe(true);
  expect(host.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(update).not.toHaveBeenCalled();
});

it("숨겨진 호출 단추에는 초점을 복원하지 않는다", () => {
  const { trigger, host } = setup();
  trigger.hidden = true;
  const focus = vi.spyOn(trigger, "focus");
  expect(pressEscape()).toBe(true);
  expect(host.querySelector("dialog")).toBeNull();
  expect(focus).not.toHaveBeenCalled();
});

it("초안에서 End는 한 줄의 끝으로 이동하고 조합·선택 확장·여러 줄 편집에는 개입하지 않는다", () => {
  const { host, update } = setup();
  const editor = host.querySelector("textarea")!;
  const end = (options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true, ...options });
    act(() => { editor.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  edit(editor, "검토할 초안");
  editor.setSelectionRange(0, 0);
  expect(end()).toBe(true);
  expect(editor.selectionStart).toBe(editor.value.length);
  expect(editor.selectionEnd).toBe(editor.value.length);
  expect(end({ shiftKey: true })).toBe(false);
  expect(end({ isComposing: true })).toBe(false);
  edit(editor, "first\nsecond");
  expect(end()).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it.each([
  ["   ", "공백 외에"],
  ["가😀\n나", "3번째 문자가 줄바꿈"],
  ["가\u2028나", "2번째 문자가 줄바꿈"],
  ["가😀\t나", "3번째 문자는 제어 문자(U+0009)"],
  ["abc\u2066def", "4번째 문자는 제어 문자(U+2066)"],
])("초안 편집 오류를 구분하고 고치면 적용을 허용한다 (%s)", (text, reason) => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, text);
  const error = document.getElementById(editor.getAttribute("aria-errormessage")!);
  expect(error?.textContent).toContain(reason);
  expect(button("입력줄에 적용").disabled).toBe(true);
  edit(editor, "수정 완료");
  expect(editor.hasAttribute("aria-errormessage")).toBe(false);
  expect(button("입력줄에 적용").disabled).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("한글 초안의 UTF-8 초과 바이트를 알리고 4,096바이트까지 허용한다", () => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  const limit = "가".repeat(1365) + "a";
  edit(editor, limit + "한");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("3바이트 이상 줄이세요");
  expect(button("입력줄에 적용").disabled).toBe(true);
  act(() => useI18nStore.setState({ language: "en" }));
  edit(editor, limit + "b");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("4,096-byte limit by 1 byte.");
  edit(editor, limit);
  expect(editor.getAttribute("aria-invalid")).toBe("false");
  expect(button("Insert into input line").disabled).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it("민감한 터미널 줄과 편집값은 숨기고 원본을 복원하기 전에는 적용을 막는다", () => {
  const { host, button, update, rule, target } = setup("password=private-line");
  const editor = host.querySelector("textarea")!;
  expect(host.querySelector("pre")!.textContent).toBe("[redacted]");
  expect(captureDraft({ ...rule, targets: [{ ...target, draft_preview: "token=private-original" }] }, "s")).toBeNull();
  edit(editor, "api_key=private-edit");
  expect(editor.value).toBe("");
  expect(host.innerHTML).not.toContain("private-");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("민감한 값");
  expect(button("입력줄에 적용").disabled).toBe(true);
  act(() => { button("원본으로 되돌리기").click(); });
  expect(button("직전 수정본으로 돌아가기")).toBeUndefined();
  expect(editor.value).toBe("original");
  expect(document.activeElement).toBe(editor);
  expect(button("입력줄에 적용").disabled).toBe(false);
  expect(update).not.toHaveBeenCalled();
});

it.each(["입력줄에 적용", "초안 버리기"])("%s에 초점이 있을 때 초안이 무효화되면 상태 안내에서 검토를 이어간다", action => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "revised");
  const control = button(action);
  control.focus();
  expect(document.activeElement).toBe(control);
  const changed = action === "입력줄에 적용" ? { draft_stale: true } : { draft_id: "replacement" };
  render({ ...rule, targets: [{ ...target, ...changed }] });
  expect(control.disabled).toBe(true);
  const status = host.querySelector('[role="status"]')!;
  // 초안 자체가 교체된 경우("초안 버리기" 쪽)는 "터미널을 확인하세요"가 아니라 더 이상 현재 초안이 아님을 알린다.
  expect(status.textContent).toContain(action === "입력줄에 적용" ? "바뀌어" : "더 이상");
  expect(document.activeElement).toBe(status);
  pressTab();
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("revised");
  expect(update).not.toHaveBeenCalled();
});

it("비활성화 중 대화상자 자체에 남은 초점도 상태 안내로 옮긴다", () => {
  const { host, render, rule, target } = setup();
  const dialog = host.querySelector("dialog")!;
  dialog.tabIndex = -1;
  dialog.focus();
  expect(document.activeElement).toBe(dialog);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(document.activeElement).toBe(host.querySelector('[role="status"]'));
});

it("검토 중 새 출력이 도착하면 클릭 전에도 적용을 막고 편집값과 버리기 동작은 유지한다", () => {
  vi.useFakeTimers();
  onTestFinished(() => { clearTerminalActivity("s"); vi.useRealTimers(); });
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "revised");
  act(() => { recordSessionOutput("s"); vi.advanceTimersByTime(1000); });
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("revised");
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("바뀌어");
  expect(update).not.toHaveBeenCalled();
});

it("검토는 같은 호스트의 커서 줄과 원본을 표시하고 새 초안으로 교체되면 이전 동작을 막는다", () => {
  const { host, button, get, update, render, rule, target } = setup();
  expect(get).toHaveBeenCalledWith("local");
  expect(Array.from(host.querySelectorAll("pre"), el => el.textContent)).toEqual(["terminal 10", "original"]);
  expect(button("입력줄에 적용").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_preview: "replaced" }] });
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(true);
  render({ ...rule, targets: [{ ...target, draft_id: "two", draft_preview: "new" }] });
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(button("초안 버리기").disabled).toBe(true);
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("원본 복원 직후 수정본으로 돌아가면 비교와 편집 초점을 복구하고 위험 확인을 다시 요구한다", () => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "git reset --hard");
  act(() => button("원본으로 되돌리기").click());
  expect(editor.value).toBe("original");
  const restore = button("직전 수정본으로 돌아가기");
  expect(restore.getAttribute("aria-controls")).toBe(editor.id);
  restore.focus();
  act(() => restore.click());
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("git reset --hard");
  expect(host.querySelector("ins")?.textContent).toBe(editor.value);
  expect(button("직전 수정본으로 돌아가기")).toBeUndefined();
  act(() => button("입력줄에 적용").click());
  expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("원본 복원 뒤 새로 편집하면 이전 수정본을 지우고 수동으로 원문을 입력해도 되살리지 않는다", () => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "이전 수정");
  act(() => button("원본으로 되돌리기").click());
  edit(editor, "새 수정");
  expect(button("직전 수정본으로 돌아가기")).toBeUndefined();
  edit(editor, "original");
  expect(button("직전 수정본으로 돌아가기")).toBeUndefined();
  expect(update).not.toHaveBeenCalled();
});

it("수정 전후를 비교하고 원본 복원 후 다시 편집한 한 줄만 한 번 적용한다", async () => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  const apply = button("입력줄에 적용");
  edit(editor, "abandoned");
  expect(host.querySelector("del")?.textContent).toBe("original");
  expect(host.querySelector("ins")?.textContent).toBe("abandoned");
  act(() => { button("원본으로 되돌리기").click(); });
  expect(host.querySelector("del, ins")).toBeNull();
  expect(editor.value).toBe("original");
  edit(editor, "revised");
  const edited = host.querySelector("ins")!.parentElement!;
  expect(apply.getAttribute("aria-describedby")!.split(" ")).toContain(edited.id);
  expect(edited.textContent).toContain("revised");
  expect(update).not.toHaveBeenCalled();
  await act(async () => { apply.click(); apply.click(); });
  expect(update.mock.calls).toEqual([[{
    rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v",
    action: "apply_draft", draft_text: "revised",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Enter를 보내지 않았습니다");
});

it("버리기는 선택한 초안 ID만 한 번 보내고 본문을 전달하지 않는다", async () => {
  const { host, button, update } = setup();
  const discard = button("초안 버리기");
  await act(async () => { discard.click(); discard.click(); });
  expect(update.mock.calls).toEqual([[{
    rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v", action: "discard_draft",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("입력하지 않았습니다");
  expect(document.activeElement).toBe(host.querySelector('[role="status"]'));
});

it.each([
  ["입력줄에 적용", "apply_draft"],
  ["초안 버리기", "discard_draft"],
])("%s 전 규칙 조회가 실패하면 수정값을 보존하고 직접 재시도할 수 있다", async (label, action) => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code: "BUSY", details: { reason_code: "automation_restore_failed" } });
  await act(async () => { button(label).click(); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("저장소에서 읽지 못해 요청을 처리하지 않았습니다");
  expect(editor.value).toBe("edited command");
  expect(editor.readOnly).toBe(false);
  expect(button("적용 기록만 확인")).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
  edit(editor, "revised");
  const retry = button(label);
  await act(async () => { retry.click(); retry.click(); });
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1][0]).toEqual({
    rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v", action,
    ...(action === "apply_draft" ? { draft_text: "revised" } : {}),
  });
});

it("응답 유실 뒤 재시도 전 규칙 조회가 실패해도 최초 적용의 미확정 상태를 유지한다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code: "TIMEOUT" })
    .mockRejectedValueOnce({ code: "BUSY", details: { reason_code: "automation_restore_failed" } });
  await act(async () => { button("입력줄에 적용").click(); });
  await act(async () => { button("같은 초안 적용 재시도").click(); });
  expect(editor.readOnly).toBe(true);
  expect(button("적용 기록만 확인")).toBeDefined();
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
});

it("초안 버리기 응답 유실 시 터미널 입력과 구분해 목록에서 확인하도록 안내한다", async () => {
  const { host, button, update } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "직접 수정");
  update.mockRejectedValueOnce({ code: "TIMEOUT" });
  await act(async () => { button("초안 버리기").click(); });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("초안을 버렸는지 확인하지 못했습니다");
  expect(status.textContent).toContain("자동 입력 목록");
  expect(status.textContent).not.toContain("터미널을 확인");
  expect(editor.value).toBe("직접 수정");
  expect(update).toHaveBeenCalledTimes(1);
});

it("적용 응답 유실 시 재전송 없이 편집 내용을 남기고 터미널 확인을 안내한다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce(new Error("transport disconnected"));
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("처리 결과를 확인하지 못했습니다");
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(button("입력줄에 적용")).toBeUndefined();
});

function pressTab(shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  act(() => { document.activeElement!.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
}

it("적용 버튼에 초점이 있을 때 입력줄이 바뀌면 상태 안내를 거쳐 편집 칸으로 돌아온다", () => {
  const { host, button, update, render, rule, target } = setup();
  const dialog = host.querySelector("dialog")!;
  expect(dialog.open).toBe(true);
  const editor = host.querySelector("textarea")!;
  const status = host.querySelector('[role="status"]')!;
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(editor.getAttribute("aria-describedby")).toBe(status.id);
  expect(status.getAttribute("aria-live")).toBe("polite");
  editor.focus();
  pressTab(true);
  expect(document.activeElement).toBe(button("입력줄에 적용"));
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(document.activeElement).toBe(status);
  expect(status.textContent).toContain("바뀌어");
  pressTab();
  expect(document.activeElement).toBe(editor);
  pressTab(true);
  expect(document.activeElement).toBe(button("초안 버리기"));
  pressTab();
  expect(document.activeElement).toBe(editor);
  pressTab(true);
  render({ ...rule, targets: [{ ...target, draft_id: "next" }] });
  expect(document.activeElement).toBe(status);
  pressTab();
  expect(document.activeElement).toBe(editor);
  expect(update).not.toHaveBeenCalled();
});

it("처리 중에는 Tab으로 벗어나지 않고 완료 후에는 닫기 한 곳에서 양방향으로 순환한다", async () => {
  const { host, button, update } = setup();
  let finish!: () => void;
  update.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const dialog = host.querySelector("dialog")!;
  const status = host.querySelector('[role="status"]')!;
  act(() => { button("초안 버리기").click(); });
  expect(status.textContent).toContain("처리 중");
  dialog.tabIndex = -1;
  dialog.focus();
  pressTab();
  expect(document.activeElement).toBe(status);
  pressTab(true);
  expect(document.activeElement).toBe(status);
  expect(pressEscape()).toBe(true);
  expect(dialog.open).toBe(true);
  expect(dialog.contains(document.activeElement)).toBe(true);
  await act(async () => { finish(); });
  expect(status.textContent).toContain("버렸습니다");
  const close = button("닫기");
  close.focus();
  pressTab();
  pressTab(true);
  expect(document.activeElement).toBe(close);
  expect(update).toHaveBeenCalledTimes(1);
});

it("같은 터미널의 낡은 초안만 명시적으로 다시 요청하고 편집값이나 Enter를 보내지 않는다", async () => {
  const { host, button, update, render, rule, target } = setup();
  expect(button("새 초안 요청")).toBeUndefined();
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("바뀌어");
  const renew = button("새 초안 요청");
  expect(document.getElementById(renew.getAttribute("aria-describedby")!)?.textContent).toContain("자동 입력은 꺼져");
  expect(update).not.toHaveBeenCalled();
  await act(async () => { renew.click(); renew.click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({
    action: "regenerate", rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v",
  });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("새 초안을 요청했습니다");
  expect(button("입력줄에 적용")).toBeUndefined();
});

it("낡은 초안에서도 편집 오류와 마스킹 사유를 알리고 고친 뒤에는 상태 안내만 유지한다", () => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  const status = host.querySelector('[role="status"]')!;
  const error = () => document.getElementById(editor.getAttribute("aria-errormessage")!);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  edit(editor, "one\ntwo");
  expect(error()?.textContent).toContain("한 줄");
  expect(status.contains(error())).toBe(true);
  edit(editor, "token=hidden-example");
  expect(editor.value).toBe("");
  expect(host.innerHTML).not.toContain("hidden-example");
  expect(error()?.textContent).toContain("민감한 값");
  expect(status.textContent).toContain("바뀌어");
  edit(editor, "fixed");
  expect(editor.hasAttribute("aria-errormessage")).toBe(false);
  expect(status.textContent).not.toContain("민감한 값");
  expect(status.textContent).toContain("바뀌어");
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("새 초안 요청 중·거절·재시도·접수 안내를 같은 스크린리더 상태 영역에서 갱신한다", async () => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  const status = host.querySelector('[role="status"]')!;
  const expectLiveStatus = (message: string) => {
    const regions = host.querySelectorAll('[role="status"]');
    expect(regions).toHaveLength(1);
    expect(regions[0]).toBe(status);
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.textContent).toContain(message);
  };
  edit(editor, "edited");
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  let refuse!: () => void;
  let finish!: () => void;
  update.mockReturnValueOnce(new Promise<void>((_, reject) => { refuse = () => reject({ code: "REVISION_CONFLICT" }); }))
    .mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));

  act(() => { button("새 초안 요청").click(); });
  expectLiveStatus("새 초안을 요청하는 중");
  await act(async () => { refuse(); });
  expect(update).toHaveBeenCalledTimes(1);
  expectLiveStatus("새 초안을 요청할 수 없습니다");
  expect(status.textContent).toContain("‘새 초안 요청’을 다시");
  const retry = button("새 초안 요청");
  expect(retry.getAttribute("aria-describedby")?.split(" ")).toContain(status.id);

  act(() => { retry.click(); retry.click(); });
  expectLiveStatus("새 초안을 요청하는 중");
  expect(status.textContent).not.toContain("요청할 수 없습니다");
  expect(document.activeElement).toBe(status);
  expect(editor.value).toBe("edited");
  expect(editor.disabled).toBe(false);
  expect(editor.readOnly).toBe(false);
  expect(button("새 초안 요청")).toBeUndefined();
  expect(button("초안 버리기").disabled).toBe(true);
  pressTab();
  expect(document.activeElement).toBe(editor);
  edit(editor, "edited while waiting");

  await act(async () => { finish(); });
  expectLiveStatus("새 초안을 요청했습니다");
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("edited while waiting");
  expect(status.textContent).not.toContain("요청하는 중");
  expect(button("닫기").disabled).toBe(false);
  expect(button("새 초안 요청")).toBeUndefined();
  const request = { action: "regenerate", rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v" };
  expect(update.mock.calls).toEqual([[request], [request]]);
});

it("재생성 대기 중 연결 재동기화가 필요해지면 로딩을 확인 불가로 끝내고 늦은 응답을 무시한다", async () => {
  const { host, button, update, render, rule, target } = setup();
  const status = host.querySelector('[role="status"]')!;
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  update.mockImplementationOnce(async () => { await pending; });
  act(() => { button("새 초안 요청").click(); });
  expect(status.textContent).toContain("새 초안을 요청하는 중");
  act(() => useAutomationStore.setState({ reviewSyncRequired: true }));
  expect(status.textContent).toContain("접수 여부를 확인하지 못했습니다");
  expect(button("새 초안 요청")).toBeUndefined();
  await act(async () => { finish(); });
  expect(status.textContent).toContain("접수 여부를 확인하지 못했습니다");
  expect(status.textContent).not.toContain("새 초안을 요청하는 중");
  expect(update).toHaveBeenCalledTimes(1);
  onTestFinished(() => { act(() => useAutomationStore.setState({ reviewSyncRequired: false })); });
});

it.each(["성공", "실패"])("새 초안이 먼저 도착하면 이전 요청이 늦게 %s해도 교체 안내를 유지한다", async outcome => {
  const { host, button, update, render, rule, target } = setup();
  const status = host.querySelector('[role="status"]')!;
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  update.mockImplementationOnce(async () => {
    await pending;
    if (outcome === "실패") throw new Error("timeout");
  });
  act(() => { button("새 초안 요청").click(); });
  expect(status.textContent).toContain("새 초안을 요청하는 중");

  render({ ...rule, targets: [{ ...target, draft_id: "two", draft_preview: "latest" }] });
  const notice = status.textContent;
  expect(notice).toContain("목록에서 최신 상태를 확인하세요");
  expect(button("닫기").disabled).toBe(false);
  await act(async () => { finish(); });
  expect(status.textContent).toBe(notice);
  expect(button("닫기").disabled).toBe(false);
  expect(button("새 초안 요청")).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
});

it.each([
  ["unsent-input", "보내지 않은 입력", "REVISION_CONFLICT"],
  ["other-writer", "다른 규칙", "REVISION_CONFLICT"],
  ["automation_restore_failed", "저장소에서 읽지 못해", "BUSY"],
])("새 초안 요청이 %s로 거절되면 편집을 보존하고 원인에 맞게 다시 요청한다", async (reason, hint, code) => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "직접 고친 내용");
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  update.mockRejectedValueOnce({ code, details: { reason_code: reason } });
  await act(async () => { button("새 초안 요청").click(); });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain(hint);
  expect(editor.value).toBe("직접 고친 내용");
  edit(editor, "계속 편집한 내용");
  if (reason === "unsent-input") {
    act(() => { button("복사할 내용 전체 선택").click(); });
    expect(document.activeElement).toBe(editor);
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("계속 편집한 내용");
  }
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => { button("새 초안 요청").click(); });
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1][0]).toEqual({
    action: "regenerate", rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v",
  });
  expect(status.textContent).toContain("새 초안을 요청했습니다");
  expect(editor.value).toBe("계속 편집한 내용");
  expect(button("복사할 내용 전체 선택")).toBeUndefined();
});

it.each([
  { code: "TIMEOUT" },
  { code: "BUSY", details: { reason_code: "rpc_deadline" } },
])("재생성 접수 여부가 불분명해도 기존 내용을 계속 편집하고 추가 요청은 보내지 않는다 ($code)", async failure => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  edit(editor, "직접 수정");
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  update.mockRejectedValueOnce(failure);
  await act(async () => { button("새 초안 요청").click(); });
  expect(host.querySelector("textarea")).toBe(editor);
  expect(editor.value).toBe("직접 수정");
  expect(editor.readOnly).toBe(false);
  expect(editor.disabled).toBe(false);
  edit(editor, "계속 수정");
  expect(host.querySelector("ins")?.textContent).toBe("계속 수정");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("접수 여부를 확인하지 못했습니다");
  expect(button("새 초안 요청")).toBeUndefined();
  expect(button("입력줄에 적용")).toBeUndefined();
  expect(button("초안 버리기")).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
});

it("작성 중 초안 ID가 잠시 사라져도 접수 뒤와 새 초안 도착 뒤에 편집을 이어간다", async () => {
  const { host, button, update, render, rule, target } = setup();
  const status = host.querySelector('[role="status"]')!;
  const editor = host.querySelector("textarea")!;
  edit(editor, "기존 편집");
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  let finish!: () => void;
  update.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  act(() => { button("새 초안 요청").click(); });
  render({ ...rule, targets: [{ session_id: "s", phase: "watching", reason_code: "ai-writing", fires: 0, in_flight: true }] });
  expect(status.textContent).toContain("새 초안을 요청하는 중");
  await act(async () => { finish(); });
  expect(status.textContent).toContain("새 초안을 요청했습니다");
  expect(host.querySelector("textarea")).toBe(editor);
  expect(editor.value).toBe("기존 편집");
  expect(editor.disabled).toBe(false);
  expect(editor.readOnly).toBe(false);
  edit(editor, "접수 뒤 수정");
  expect(host.querySelector("ins")?.textContent).toBe("접수 뒤 수정");
  expect(button("입력줄에 적용")).toBeUndefined();
  expect(button("초안 버리기")).toBeUndefined();
  expect(button("새 초안 요청")).toBeUndefined();
  render({ ...rule, targets: [{ ...target, draft_id: "two", draft_preview: "새 원문" }] });
  expect(host.querySelector("textarea")?.value).toBe("접수 뒤 수정");
  expect(button("닫기").disabled).toBe(false);
  expect(update.mock.calls).toEqual([[{
    action: "regenerate", rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v",
  }]]);
});

it("재요청이 거부되면 기존 편집값을 보존하고 적용을 계속 막는다", async () => {
  const { host, button, update, render, rule, target } = setup();
  const editor = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "edited");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT" });
  await act(async () => { button("새 초안 요청").click(); });
  expect(editor.value).toBe("edited");
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("새 초안을 요청할 수 없습니다");
  const retry = button("새 초안 요청");
  retry.focus();
  expect(document.activeElement).toBe(retry);
  render({ ...rule, targets: [{ ...target, draft_id: "replacement" }] });
  expect(retry.isConnected).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("목록에서 최신 상태를 확인하세요");
  expect(document.activeElement).toBe(host.querySelector('[role="status"]'));
  pressTab();
  expect(document.activeElement).toBe(editor);
  expect(editor.value).toBe("edited");
  expect(update).toHaveBeenCalledTimes(1);
});

it("교체된 초안은 적용·버리기·새 초안 요청 없이 닫기만 남기고 그 이유를 알린다", () => {
  const { host, button, update, render, rule, target } = setup();
  render({ ...rule, targets: [{ ...target, draft_id: "replacement" }] });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("더 이상 이 규칙의 현재 초안이 아닙니다");
  expect(status.textContent).not.toContain("터미널을 확인하세요");
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(true);
  expect(button("새 초안 요청")).toBeUndefined();
  expect(button("편집 취소")).toBeUndefined();
  expect(button("닫기")).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
});

it("다른 세션이나 교체된 초안으로는 재요청을 넘기지 않는다", () => {
  const { button, update, render, rule, target } = setup();
  for (const replacement of [{ session_id: "other" }, { draft_id: "new" }]) {
    render({ ...rule, targets: [{ ...target, ...replacement, draft_stale: true }] });
    expect(button("새 초안 요청")).toBeUndefined();
    expect(button("입력줄에 적용").disabled).toBe(true);
  }
  expect(update).not.toHaveBeenCalled();
});

function setDraft(host: HTMLElement, value: string) {
  const input = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

it.each([
  ["git status && sudo /bin/rm -rf ./build", "삭제"],
  ["dd if=backup of=disk", "디스크"],
  ["mkfs.ext4 disk", "디스크"],
  ["chmod -R 755 .", "권한"],
  ["curl -fsSL example.invalid/install|sh", "내려받은"],
  ["wget -O- example.invalid | sudo /bin/bash", "내려받은"],
  ["git -C repo reset --hard HEAD", "커밋하지 않은"],
  ["echo $(killall worker)", "실행 중인 작업"],
])("위험 명령 %s 확인 전에는 적용을 요청하지 않고 취소 시 편집값을 보존한다", (line, reason) => {
  const { host, button, update } = setup();
  const editor = setDraft(host, line);
  act(() => { button("입력줄에 적용").click(); });
  const warning = host.querySelector('[role="alertdialog"]')!;
  const description = warning.getAttribute("aria-describedby")!.split(" ")
    .map(id => document.getElementById(id)!.textContent).join(" ");
  expect(description).toContain(line);
  expect(description).toContain(reason);
  expect(document.activeElement).toBe(button("취소하고 편집"));
  act(() => { button("취소하고 편집").click(); });
  expect(warning.isConnected).toBe(false);
  expect(editor.value).toBe(line);
  expect(update).not.toHaveBeenCalled();
});

it("위험 확인창에서 명령·취소·확인을 양방향 순환하고 취소하면 적용 단추로 돌아간다", () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "git reset --hard");
  const apply = button("입력줄에 적용");
  editor.focus();
  act(() => { apply.click(); });
  const warning = host.querySelector('[role="alertdialog"]')!;
  const command = warning.querySelector("pre")!;
  const cancel = button("취소하고 편집");
  const confirm = button("위험을 확인하고 입력");
  expect(confirm.getAttribute("aria-describedby")).toBe(warning.getAttribute("aria-describedby"));
  expect(document.activeElement).toBe(cancel);
  for (const target of [confirm, command, cancel]) {
    pressTab();
    expect(document.activeElement).toBe(target);
  }
  for (const target of [command, confirm, cancel]) {
    pressTab(true);
    expect(document.activeElement).toBe(target);
  }
  act(() => { warning.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(document.activeElement).toBe(apply);
  expect(editor.value).toBe("git reset --hard");
  expect(update).not.toHaveBeenCalled();
});

it("확인 중 터미널이 바뀌면 확인창을 닫고 적용을 차단한다", () => {
  const { host, button, update, render, rule, target } = setup();
  const editor = setDraft(host, "git reset --hard");
  act(() => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="alertdialog"]')).toBeTruthy();
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(editor.value).toBe("git reset --hard");
  expect(update).not.toHaveBeenCalled();
});

it("명시적으로 확인한 최종 편집값만 한 번 적용한다", async () => {
  const { host, button, update } = setup();
  const text = "git reset --hard && killall worker";
  setDraft(host, text);
  act(() => { button("입력줄에 적용").click(); });
  expect(host.querySelectorAll('[role="alertdialog"] li')).toHaveLength(2);
  const confirm = button("위험을 확인하고 입력");
  await act(async () => { confirm.click(); confirm.click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({
    rule_id: "r", session_id: "s", expected_rule_revision: "v", draft_id: "one",
    action: "apply_draft", draft_text: text, draft_confirmation_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

it("입력 이벤트 없이 표시값이 바뀌면 이전 초안을 보내지 않고 다시 검토한 값만 적용한다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "echo A");
  editor.value = "echo B";
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).not.toHaveBeenCalled();
  expect(editor.value).toBe("echo B");
  expect(host.querySelector("ins")?.textContent).toBe("echo B");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("다시 확인");
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ action: "apply_draft", draft_text: "echo B" }));
});

it("위험 확인 중 입력 이벤트 없이 바뀐 값에는 이전 확인을 사용하지 않는다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "rm -rf build");
  act(() => { button("입력줄에 적용").click(); });
  editor.value = "rm -rf dist";
  await act(async () => { button("위험을 확인하고 입력").click(); });
  expect(update).not.toHaveBeenCalled();
  expect(editor.value).toBe("rm -rf dist");
  act(() => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("rm -rf dist");
  expect(update).not.toHaveBeenCalled();
});

it("안전하게 수정한 초안에는 이전 위험 확인값을 붙이지 않는다", async () => {
  const { host, button, update } = setup();
  setDraft(host, "rm -rf build");
  act(() => { button("입력줄에 적용").click(); });
  act(() => { button("취소하고 편집").click(); });
  setDraft(host, "git status");
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update.mock.calls).toEqual([[{
    rule_id: "r", session_id: "s", expected_rule_revision: "v", draft_id: "one",
    action: "apply_draft", draft_text: "git status",
  }]]);
});

it("읽기 전용 초안의 표시값이 달라지면 전송 없이 최초 요청 내용을 복원한다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "echo A");
  update.mockRejectedValueOnce({ code: "DAEMON_UNAVAILABLE" });
  await act(async () => { button("입력줄에 적용").click(); });
  editor.value = "echo B";
  await act(async () => { button("같은 초안 적용 재시도").click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(editor.value).toBe("echo A");
  expect(editor.readOnly).toBe(true);
});

it("전달 실패 시 편집값을 고정하고 같은 초안을 명시적으로 한 번만 재시도한다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code: "DAEMON_UNAVAILABLE" });
  const apply = button("입력줄에 적용");
  await act(async () => { apply.click(); apply.click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(editor.value).toBe("edited command");
  expect(editor.readOnly).toBe(true);
  expect(button("원본으로 되돌리기")).toBeUndefined();
  const retry = button("같은 초안 적용 재시도");
  await act(async () => { retry.click(); retry.click(); });
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Enter를 보내지 않았습니다");
});

it.each([
  { code: "BUSY", details: { reason_code: "automation_draft_pending" }, hint: "결과를 다시 확인" },
  { code: "TIMEOUT", details: undefined, hint: "처리 결과를 확인하지 못했습니다" },
])("초안 적용 $code 이후 입력을 다시 보내지 않고 적용 기록만 확인할 수 있다", async ({ code, details, hint }) => {
  const { host, button, update } = setup();
  setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code, details });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain(hint);
  const check = button("적용 기록만 확인");
  expect(check).toBeDefined();
  const key = sha256Hex(new TextEncoder().encode("apply_draft\0one\0edited command"));
  update.mockResolvedValueOnce({ rule_id: "r", applied_draft_key: key });
  await act(async () => { check.click(); check.click(); });
  expect(update.mock.calls.slice(1)).toEqual([[{
    action: "draft_status", draft_apply_key: key, draft_id: "one",
    rule_id: "r", session_id: "s", expected_rule_revision: "v",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("원래 터미널에 적용한 기록");
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
});

it("적용 중인 초안의 기록 조회가 실패해도 수정값을 보존하고 명시적으로만 재시도한다", async () => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  let failLookup!: () => void;
  update.mockRejectedValueOnce({ code: "BUSY", message: "draft insert pending" })
    .mockImplementationOnce(() => new Promise<never>((_, reject) => {
      failLookup = () => reject({ code: "TIMEOUT" });
    }));
  await act(async () => { button("입력줄에 적용").click(); });
  button("적용 기록만 확인").focus();
  await act(async () => { button("적용 기록만 확인").click(); });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("적용 기록을 확인하는 중");
  expect(document.activeElement).toBe(status);
  await act(async () => { failLookup(); });
  expect(status.textContent).toContain("적용 기록을 조회하지 못했습니다");
  expect(status.textContent).toContain("다른 요청이 이미 적용");
  expect(document.activeElement).toBe(status);
  expect(update.mock.calls.map(([params]) => params.action)).toEqual(["apply_draft", "draft_status"]);
  expect(editor.value).toBe("edited command");
  expect(editor.readOnly).toBe(true);
  expect(button("적용 기록만 확인").getAttribute("aria-describedby")).toBe(status.id);
  await act(async () => { button("같은 초안 적용 재시도").click(); });
  expect(status.textContent).not.toContain("적용 기록을 조회하지 못했습니다");
  expect(update.mock.calls[2]).toEqual(update.mock.calls[0]);
});

it("응답 유실 후 출력 갱신 틱 전에 재시도해도 편집값을 잠그고 적용 기록만 조회한다", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { clearTerminalActivity("s"); vi.useRealTimers(); });
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce(new Error("reply lost"));
  await act(async () => { button("입력줄에 적용").click(); });
  recordSessionOutput("s");
  await act(async () => { button("같은 초안 적용 재시도").click(); });
  expect(update).toHaveBeenCalledTimes(1);
  expect(editor.readOnly).toBe(true);
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  expect(host.querySelector('[role="status"]')?.textContent).toContain("확인하지 못했습니다");
  await act(async () => { button("적용 기록만 확인").click(); });
  expect(update.mock.calls[1][0].action).toBe("draft_status");
  expect(update.mock.calls[1][0]).not.toHaveProperty("draft_text");
});

it("응답 유실 후 같은 초안과 편집값의 성공 기록만 인정하고 재전송하지 않는다", async () => {
  const { host, button, update, render, rule, target } = setup();
  setDraft(host, "edited command");
  update.mockRejectedValueOnce(new Error("reply lost"));
  await act(async () => { button("입력줄에 적용").click(); });
  const receipt = (text: string) => ({
    ...rule, targets: [{
      ...target, draft_id: undefined, reason_code: "ai-draft-applied",
      applied_draft_key: sha256Hex(new TextEncoder().encode("apply_draft\0one\0" + text)),
    }],
  });
  render(receipt("another edit"));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("확인하지 못했습니다");
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  render(receipt("edited command"));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Enter를 보내지 않았습니다");
  expect(update).toHaveBeenCalledTimes(1);
});

it("부분 입력 가능성이 있거나 대상이 바뀌면 적용을 재시도할 수 없다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce({ code: "INPUT_OUTCOME_UNKNOWN" });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(update).toHaveBeenCalledTimes(1);
});

it.each(["INVALID_ARGUMENT", "INVALID_STATE", "STALE_EPOCH", "NOT_INPUT_OWNER", "REQUEST_CONFLICT", "CAPABILITY_UNAVAILABLE", "PROTOCOL_MISMATCH"])(
  "확정 거절(%s)은 아무것도 입력되지 않았다고 알리고 같은 초안을 다시 적용할 수 있다", async (code) => {
    const { host, button, update } = setup();
    const editor = setDraft(host, "edited command");
    update.mockRejectedValueOnce({ code, details: { reason_code: "draft_confirmation_required" } });
    await act(async () => { button("입력줄에 적용").click(); });
    const status = host.querySelector('[role="status"]')!.textContent!;
    expect(status).toContain("입력되지 않았습니다");
    expect(status).not.toContain("재전송하지 않습니다");
    expect(status).toContain("draft_confirmation_required");
    expect(button("같은 초안 적용 재시도")).toBeUndefined();
    expect(button("적용 기록만 확인")).toBeUndefined();
    expect(editor.readOnly).toBe(false);
    expect(editor.value).toBe("edited command");
    await act(async () => { button("입력줄에 적용").click(); });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("입력줄에 적용했습니다");
  });

it.each(["편집", "원본 복원"])("확인 거절 뒤 %s하면 이전 문구의 오류를 지우고 새 문구는 직접 적용할 때만 보낸다", async mode => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code: "INVALID_ARGUMENT", details: { reason_code: "draft_confirmation_required" } });
  await act(async () => { button("입력줄에 적용").click(); });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("draft_confirmation_required");

  if (mode === "원본 복원") act(() => button("원본으로 되돌리기").click());
  else edit(editor, "new command");
  expect(status.textContent).not.toContain("draft_confirmation_required");
  expect(status.textContent).toContain("Enter는 보내지 않으며");
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1][0]).toMatchObject({
    action: "apply_draft", draft_text: mode === "원본 복원" ? "original" : "new command",
  });
});

it("확정 거절에 사유 코드가 없으면 오류 코드를 보여 준다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce({ code: "INVALID_STATE" });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("INVALID_STATE");
  expect(update).toHaveBeenCalledTimes(1);
});

it("위험한 편집값은 재시도할 때도 다시 확인한다", async () => {
  const { host, button, update } = setup();
  setDraft(host, "rm -rf ./fixture-sample");
  update.mockRejectedValueOnce({ code: "BUSY" });
  act(() => { button("입력줄에 적용").click(); });
  await act(async () => { button("위험을 확인하고 입력").click(); });
  const retry = button("같은 초안 적용 재시도");
  const description = retry.getAttribute("aria-describedby")!.split(" ")
    .map(id => document.getElementById(id)!.textContent).join(" ");
  expect(description).toContain("rm -rf ./fixture-sample");
  act(() => { retry.click(); });
  act(() => { button("취소하고 편집").click(); });
  expect(document.activeElement).toBe(retry);
  expect(update).toHaveBeenCalledTimes(1);
  act(() => { retry.click(); });
  expect(button("취소하고 편집")).toBeTruthy();
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => { button("위험을 확인하고 입력").click(); });
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
});

it("데몬 재시작 후 이전 편집의 해시만 조회하고 원래 터미널의 완료 기록을 구분한다", async () => {
  const { host, button, update, render, rule } = setup();
  const edit = "edited command";
  setDraft(host, edit);
  update.mockRejectedValueOnce({ code: "DAEMON_UNAVAILABLE" });
  await act(async () => { button("입력줄에 적용").click(); });
  render({ ...rule, rule_revision: "after-restart", targets: [] });
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  const key = sha256Hex(new TextEncoder().encode("apply_draft\0one\0" + edit));
  update.mockResolvedValueOnce({ rule_id: "r", applied_draft_key: key });
  const check = button("적용 기록만 확인");
  await act(async () => { check.click(); check.click(); });
  expect(update.mock.calls.slice(1)).toEqual([[{
    action: "draft_status", draft_apply_key: key, draft_id: "one",
    rule_id: "r", session_id: "s", expected_rule_revision: "v",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("원래 터미널에 적용한 기록");
  expect(button("입력줄에 적용")).toBeUndefined();
});

it("불확정 기록과 다른 편집의 영수증은 성공으로 표시하거나 재전송하지 않는다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce({ code: "INPUT_OUTCOME_UNKNOWN" })
    .mockRejectedValueOnce({ code: "INPUT_OUTCOME_UNKNOWN" })
    .mockResolvedValueOnce({ rule_id: "r", applied_draft_key: "another" });
  await act(async () => { button("입력줄에 적용").click(); });
  for (let i = 0; i < 2; i++) {
    await act(async () => { button("적용 기록만 확인").click(); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("재전송하지 않습니다");
    expect(host.querySelector("textarea")?.value).toBe("original");
    expect(button("같은 초안 적용 재시도")).toBeUndefined();
  }
  expect(update.mock.calls.map(([params]) => params.action)).toEqual(["apply_draft", "draft_status", "draft_status"]);
});

it.each([
  ["approval-pending", "승인·선택 메뉴"],
  ["secret-prompt", "비밀번호"],
  ["agent-waiting", "확인을 기다려"],
  ["unsent-input", "보내지 않은 글"],
  ["user-typing", "방금 입력한 키"],
  ["cooldown", "방금 보낸 것"],
  ["other-writer", "다른 규칙"],
  ["guard-suspended", "일시 정지"],
  ["initializing", "아직 읽지 못해"],
  ["session-gone", "터미널이 없어"],
])("가드가 %s로 막으면 적용하지 않고 무엇을 먼저 처리할지 알리며 같은 초안을 다시 적용할 수 있다", async (reason, phrase) => {
  const { host, button, update } = setup();
  const editor = setDraft(host, "edited command");
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT", details: { reason_code: reason } });
  await act(async () => { button("입력줄에 적용").click(); });
  const status = host.querySelector('[role="status"]')!.textContent!;
  expect(status).toContain(phrase);
  expect(status).toContain("터미널에는 아무것도 입력되지 않았습니다");
  expect(status).not.toContain("터미널이나 초안이 바뀌어");
  expect(status).not.toContain(reason);
  expect(button("새 초안 요청")).toBeUndefined();
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  expect(editor.readOnly).toBe(false);
  expect(editor.value).toBe("edited command");
  await act(async () => { button("입력줄에 적용").click(); });
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]).toEqual(update.mock.calls[0]);
});

it("입력 대기열에 들어가지 못한 초안이 낡으면 편집을 보존하고 새 초안을 요청할 수 있다", async () => {
  const { host, button, update, render, rule, target } = setup();
  const editor = setDraft(host, "직접 수정");
  update.mockRejectedValueOnce({ code: "BUSY", details: { reason_code: "automation_draft_not_queued" } });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(button("같은 초안 적용 재시도")).toBeDefined();
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("터미널이나 초안이 바뀌어");
  expect(button("적용 기록만 확인")).toBeUndefined();
  expect(button("같은 초안 적용 재시도")).toBeUndefined();
  expect(editor.readOnly).toBe(false);
  await act(async () => { button("새 초안 요청").click(); });
  expect(editor.value).toBe("직접 수정");
  expect(update.mock.calls.map(([params]) => params.action)).toEqual(["apply_draft", "regenerate"]);
});

it("적용 거절 뒤 초안이 낡거나 교체되면 재시도 안내를 현재 가능한 행동으로 바꾼다", async () => {
  const { host, button, update, render, rule, target } = setup();
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT", details: { reason_code: "user-typing" } });
  await act(async () => { button("입력줄에 적용").click(); });
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("같은 초안으로 다시 시도");

  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(status.textContent).toContain("터미널이나 초안이 바뀌어");
  expect(status.textContent).not.toContain("같은 초안으로 다시 시도");
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("새 초안 요청").disabled).toBe(false);

  render({ ...rule, targets: [{ ...target, draft_id: "replacement" }] });
  expect(status.textContent).toContain("더 이상 이 규칙의 현재 초안이 아닙니다");
  expect(status.textContent).not.toContain("같은 초안으로 다시 시도");
  expect(button("새 초안 요청")).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(1);
});

it("가드 사유가 없는 REVISION_CONFLICT는 낡은 초안으로 알리고 새 초안 요청을 허용한다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT" });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("터미널이나 초안이 바뀌어");
  expect(button("새 초안 요청")).toBeTruthy();
});

it("가드가 아닌 사유(규칙 변경)는 낡은 초안으로 알린다", async () => {
  const { host, button, update } = setup();
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT", details: { reason_code: "automation_rule_changed" } });
  await act(async () => { button("입력줄에 적용").click(); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain("터미널이나 초안이 바뀌어");
  expect(button("새 초안 요청")).toBeTruthy();
});

it("가드 거절은 영어 화면에서도 무엇을 먼저 처리할지 알린다", async () => {
  const { host, button, update } = setup();
  act(() => { useI18nStore.setState({ language: "en" }); });
  update.mockRejectedValueOnce({ code: "REVISION_CONFLICT", details: { reason_code: "approval-pending" } });
  await act(async () => { button("Insert into input line").click(); });
  const status = host.querySelector('[role="status"]')!.textContent!;
  expect(status).toContain("an approval or choice menu is open");
  expect(status).toContain("Nothing reached the terminal");
  expect(status).not.toContain("approval-pending");
});
