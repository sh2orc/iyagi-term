import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { sha256Hex } from "../daemon/sha256";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { TerminalRegistry } from "../terminal/registry";
import { AutomationDraftReview, captureDraft } from "./AutomationDraftReview";
import type { AutomationPageClient } from "./AutomationPage";
import { useAutomationStore } from "./automationStore";

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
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
    baseY: 7, cursorY: 3, getLine: (n: number) => ({ translateToString: () => "terminal " + n }),
  } } } }));
  const update = vi.fn().mockResolvedValue({});
  const client = { automationUpdate: update } as unknown as AutomationPageClient;
  vi.spyOn(useAutomationStore.getState(), "refresh").mockResolvedValue();
  const proto = Object.getPrototypeOf(document.createElement("dialog"));
  const show = proto.showModal;
  const close = proto.close;
  proto.showModal = vi.fn();
  proto.close = vi.fn();
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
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
    <AutomationDraftReview draft={draft} rules={[current]} client={client} label="zsh" onClose={vi.fn()} />,
  ));
  render();
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!;
  return { host, button, get, update, render, rule, target };
}

it("검토는 같은 호스트의 커서 줄과 원본을 표시하고 새 초안으로 교체되면 이전 동작을 막는다", () => {
  const { host, button, get, update, render, rule, target } = setup();
  expect(get).toHaveBeenCalledWith("local");
  expect(Array.from(host.querySelectorAll("pre"), el => el.textContent)).toEqual(["terminal 10", "original"]);
  expect(button("입력줄에 적용").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_stale: true }] });
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(button("초안 버리기").disabled).toBe(false);
  render({ ...rule, targets: [{ ...target, draft_id: "two", draft_preview: "new" }] });
  expect(host.querySelector("textarea")?.value).toBe("original");
  expect(button("초안 버리기").disabled).toBe(true);
  expect(button("입력줄에 적용").disabled).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("버리기는 선택한 초안 ID만 한 번 보내고 본문을 전달하지 않는다", async () => {
  const { host, button, update } = setup();
  const discard = button("초안 버리기");
  await act(async () => { discard.click(); discard.click(); });
  expect(update.mock.calls).toEqual([[{
    rule_id: "r", session_id: "s", draft_id: "one", expected_rule_revision: "v", action: "discard_draft",
  }]]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("입력하지 않았습니다");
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
  // The DOM stub for showModal does not set the native open attribute.
  dialog.open = true;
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
  pressTab(true);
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
  expect(update).toHaveBeenCalledTimes(1);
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

it("위험한 편집값은 재시도할 때도 다시 확인한다", async () => {
  const { host, button, update } = setup();
  setDraft(host, "rm -rf ./fixture-sample");
  update.mockRejectedValueOnce({ code: "BUSY" });
  act(() => { button("입력줄에 적용").click(); });
  await act(async () => { button("위험을 확인하고 입력").click(); });
  act(() => { button("같은 초안 적용 재시도").click(); });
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
