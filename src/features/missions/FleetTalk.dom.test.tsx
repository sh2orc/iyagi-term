import { act } from "react";
import * as jsxRuntime from "react/jsx-dev-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { submitReviewedDraft } from "../summary/draftSubmission";
import { activitySessionKey, useTerminalActivity } from "../terminal/activity";
import type { SessionController } from "../terminal/sessionController";
import { createFleetTalkSession, FleetTalk } from "./FleetTalk";
import { click, dispatch, pressKey, renderUi, setValue } from "./testSupport";

vi.mock("react/jsx-dev-runtime", async importOriginal => ({ ...await importOriginal<typeof jsxRuntime>() }));

const original = useWorkbenchStore.getState();
afterEach(() => useWorkbenchStore.setState({ panes: original.panes, modal: original.modal }));

function openChat(second: Partial<PaneMeta> = {}) {
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: id, title: id, phase: "live", sessionId: id, workloadId: null,
    agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false,
  });
  const panes = { a: pane("a"), b: { ...pane("b"), ...second } };
  useWorkbenchStore.setState({ panes, modal: { kind: "mission-list" } });
  const members = Object.values(panes).map(pane => ({ pane, label: pane.title, open: vi.fn() }));
  const sendDraft = vi.fn<SessionController["sendDraft"]>(async () => {});
  const output = { seq: "1", text: "Ready" };
  const agentScreen = vi.fn<SessionController["agentScreen"]>(() => ({ ...output }));
  const draftOutputSeq = vi.fn<SessionController["draftOutputSeq"]>(() => output.seq);
  const agentScreenUpdating = vi.fn<SessionController["agentScreenUpdating"]>(() => false);
  const controller = {
    agentScreen, draftOutputSeq, agentScreenUpdating,
    draftInputGuard: () => () => true, sendDraft,
  } as unknown as SessionController;
  const session = createFleetTalkSession();
  const chat = (roster: typeof members) => <ControllerContext.Provider value={controller}>
    <FleetTalk session={session} prefix="test-" members={roster} />
  </ControllerContext.Provider>;
  const ui = renderUi(chat(members));
  const input = ui.container.querySelector("textarea")!;
  const send = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")!;
  const boxes = ui.container.querySelectorAll("input");
  click(boxes[0]);
  click(boxes[1]);
  setValue(input, "Review both");
  return { ...ui, input, send, boxes, sendDraft, members, chat, output, agentScreen, draftOutputSeq, agentScreenUpdating };
}

function readEarlier(bubble: HTMLPreElement) {
  Object.defineProperties(bubble, {
    scrollHeight: { configurable: true, value: 500 }, clientHeight: { configurable: true, value: 100 },
  });
  bubble.scrollTop = 180;
  dispatch(bubble, new Event("scroll"));
}

it("초안 입력은 출력 카드를 다시 만들지 않고 화면과 수신자 변경은 해당 카드에만 반영한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
  const renderedScreens = () => jsx.mock.calls.flatMap(([type, props]) =>
    type === "pre" ? [(props as Record<string, unknown>)["aria-label"]] : []);
  try {
    ui.input.focus();
    ui.agentScreen.mockClear();
    setValue(ui.input, "New draft");
    expect(renderedScreens()).toEqual([]);
    expect(ui.agentScreen).not.toHaveBeenCalled();
    ui.draftOutputSeq.mockImplementation(id => id === "b" ? "2" : "1");
    Object.assign(ui.output, { seq: "2", text: "Updated B" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(renderedScreens()).toEqual(["b"]);
    expect(ui.agentScreen.mock.calls).toEqual([["b"]]);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("New draft");
    const [a, b] = ui.container.querySelectorAll("pre");
    expect(a.textContent).toBe("Ready");
    expect(b.textContent).toBe("Updated B");
    jsx.mockClear();
    ui.rerender(ui.chat(ui.members.map(member => ({ ...member, pane: { ...member.pane }, open: vi.fn() }))));
    expect(renderedScreens()).toEqual([]);
    click(ui.boxes[0]);
    expect(renderedScreens()).toEqual(["a"]);
    expect(ui.boxes[1].checked).toBe(true);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { jsx.mockRestore(); ui.unmount(); vi.useRealTimers(); }
});

it("다른 AI의 실시간 출력은 고정 화면 목록을 다시 렌더링하지 않고 고정 화면의 변경 여부만 반영한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
  const listRenders = () => jsx.mock.calls.filter(([type, props]) =>
    type === "div" && (props as Record<string, unknown>).className === "fleet-talk-changes");
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    const jump = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-jumps button")!;
    act(() => { jump.focus(); });
    ui.agentScreen.mockClear();
    jsx.mockClear();
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? "1" : ui.output.seq);
    Object.assign(ui.output, { seq: "2", text: "Live B" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(b.textContent).toBe("Live B");
    expect(listRenders()).toHaveLength(0);
    expect(jump.dataset.output).toBe("paused");

    ui.draftOutputSeq.mockImplementation(() => ui.output.seq);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(listRenders().length).toBeGreaterThan(0);
    expect(jump.dataset.output).toBe("changed");
    expect(ui.container.querySelector(".fleet-talk-changes [role=status]")?.textContent)
      .toBe(t("missions.talk.pausedSummary", { count: 1, changed: 1 }));
    jsx.mockClear();
    Object.assign(ui.output, { seq: "3", text: "More B" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(b.textContent).toBe("More B");
    expect(listRenders()).toHaveLength(0);
    expect(document.activeElement).toBe(jump);
    expect(a.textContent).toBe("Ready");
    expect(a.scrollTop).toBe(180);
    expect(ui.agentScreen.mock.calls).toEqual([["b"], ["b"]]);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { jsx.mockRestore(); ui.unmount(); vi.useRealTimers(); }
});

it("카드를 재사용해도 최신 초안에 읽고 있는 화면을 인용하고 현재 터미널로 이동한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    const open = vi.fn();
    const bubble = ui.container.querySelector("pre")!;
    readEarlier(bubble);
    Object.assign(ui.output, { seq: "2", text: "New output" });
    act(() => { vi.advanceTimersByTime(1000); });
    ui.rerender(ui.chat([{ ...a, open }, b]));
    setValue(ui.input, "Edited after refresh");
    const footer = bubble.closest("article")!.querySelector("footer")!;
    click(footer.querySelector("button:last-child"));
    expect(ui.input.value).toBe("Edited after refresh " + t("missions.talk.quoted", { label: "a", excerpt: "Ready" }));
    expect(document.activeElement).toBe(ui.input);
    expect(bubble.scrollTop).toBe(180);
    expect(ui.send.disabled).toBe(true);
    click(footer.querySelector("button:first-child"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(a.open).not.toHaveBeenCalled();
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("출력 인용을 누르는 사이 화면과 선택이 바뀌어도 누를 때 선택한 문구만 넣는다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  const selection = document.getSelection()!;
  try {
    const output = ui.container.querySelector("pre")!;
    const quote = ui.container.querySelector<HTMLButtonElement>("footer button:last-child")!;
    expect(quote.getAttribute("aria-description")).toBe(t("missions.talk.quoteHint", { count: 600 }));
    selection.setBaseAndExtent(output.firstChild!, 4, output.firstChild!, 1);
    dispatch(quote, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    selection.removeAllRanges();
    Object.assign(ui.output, { seq: "2", text: "Unrelated new output" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(output.textContent).toBe("Unrelated new output");
    expect(ui.input.value).toBe("Review both");
    dispatch(quote, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", { label: "a", excerpt: "ead" }));
    expect(document.activeElement).toBe(ui.input);
    click(ui.container.querySelector(".fleet-talk-draft-tools button"));
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { selection.removeAllRanges(); ui.unmount(); vi.useRealTimers(); }
});

it.each(["pointer", "keyboard"])("선택 없이 인용해도 누른 시점의 카드 이름과 출력을 함께 보존한다 (%s)", method => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    const quote = ui.container.querySelector<HTMLButtonElement>("footer button:last-child")!;
    quote.focus();
    if (method === "pointer") dispatch(quote, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    else pressKey(quote, " ");
    Object.assign(ui.output, { seq: "2", text: "Later output" });
    act(() => { vi.advanceTimersByTime(1000); });
    ui.rerender(ui.chat([{ ...a, label: "Renamed" }, b]));
    expect(ui.container.querySelector("pre")?.textContent).toBe("Later output");
    expect(ui.input.value).toBe("Review both");
    dispatch(quote, new MouseEvent("click", { bubbles: true, detail: method === "pointer" ? 1 : 0 }));
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", { label: "a", excerpt: "Ready" }));
    click(ui.container.querySelector(".fleet-talk-draft-tools button"));
    click(quote);
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", { label: "Renamed", excerpt: "Later output" }));
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("취소한 인용을 버리고 최신 출력의 마지막 600자에서 조합 이모지와 연속 공백을 보존한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const quote = ui.container.querySelector<HTMLButtonElement>("footer button:last-child")!;
    dispatch(quote, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    dispatch(quote, new PointerEvent("pointercancel", { bubbles: true }));
    const excerpt = "👩‍💻" + "가".repeat(300) + "  " + "b".repeat(297);
    Object.assign(ui.output, { seq: "2", text: "prefix " + excerpt });
    act(() => { vi.advanceTimersByTime(1000); });
    dispatch(quote, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", { label: "a", excerpt }));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it.each([0, 1])("여러 카드에 걸친 선택은 인용한 카드의 출력만 포함한다 (%i)", index => {
  const ui = openChat();
  const selection = document.getSelection()!;
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    selection.setBaseAndExtent(a.firstChild!, 2, b.firstChild!, 3);
    click(ui.container.querySelectorAll("footer button:last-child")[index]);
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", {
      label: index === 0 ? "a" : "b", excerpt: index === 0 ? "ady" : "Rea",
    }));
    expect(a.scrollTop).toBe(180);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { selection.removeAllRanges(); ui.unmount(); }
});

it("선택한 출력은 한 줄로 모두 인용하고 선택이 없으면 기존처럼 마지막 600자만 넣는다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  const selection = document.getSelection()!;
  try {
    const excerpt = "가".repeat(350) + "\n" + "📦".repeat(150) + "\n" + "b".repeat(150);
    Object.assign(ui.output, { seq: "2", text: "prefix " + excerpt + " suffix" });
    act(() => { vi.advanceTimersByTime(1000); });
    const node = ui.container.querySelector("pre")!.firstChild!;
    const quote = ui.container.querySelector("footer button:last-child")!;
    selection.setBaseAndExtent(node, 6, node, 7);
    click(quote);
    expect(ui.input.value).toBe("Review both");
    selection.setBaseAndExtent(node, 7, node, 7 + excerpt.length);
    click(quote);
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", {
      label: "a", excerpt: excerpt.replace(/\n/g, " "),
    }));
    click(ui.container.querySelector(".fleet-talk-draft-tools button"));
    selection.removeAllRanges();
    click(quote);
    expect(ui.input.value).toBe("Review both " + t("missions.talk.quoted", {
      label: "a", excerpt: Array.from(ui.output.text.replace(/\n/g, " ")).slice(-600).join(""),
    }));
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { selection.removeAllRanges(); ui.unmount(); vi.useRealTimers(); }
});

it.each([
  ["검토 📝\n\t수정\u2028\u2029", "검토 📝 수정 ", "후속 작업"],
  ["Review\n\n\t", "Review ", "both"],
])("초안 중간에 여러 줄을 붙여넣어도 이어서 인용하고 취소할 위치를 유지한다 (%j)", (raw, prefix, suffix) => {
  const ui = openChat();
  try {
    ui.input.focus();
    // Apply the browser edit and its caret position before React receives the input event.
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(ui.input, raw + suffix);
    ui.input.setSelectionRange(raw.length, raw.length);
    dispatch(ui.input, new Event("input", { bubbles: true }));
    expect(ui.input.value).toBe(prefix + suffix);
    expect([ui.input.selectionStart, ui.input.selectionEnd]).toEqual([prefix.length, prefix.length]);
    expect(document.activeElement).toBe(ui.input);
    click(ui.container.querySelector("footer button:last-child"));
    const excerpt = t("missions.talk.quoted", { label: "a", excerpt: "Ready" });
    expect(ui.input.value).toBe(prefix + excerpt + " " + suffix);
    click(ui.container.querySelector(".fleet-talk-draft-tools button"));
    expect(ui.input.value).toBe(prefix + suffix);
    expect([ui.input.selectionStart, ui.input.selectionEnd]).toEqual([prefix.length, prefix.length]);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("출력 인용은 편집창의 최신 내용과 선택한 문구를 보존하고 인용 뒤에 커서를 둔다", () => {
  const ui = openChat();
  try {
    ui.input.focus();
    ui.input.setRangeText("latest draft", 7, ui.input.value.length);
    ui.input.setSelectionRange(0, 6, "backward");
    const quote = ui.container.querySelector<HTMLButtonElement>("footer button:last-child")!;
    quote.focus();
    click(quote);
    const excerpt = t("missions.talk.quoted", { label: "a", excerpt: "Ready" });
    const prefix = "Review " + excerpt;
    expect(ui.input.value).toBe(prefix + " latest draft");
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.selectionStart).toBe(prefix.length);
    expect(ui.input.selectionEnd).toBe(prefix.length);
    ui.input.setSelectionRange(0, 0);
    click(quote);
    expect(ui.input.value).toBe(excerpt + " " + prefix + " latest draft");
    expect(ui.input.selectionStart).toBe(excerpt.length + 1);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("인용으로 한도를 초과하면 원래 메시지와 선택 범위를 복구하고 수신자를 유지한다", () => {
  const ui = openChat();
  try {
    const original = "한".repeat(1365) + "  ";
    setValue(ui.input, original);
    ui.input.focus();
    ui.input.setSelectionRange(3, 9, "backward");
    click(ui.container.querySelector("footer button:last-child"));
    expect(ui.send.disabled).toBe(true);
    expect(ui.input.getAttribute("aria-invalid")).toBe("true");
    expect(ui.container.querySelector(".fleet-talk-draft-tools small")).toBeNull();
    const undo = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-draft-tools button")!;
    expect(undo.textContent).toBe(t("missions.talk.undoQuote"));
    click(ui.container.querySelector(".fleet-talk-draft-tools button:last-child"));
    expect(ui.input.selectionEnd).toBe(ui.input.value.trimEnd().length);
    expect(ui.input.selectionStart).toBeLessThan(ui.input.selectionEnd);
    undo.focus();
    click(undo);
    expect(ui.input.value).toBe(original);
    expect(document.activeElement).toBe(ui.input);
    expect([ui.input.selectionStart, ui.input.selectionEnd, ui.input.selectionDirection]).toEqual([3, 9, "backward"]);
    expect(undo.isConnected).toBe(false);
    expect(ui.input.hasAttribute("aria-invalid")).toBe(false);
    const remaining = ui.container.querySelector(".fleet-talk-draft-tools small")!;
    expect(remaining.textContent).toBe(t("missions.talk.remainingBytes", { count: "0" }));
    expect(ui.input.getAttribute("aria-describedby")).toBe(remaining.id);
    expect(ui.send.getAttribute("aria-describedby")).toBe(remaining.id);
    expect(ui.send.disabled).toBe(false);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("여러 번 인용해도 마지막 인용만 취소하며 이후 편집한 내용은 되돌리지 않는다", () => {
  const ui = openChat();
  try {
    const quotes = ui.container.querySelectorAll("footer button:last-child");
    const undo = () => ui.container.querySelector<HTMLButtonElement>(".fleet-talk-draft-tools button");
    click(quotes[0]);
    const first = ui.input.value;
    expect(ui.container.querySelector(".fleet-talk-draft-tools small")).not.toBeNull();
    click(quotes[1]);
    expect(ui.input.value).toContain(t("missions.talk.quoted", { label: "b", excerpt: "Ready" }));
    click(undo());
    expect(ui.input.value).toBe(first);
    expect(undo()).toBeNull();
    click(quotes[1]);
    setValue(ui.input, "Edited manually");
    expect(undo()).toBeNull();
    click(quotes[0]);
    const edited = "Keep this " + ui.input.value;
    ui.input.setRangeText("Keep this ", 0, 0);
    click(undo());
    expect(ui.input.value).toBe(edited);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.container.textContent).toContain(t("missions.talk.undoSkipped"));
    expect(undo()).toBeNull();
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each(["button", "shortcut"])("입력 이벤트 없이 초안이 바뀌면 이전 내용 전송을 막고 재확인 후 최신 내용만 보낸다 (%s)", async method => {
  const ui = openChat();
  try {
    ui.input.setRangeText("latest\n\tversion", 7, ui.input.value.length);
    ui.input.setSelectionRange(7, "Review latest\n\t".length, "backward");
    if (method === "button") click(ui.send);
    else pressKey(ui.input, "Enter", { ctrlKey: true });
    expect(ui.sendDraft).not.toHaveBeenCalled();
    expect(ui.input.value).toBe("Review latest version");
    expect(document.activeElement).toBe(ui.input);
    expect([ui.input.selectionStart, ui.input.selectionEnd, ui.input.selectionDirection])
      .toEqual([7, "Review latest ".length, "backward"]);
    const notice = document.getElementById(ui.input.getAttribute("aria-describedby")!)!;
    expect(notice.textContent).toBe(t("missions.talk.draftUpdated"));
    expect(ui.send.getAttribute("aria-describedby")).toBe(notice.id);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.container.querySelector("[data-receipt]")).toBeNull();
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id, text]) => [id, text])).toEqual([
      ["a", "Review latest version"], ["b", "Review latest version"],
    ]);
    expect(notice.isConnected).toBe(false);
    expect(ui.input.value).toBe("");
  } finally { ui.unmount(); }
});

it("실시간 출력이 갱신돼도 입력 이벤트 없는 수정을 보존하고 전송 전에 재확인한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    ui.input.focus();
    ui.input.setRangeText("latest", 7, ui.input.value.length);
    ui.input.setSelectionRange(7, 13, "backward");
    Object.assign(ui.output, { seq: "2", text: "Updated screen" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.container.querySelector("pre")?.textContent).toBe("Updated screen");
    expect(ui.input.value).toBe("Review latest");
    expect([ui.input.selectionStart, ui.input.selectionEnd, ui.input.selectionDirection]).toEqual([7, 13, "backward"]);
    click(ui.send);
    expect(ui.sendDraft).not.toHaveBeenCalled();
    expect(ui.container.textContent).toContain(t("missions.talk.draftUpdated"));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("대화를 떠날 때 편집창의 최신 내용과 선택을 한 줄로 저장하고 이전 인용 취소만 지운다", () => {
  const ui = openChat();
  try {
    click(ui.container.querySelector("footer button:last-child"));
    expect(ui.container.querySelector(".fleet-talk-draft-tools button")?.textContent).toBe(t("missions.talk.undoQuote"));
    ui.input.setRangeText("new\n\tinstructions", 0, ui.input.value.length);
    ui.input.setSelectionRange(1, 5, "backward");
    ui.rerender(<div />);
    ui.rerender(ui.chat(ui.members));
    const editor = ui.container.querySelector("textarea")!;
    expect(editor.value).toBe("new instructions");
    expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([1, 4, "backward"]);
    expect(ui.container.querySelector(".fleet-talk-draft-tools button")).toBeNull();
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each(["sent", "check"])("전송 중 읽기 전용 편집창의 변경은 대화에 저장하지 않는다 (%s)", async result => {
  const ui = openChat();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  ui.sendDraft.mockImplementation(async () => {
    await pending;
    if (result === "check") throw new Error("Unknown");
  });
  try {
    ui.input.focus();
    click(ui.send);
    expect(ui.input.readOnly).toBe(true);
    ui.input.setRangeText("Unexpected edit", 0, ui.input.value.length);
    ui.rerender(<div />);
    await act(async () => { finish(); await pending; });
    ui.rerender(ui.chat(ui.members));
    expect(ui.container.querySelector("textarea")?.value).toBe(result === "sent" ? "" : "Review both");
    expect(ui.container.querySelectorAll('[data-receipt="' + result + '"]')).toHaveLength(2);
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { finish(); ui.unmount(); }
});

it("편집창에만 생긴 제어 문자도 다시 검사하고 수정하면 전송 보류 안내를 지운다", () => {
  const ui = openChat();
  try {
    ui.input.setRangeText("\u202e", 0, 0);
    click(ui.send);
    expect(ui.send.disabled).toBe(true);
    expect(ui.input.getAttribute("aria-invalid")).toBe("true");
    expect(ui.container.textContent).toContain(t("summary.draftControlChars"));
    setValue(ui.input, "Corrected");
    expect(ui.input.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.textContent).not.toContain(t("missions.talk.draftUpdated"));
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("스크롤 없는 짧은 출력도 카드별로 고정하고 최신 화면에 복귀할 때까지 전송하지 않는다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    const freeze = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-freeze")!;
    expect(freeze.getAttribute("aria-label")).toBe(t("missions.talk.freezeFor", { name: "a" }));
    expect(freeze.getAttribute("aria-controls")).toBe(a.id);
    freeze.focus();
    click(freeze);
    expect(document.activeElement).toBe(a);
    expect(a.getAttribute("aria-label")).toBe(t("missions.talk.pausedFor", { name: "a" }));
    expect(ui.send.disabled).toBe(true);
    ui.agentScreen.mockClear();
    Object.assign(ui.output, { seq: "2", text: "Latest" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.agentScreen.mock.calls).toEqual([["b"]]);
    expect(a.textContent).toBe("Ready");
    expect(b.textContent).toBe("Latest");
    expect(ui.container.querySelector(".fleet-talk-jumps button")?.getAttribute("aria-controls")).toBe(a.id);
    pressKey(ui.input, "Enter", { ctrlKey: true });
    ui.rerender(ui.chat([ui.members[1], ui.members[0]]));
    expect(freeze.getAttribute("aria-controls")).toBe(a.id);
    expect(freeze.getAttribute("aria-label")).toBe(t("missions.talk.latestFor", { name: "a" }));
    click(freeze);
    expect(document.activeElement).toBe(a);
    expect(a.textContent).toBe("Latest");
    expect(a.getAttribute("aria-label")).toBe("a");
    expect(ui.agentScreen.mock.calls).toEqual([["b"], ["a"]]);
    expect(ui.container.querySelector(".fleet-talk-jumps")).toBeNull();
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.input.value).toBe("Review both");
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("수동 고정은 끝까지 스크롤해도 유지되며 선택하지 않은 카드의 고정은 전송을 막지 않는다", () => {
  const ui = openChat();
  try {
    const a = ui.container.querySelector("pre")!;
    click(ui.boxes[0]);
    click(ui.container.querySelector(".fleet-talk-freeze"));
    readEarlier(a);
    a.scrollTop = 400;
    dispatch(a, new Event("scroll"));
    expect(a.dataset.paused).toBe("manual");
    expect(ui.send.disabled).toBe(false);
    click(ui.boxes[0]);
    expect(ui.send.disabled).toBe(true);
    pressKey(a, "End");
    expect(a.hasAttribute("data-paused")).toBe(false);
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("멈춘 카드는 중간 출력을 읽지 않고 End로 복귀할 때 최신 화면을 한 번만 읽는다", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    ui.agentScreen.mockClear();
    for (const seq of ["2", "3", "4"]) {
      Object.assign(ui.output, { seq, text: "Output " + seq });
      act(() => { vi.advanceTimersByTime(1000); });
    }
    expect(ui.agentScreen.mock.calls).toEqual([["b"], ["b"], ["b"]]);
    expect(a.textContent).toBe("Ready");
    expect(b.textContent).toBe("Output 4");
    const changed = a.closest("article")!.querySelector("[data-screen-update=changed]")!;
    expect(changed.textContent).toBe(t("missions.talk.screenChanged"));
    expect(a.getAttribute("aria-describedby")).toBe(changed.id);
    expect(b.closest("article")?.querySelector("[data-screen-update]")).toBeNull();
    expect(ui.send.disabled).toBe(true);
    Object.assign(ui.output, { seq: "5", text: "Output 5" });
    pressKey(a, "End");
    expect(a.textContent).toBe("Output 5");
    expect(a.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.querySelector("[data-screen-update]")).toBeNull();
    expect(ui.agentScreen.mock.calls.filter(([id]) => id === "a")).toHaveLength(1);
    expect(ui.sendDraft).not.toHaveBeenCalled();
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id, , , seq]) => [id, seq])).toEqual([["a", "5"], ["b", "5"]]);
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("카드를 재배치해도 화면을 다시 읽지 않고 새 AI만 갱신하며 빈 대화에서는 조회를 멈춘다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    expect(vi.getTimerCount()).toBe(1);
    ui.agentScreen.mockClear();
    ui.rerender(ui.chat([b, a]));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.agentScreen).not.toHaveBeenCalled();
    const replacement = { ...a, pane: { ...a.pane, agent: { ...a.pane.agent!, pid: 2 } } };
    ui.rerender(ui.chat([b, replacement]));
    expect(ui.agentScreen.mock.calls).toEqual([["a"]]);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    ui.rerender(ui.chat([]));
    expect(vi.getTimerCount()).toBe(0);
    ui.rerender(ui.chat([b]));
    expect(vi.getTimerCount()).toBe(1);
    expect(ui.agentScreen.mock.calls).toEqual([["a"], ["b"]]);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.input.value).toBe("Review both");
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("화면 갱신 중에는 멈춘 출력과 선택을 보존하고 갱신이 끝나도 직접 복귀할 때까지 기다린다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const bubble = ui.container.querySelector("pre")!;
    readEarlier(bubble);
    ui.agentScreen.mockClear();
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? null : ui.output.seq);
    ui.agentScreenUpdating.mockImplementation(id => id === "a");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(ui.container.querySelector("[data-screen-update=updating]")).not.toBeNull();
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    expect(bubble.scrollTop).toBe(180);
    expect(ui.agentScreen).not.toHaveBeenCalled();
    ui.draftOutputSeq.mockImplementation(() => "2");
    ui.agentScreenUpdating.mockReturnValue(false);
    Object.assign(ui.output, { seq: "2", text: "Updated" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.container.querySelector("[data-screen-update=changed]")).not.toBeNull();
    expect(bubble.textContent).toBe("Ready");
    expect(bubble.scrollTop).toBe(180);
    expect(ui.send.disabled).toBe(true);
    expect(ui.agentScreen.mock.calls).toEqual([["b"]]);
    click(ui.container.querySelector(".fleet-talk-review button"));
    expect(bubble.textContent).toBe("Updated");
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("전송 직전에 한 화면이 갱신되면 전체 전송을 막고 갱신 후에도 명시적 전송을 기다린다", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    ui.draftOutputSeq.mockImplementation(id => id === "b" ? null : ui.output.seq);
    ui.agentScreenUpdating.mockImplementation(id => id === "b");
    click(ui.send);
    expect(ui.send.disabled).toBe(true);
    const reason = document.getElementById(ui.input.getAttribute("aria-describedby")!);
    expect(reason?.textContent).toBe(t("missions.talk.waitForScreen", { name: "b" }));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    pressKey(ui.input, "Enter", { ctrlKey: true });
    ui.draftOutputSeq.mockImplementation(() => "2");
    ui.agentScreenUpdating.mockReturnValue(false);
    Object.assign(ui.output, { seq: "2", text: "Updated" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.sendDraft).not.toHaveBeenCalled();
    expect(ui.input.value).toBe("Review both");
    expect(ui.send.disabled).toBe(false);
    expect(ui.input.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id, , , seq]) => [id, seq])).toEqual([["a", "2"], ["b", "2"]]);
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("이전 출력을 읽을 때 연결이 종료되면 선택을 무효화하고 복귀 후에도 자동으로 선택하지 않는다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    readEarlier(ui.container.querySelector("pre")!);
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? null : ui.output.seq);
    ui.agentScreen.mockImplementation(id => id === "a" ? null : { ...ui.output });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.boxes[0].disabled).toBe(true);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.container.querySelector(".fleet-talk-review")).toBeNull();
    ui.draftOutputSeq.mockImplementation(() => ui.output.seq);
    ui.agentScreen.mockImplementation(() => ({ ...ui.output }));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ui.boxes[0].disabled).toBe(false);
    expect(ui.send.disabled).toBe(true);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("수동 고정과 스크롤로 멈춘 화면을 함께 표시하고 갱신 중인 카드와 변경된 카드를 구분한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    click(ui.boxes[1]);
    click(ui.container.querySelector(".fleet-talk-freeze"));
    readEarlier(b);
    const jumps = () => ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-jumps button");
    const [first, second] = jumps();
    const description = (button: HTMLButtonElement) =>
      document.getElementById(button.getAttribute("aria-describedby")!)?.textContent;
    const status = ui.container.querySelector(".fleet-talk-changes [role=status]")!;
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 2, changed: 0 }));
    expect(description(first)).toBe(t("missions.talk.screenPaused"));
    expect(description(second)).toBe(t("missions.talk.screenPaused"));
    click(second);
    expect(document.activeElement).toBe(b);
    expect(b.scrollTop).toBe(180);
    act(() => { second.focus(); });
    ui.agentScreen.mockClear();
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? "1" : null);
    ui.agentScreenUpdating.mockImplementation(id => id === "b");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(description(second)).toBe(t("missions.talk.screenUpdating"));
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 2, changed: 0 }));
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? "1" : "2");
    ui.agentScreenUpdating.mockReturnValue(false);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(jumps()[0]).toBe(first);
    expect(jumps()[1]).toBe(second);
    expect(document.activeElement).toBe(second);
    expect(description(first)).toBe(t("missions.talk.screenPaused"));
    expect(description(second)).toBe(t("missions.talk.screenChanged"));
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 2, changed: 1 }));
    expect(ui.agentScreen).not.toHaveBeenCalled();
    expect(a.textContent).toBe("Ready");
    expect(b.scrollTop).toBe(180);
    expect(ui.boxes[0].checked).toBe(true);
    expect(ui.boxes[1].checked).toBe(false);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("수신자 선택과 무관하게 바뀐 화면으로 이동하고 순서가 바뀌어도 읽던 위치를 유지한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    const status = ui.container.querySelector(".fleet-talk-changes [role=status]")!;
    const jumps = () => ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-jumps button");
    readEarlier(a);
    readEarlier(b);
    click(ui.boxes[1]);
    ui.agentScreen.mockClear();
    ui.input.focus();
    expect(jumps()).toHaveLength(2);
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 2, changed: 0 }));
    Object.assign(ui.output, { seq: "2", text: "Latest" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.activeElement).toBe(ui.input);
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 2, changed: 2 }));
    const jump = jumps()[1];
    expect(jump.getAttribute("aria-label")).toBe(t("missions.talk.findCardFor", { name: "b" }));
    ui.rerender(ui.chat([ui.members[1], ui.members[0]]));
    expect(jumps()[0]).toBe(jump);
    expect(document.getElementById(jump.getAttribute("aria-controls")!)).toBe(b);
    const reveal = vi.fn();
    b.closest("article")!.scrollIntoView = reveal;
    act(() => { jump.focus(); });
    click(jump);
    expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(document.activeElement).toBe(b);
    expect(b.scrollTop).toBe(180);
    expect(b.textContent).toBe("Ready");
    expect(ui.agentScreen).not.toHaveBeenCalled();
    expect(ui.boxes[0].checked).toBe(true);
    expect(ui.boxes[1].checked).toBe(false);
    pressKey(b, "End");
    expect(ui.agentScreen.mock.calls).toEqual([["b"]]);
    expect(status.textContent).toBe(t("missions.talk.pausedSummary", { count: 1, changed: 1 }));
    expect(jumps()[0].getAttribute("aria-controls")).toBe(a.id);
    expect(ui.send.disabled).toBe(true);
    click(jumps()[0]);
    pressKey(a, "End");
    expect(jumps()).toHaveLength(0);
    expect(status.textContent).toBe("");
    expect(document.activeElement).toBe(a);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it.each(["수동", "스크롤"])("첫 %s 고정 전에 초점을 받은 화면을 기준으로 다음 변경 화면을 찾는다", mode => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    if (mode === "수동") click(ui.container.querySelector(".fleet-talk-freeze"));
    else {
      act(() => { a.focus(); });
      readEarlier(a);
    }
    readEarlier(b);
    expect(document.activeElement).toBe(a);
    ui.agentScreen.mockClear();
    ui.output.seq = "2";
    act(() => { vi.advanceTimersByTime(1000); });
    const [previous, next] = ui.container.querySelectorAll(".fleet-talk-change-nav button");
    const current = () => ui.container.querySelector('.fleet-talk-jumps [aria-current="location"]');
    const [first, second] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-jumps button");
    expect(current()).toBe(first);
    expect(next.getAttribute("aria-controls")).toBe(b.id);
    expect(previous.getAttribute("aria-controls")).toBe(b.id);
    dispatch(a, new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    expect(document.activeElement).toBe(b);
    expect(current()).toBe(second);
    expect(b.scrollTop).toBe(180);

    act(() => { first.focus(); });
    expect(current()).toBe(first);
    expect(previous.getAttribute("aria-controls")).toBe(b.id);
    const up = new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true });
    dispatch(first, up);
    expect(up.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(b);
    expect(current()).toBe(second);
    expect(ui.container.querySelectorAll("pre[data-paused]")).toHaveLength(2);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.input.value).toBe("Review both");
    expect(ui.agentScreen).not.toHaveBeenCalled();
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("처음 고정한 말풍선이 사라지면 남은 바로가기로 이동하되 초안을 쓰는 중에는 방해하지 않는다", () => {
  const ui = openChat();
  try {
    click(ui.container.querySelector(".fleet-talk-freeze"));
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(b);
    expect(document.activeElement).toBe(a);
    ui.rerender(ui.chat([ui.members[1]]));
    const jump = ui.container.querySelector(".fleet-talk-jumps button")!;
    expect(document.activeElement).toBe(jump);
    expect(jump.getAttribute("aria-current")).toBe("location");
    expect(jump.getAttribute("aria-controls")).toBe(b.id);
    ui.input.focus();
    setValue(ui.input, "Keep editing");
    ui.rerender(ui.chat([]));
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("Keep editing");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("변경 화면 이동은 그대로인 카드와 갱신 중인 카드를 건너뛰고 고정 화면과 초안을 유지한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [first, second] = ui.members;
    const extra = (id: string) => ({ ...second, label: id,
      pane: { ...second.pane, leafId: id, viewId: id, sessionId: id } });
    const third = extra("c"), fourth = extra("d");
    ui.rerender(ui.chat([first, second, third, fourth]));
    click(ui.boxes[1]);
    const [a, b, c, d] = ui.container.querySelectorAll("pre");
    for (const bubble of [a, b, c, d]) readEarlier(bubble);
    const [previous, next] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-change-nav button");
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(next.tabIndex).toBe(-1);
    ui.input.focus();
    ui.agentScreen.mockClear();
    ui.draftOutputSeq.mockImplementation(id => id === "d" ? null : id === "b" ? "1" : "2");
    ui.agentScreenUpdating.mockImplementation(id => id === "d");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.activeElement).toBe(ui.input);
    expect(next.getAttribute("aria-controls")).toBe(a.id);
    expect(previous.getAttribute("aria-controls")).toBe(c.id);
    expect(next.tabIndex).toBe(0);
    click(next);
    expect(document.activeElement).toBe(a);
    expect(next.getAttribute("aria-controls")).toBe(c.id);
    click(next);
    expect(document.activeElement).toBe(c);
    click(previous);
    expect(document.activeElement).toBe(a);
    const move = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, altKey: true, ...options });
      dispatch(document.activeElement!, event);
      return event.defaultPrevented;
    };
    expect(move("ArrowDown", { isComposing: true })).toBe(false);
    expect(move("ArrowDown", { shiftKey: true })).toBe(false);
    expect(move("ArrowDown", { altKey: false })).toBe(false);
    expect(document.activeElement).toBe(a);
    expect(move("ArrowUp")).toBe(true);
    expect(document.activeElement).toBe(c);
    expect(move("ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(a);
    act(() => { b.focus(); });
    expect(next.getAttribute("aria-controls")).toBe(c.id);
    expect(previous.getAttribute("aria-controls")).toBe(a.id);
    previous.focus();
    expect(move("ArrowUp")).toBe(true);
    expect(document.activeElement).toBe(a);
    ui.rerender(ui.chat([third, first, second, fourth]));
    expect(next.getAttribute("aria-controls")).toBe(c.id);
    click(next);
    expect(document.activeElement).toBe(c);
    expect(c.scrollTop).toBe(180);
    expect(a.scrollTop).toBe(180);
    expect(ui.container.querySelectorAll(".fleet-talk-jumps button")).toHaveLength(4);
    expect(ui.agentScreen).not.toHaveBeenCalled();
    expect(ui.boxes[0].checked).toBe(true);
    expect(ui.boxes[1].checked).toBe(false);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("추가 갱신 중에는 변경 바로가기를 유지하고 대상이 사라질 때만 초점을 복구한다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    readEarlier(b);
    ui.agentScreen.mockClear();
    ui.output.seq = "2";
    act(() => { vi.advanceTimersByTime(1000); });
    const [first, second] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-jumps button");
    act(() => { first.focus(); });
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? null : ui.output.seq);
    ui.agentScreenUpdating.mockImplementation(id => id === "a");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(document.activeElement).toBe(first);
    expect(ui.agentScreen).not.toHaveBeenCalled();
    ui.rerender(ui.chat([ui.members[1]]));
    expect(document.activeElement).toBe(second);
    click(second);
    expect(document.activeElement).toBe(b);
    ui.rerender(ui.chat([]));
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("추가 갱신 도중 최신 화면으로 복귀해도 갱신이 끝나기 전에는 전송할 수 없다", () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = openChat();
  try {
    const a = ui.container.querySelector("pre")!;
    readEarlier(a);
    Object.assign(ui.output, { seq: "2", text: "Intermediate" });
    act(() => { vi.advanceTimersByTime(1000); });
    ui.draftOutputSeq.mockImplementation(id => id === "a" ? null : ui.output.seq);
    ui.agentScreenUpdating.mockImplementation(id => id === "a");
    act(() => { vi.advanceTimersByTime(1000); });
    click(ui.container.querySelector(".fleet-talk-jumps button"));
    pressKey(a, "End");
    expect(ui.container.querySelector(".fleet-talk-jumps")).toBeNull();
    expect(a.closest("article")?.querySelector("[data-screen-update=updating]")).not.toBeNull();
    expect(ui.send.disabled).toBe(true);
    pressKey(ui.input, "Enter", { ctrlKey: true });
    ui.draftOutputSeq.mockImplementation(() => ui.output.seq);
    ui.agentScreenUpdating.mockReturnValue(false);
    Object.assign(ui.output, { seq: "3", text: "Latest" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(a.textContent).toBe("Latest");
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it.each([1, 2])("선택한 수신자 %i명의 이전 출력만 최신으로 바꾸고 초안과 선택을 유지한다", count => {
  vi.useFakeTimers();
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    readEarlier(b);
    if (count === 1) click(ui.boxes[1]);
    ui.agentScreen.mockClear();
    Object.assign(ui.output, { seq: "2", text: "Latest" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(a.textContent).toBe("Ready");
    expect(b.textContent).toBe("Ready");
    expect(ui.agentScreen).not.toHaveBeenCalled();
    const notice = ui.container.querySelector(".fleet-talk-review [role=status]")!;
    expect(notice.textContent).toBe(t("missions.talk.reviewing", { names: count === 1 ? "a" : "a / b" }));
    expect(ui.input.getAttribute("aria-describedby")).toBe(notice.id);
    expect(ui.send.getAttribute("aria-describedby")).toBe(notice.id);
    expect(ui.send.disabled).toBe(true);
    pressKey(ui.input, "Enter", { ctrlKey: true });
    const resume = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-review button")!;
    expect(resume.textContent).toBe(t("missions.talk.resumeSelected", { count }));
    resume.focus();
    click(resume);
    expect(ui.agentScreen.mock.calls.map(([id]) => id)).toEqual(count === 1 ? ["a"] : ["a", "b"]);
    expect(a.textContent).toBe("Latest");
    expect(b.textContent).toBe(count === 1 ? "Ready" : "Latest");
    expect(b.scrollTop).toBe(count === 1 ? 180 : 500);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("Review both");
    expect(ui.input.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(count);
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); vi.useRealTimers(); }
});

it("줄바꿈으로 높이가 늘면 실시간 말풍선만 끝을 따라가고 읽던 화면과 초안을 유지한다", () => {
  const observe = vi.fn();
  const disconnect = vi.fn();
  let resize!: (...targets: Element[]) => void;
  vi.stubGlobal("ResizeObserver", class {
    observe = observe;
    disconnect = disconnect;
    constructor(notify: (entries: { target: Element }[]) => void) {
      resize = (...targets) => notify(targets.map(target => ({ target })));
    }
  });
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    expect(observe.mock.calls.map(([target]) => target)).toEqual([a, b]);
    readEarlier(a);
    let height = 240;
    Object.defineProperties(b, {
      clientHeight: { value: 100 }, scrollHeight: { get: () => height },
    });
    b.scrollTop = 140;
    ui.input.focus();
    ui.agentScreen.mockClear();
    height = 520;
    resize(a, b);
    expect(a.scrollTop).toBe(180);
    expect(b.scrollTop).toBeGreaterThanOrEqual(420);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.send.disabled).toBe(true);
    expect(ui.agentScreen).not.toHaveBeenCalled();

    click(b.closest("article")!.querySelector(".fleet-talk-freeze"));
    b.scrollTop = 130;
    height = 640;
    resize(a, b);
    expect(b.scrollTop).toBe(130);
    expect(b.dataset.paused).toBe("manual");
    pressKey(b, "End");
    height = 880;
    resize(b);
    expect(b.scrollTop).toBeGreaterThanOrEqual(780);
    expect(a.scrollTop).toBe(180);
    expect(ui.input.value).toBe("Review both");
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(2);

    const oldResize = resize;
    ui.rerender(ui.chat([ui.members[1]]));
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenLastCalledWith(b);
    b.scrollTop = 0;
    oldResize(b);
    expect(b.scrollTop).toBe(0);
    resize(b);
    expect(b.scrollTop).toBeGreaterThanOrEqual(780);

    ui.rerender(<div />);
    expect(disconnect).toHaveBeenCalledTimes(2);
    b.scrollTop = 0;
    resize(b);
    expect(b.scrollTop).toBe(0);
  } finally { ui.unmount(); vi.unstubAllGlobals(); }
});

it("스크롤 범위가 줄어도 읽기 상태를 유지하고 End 키나 개별 복귀 버튼은 해당 화면에 초점을 둔다", () => {
  const ui = openChat();
  try {
    const [a, b] = ui.container.querySelectorAll("pre");
    readEarlier(a);
    readEarlier(b);
    a.focus();
    Object.defineProperty(a, "scrollHeight", { value: 100 });
    a.scrollTop = 0;
    dispatch(a, new Event("scroll"));
    pressKey(a, "End", { shiftKey: true });
    pressKey(a, "End", { isComposing: true });
    expect(ui.container.querySelectorAll("footer .link")).toHaveLength(2);
    pressKey(a, "End");
    expect(document.activeElement).toBe(a);
    expect(ui.send.disabled).toBe(true);
    const latest = ui.container.querySelector<HTMLButtonElement>("footer .link")!;
    expect(latest.getAttribute("aria-label")).toBe(t("missions.talk.latestFor", { name: "b" }));
    latest.focus();
    click(latest);
    expect(document.activeElement).toBe(b);
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("화면 크기 변경으로 하단에 밀려도 멈춰 있고 직접 끝까지 내린 뒤에도 중복 세션 차단은 유지한다", () => {
  const ui = openChat({ sessionId: "a" });
  try {
    const bubble = ui.container.querySelector("pre")!;
    readEarlier(bubble);
    Object.defineProperty(bubble, "scrollHeight", { value: 220 });
    bubble.scrollTop = 120;
    dispatch(bubble, new Event("scroll"));
    expect(ui.container.querySelector(".fleet-talk-review")).not.toBeNull();
    bubble.scrollTop = 60;
    dispatch(bubble, new Event("scroll"));
    bubble.scrollTop = 120;
    dispatch(bubble, new Event("scroll"));
    expect(ui.container.querySelector(".fleet-talk-review")).toBeNull();
    expect(ui.send.disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("missions.talk.duplicateSession", { first: "a", second: "b" }));
    click(ui.boxes[1]);
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("여러 단어로 AI를 찾아 이동해도 기존 수신자와 초안, 멈춘 출력은 바뀌지 않는다", () => {
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    ui.rerender(ui.chat([{ ...a, label: "#01 · Codex · Web" },
      { ...b, label: "#02 · Claude · 결제 API".normalize("NFD") }]));
    click(ui.boxes[1]);
    const bubble = ui.container.querySelector("pre")!;
    readEarlier(bubble);
    const toggle = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-find button")!;
    click(toggle);
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
    expect(document.activeElement).toBe(search);
    setValue(search, "Ready");
    expect(result.textContent).toBe(t("missions.agents.noMatch"));
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(search);
    setValue(search, "  결제   claude  ");
    expect(result.textContent).toContain("1 / 1 · #02");
    pressKey(search, "Enter", { isComposing: true });
    pressKey(search, "Enter", { keyCode: 229 });
    pressKey(search, "Enter", { ctrlKey: true });
    expect(document.activeElement).toBe(search);
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(ui.boxes[1]);
    expect(ui.boxes[0].checked).toBe(true);
    expect(ui.boxes[1].checked).toBe(false);
    expect(ui.container.querySelector("pre")).toBe(bubble);
    expect(bubble.scrollTop).toBe(180);
    expect(ui.send.disabled).toBe(true);
    expect(ui.input.value).toBe("Review both");
    search.focus();
    pressKey(search, "Escape", { isComposing: true });
    expect(search.isConnected).toBe(true);
    pressKey(search, "Escape");
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("검색 결과 순서가 바뀌어도 같은 AI를 따라가고 읽기 전용 카드는 출력으로 이동한다", () => {
  const ui = openChat();
  try {
    click(ui.boxes[1]);
    const [a, b] = ui.members;
    const first = { ...a, label: "API · Alpha" };
    const second = { ...b, label: "API · Beta", pane: { ...b.pane, readOnly: true } };
    ui.rerender(ui.chat([first, second]));
    click(ui.container.querySelector(".fleet-talk-find button"));
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
    const [, previous, next, jump] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-find button");
    setValue(search, "api");
    pressKey(search, "ArrowUp");
    expect(result.textContent).toContain("2 / 2 · API · Beta");
    pressKey(search, "ArrowDown");
    expect(result.textContent).toContain("1 / 2 · API · Alpha");
    click(previous);
    ui.rerender(ui.chat([second, first]));
    expect(result.textContent).toContain("1 / 2 · API · Beta");
    click(jump);
    expect(document.activeElement).toBe(ui.container.querySelector("pre"));
    click(next);
    click(jump);
    expect(document.activeElement).toBe(ui.boxes[0]);
    next.focus();
    ui.rerender(ui.chat([first]));
    expect(result.textContent).toContain("1 / 1 · API · Alpha");
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(search);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(1);
    click(jump);
    expect(document.activeElement).toBe(ui.boxes[0]);
    ui.rerender(ui.chat([]));
    expect(document.activeElement).toBe(search);
    expect(result.textContent).toBe(t("missions.agents.noMatch"));
    expect(jump.getAttribute("aria-disabled")).toBe("true");
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("검색 범위 밖의 새 출력은 검색창을 다시 그리지 않고 범위를 넓히면 최신 읽음 상태를 반영한다", () => {
  const previous = useTerminalActivity.getState().unread;
  const remote = activitySessionKey("remote", "a");
  const ui = openChat({ hostId: "remote", sessionId: "a" });
  const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
  const renderedFinder = () => jsx.mock.calls.some(([type, props]) =>
    type === "div" && (props as Record<string, unknown>).className === "fleet-talk-find");
  const update = (...keys: string[]) => act(() => useTerminalActivity.setState({ unread: new Set(keys) }));
  try {
    update();
    const filter = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-unread")!;
    jsx.mockClear();
    update("shell");
    expect(renderedFinder()).toBe(false);
    click(filter);
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    const status = ui.container.querySelector(".fleet-talk-find [role=status]")!;
    setValue(search, "remote");
    const widen = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-widen")!;
    expect(widen.textContent).toBe(t("missions.groups.clearSearch"));
    expect(widen.getAttribute("aria-controls")).toBe(status.id);
    expect(search.getAttribute("aria-describedby")?.split(" ")).toContain(widen.id);
    jsx.mockClear();
    update("a");
    expect(renderedFinder()).toBe(false);
    expect(widen.textContent).toBe(t("missions.talk.moreUnread", { count: 1 }));
    expect(ui.boxes[0].closest("article")?.querySelector(".fleet-talk-read")).not.toBeNull();
    expect(status.textContent).toBe(t("missions.talk.noUnread"));
    expect(filter.textContent).toBe(t("missions.agents.unread") + " (0)");

    update("a", remote);
    expect(renderedFinder()).toBe(true);
    expect(status.textContent).toContain("1 / 1 · b");
    jsx.mockClear();
    update(remote);
    expect(renderedFinder()).toBe(false);
    expect(widen.textContent).toBe(t("missions.groups.clearSearch"));
    expect(ui.boxes[0].closest("article")?.querySelector(".fleet-talk-read")).toBeNull();
    update("a", remote);
    expect(renderedFinder()).toBe(false);
    expect(document.activeElement).toBe(search);
    setValue(search, "");
    expect(status.textContent).toContain("1 / 2 · a");
    update(remote);
    expect(status.textContent).toContain("1 / 1 · b");
    update("a");
    expect(status.textContent).toContain("1 / 1 · a");
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(ui.boxes[0].closest("article")?.querySelector("pre"));
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally {
    jsx.mockRestore();
    ui.unmount();
    useTerminalActivity.setState({ unread: previous });
  }
});

it("검색어만 지우면 새 출력 필터를 유지하고 기존 결과 뒤에 가려진 첫 카드부터 탐색한다", () => {
  const previous = useTerminalActivity.getState().unread;
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    ui.rerender(ui.chat([{ ...a, label: "Web" }, { ...b, label: "API" }]));
    act(() => useTerminalActivity.setState({ unread: new Set(["a", "b", "unrelated"]) }));
    const filter = ui.container.querySelector(".fleet-talk-unread")!;
    click(filter);
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    setValue(search, "web");
    const widen = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-widen")!;
    expect(widen.textContent).toBe(t("missions.talk.moreUnread", { count: 1 }));
    widen.focus();
    click(widen);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(widen.isConnected).toBe(false);
    expect(search.getAttribute("aria-describedby")?.split(" ")).not.toContain(widen.id);
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(ui.container.querySelector(".fleet-talk-find [role=status]")?.textContent).toContain("2 / 2 · API");
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(ui.boxes[1].closest("article")!.querySelector("pre"));
    expect(useTerminalActivity.getState().unread).toEqual(new Set(["a", "b", "unrelated"]));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); useTerminalActivity.setState({ unread: previous }); }
});

it("검색에 가려진 응답 대기 카드가 생기면 편집을 방해하지 않고 검색어만 지워 찾을 수 있다", () => {
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    const filter = ui.container.querySelector(".fleet-talk-waiting")!;
    click(filter);
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    setValue(search, "missing");
    const widen = ui.container.querySelector(".fleet-talk-widen")!;
    const status = ui.container.querySelector(".fleet-talk-find [role=status]")!;
    expect(status.textContent).toBe(t("missions.talk.noWaiting"));
    ui.input.focus();
    const waiting = { ...b, activity: "waiting" as const };
    ui.rerender(ui.chat([a, waiting]));
    expect(document.activeElement).toBe(ui.input);
    expect(widen.textContent).toBe(t("missions.talk.moreWaiting", { count: 1 }));
    search.focus();
    pressKey(search, "Enter", { isComposing: true });
    expect(document.activeElement).toBe(search);
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(widen);
    pressKey(widen, "ArrowUp");
    expect(document.activeElement).toBe(search);
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(widen);
    expect(search.value).toBe("missing");
    click(widen);
    expect(document.activeElement).toBe(search);
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(status.textContent).toContain("1 / 1 · b");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("새 출력에서 읽음 표시하면 같은 세션과 검색 밖의 카드를 건너뛰고 다음 결과로 순환한다", () => {
  const previous = useTerminalActivity.getState().unread;
  const ui = openChat();
  try {
    const [a, b] = ui.members;
    const alias = { ...b.pane, leafId: "alias", viewId: "alias" };
    const other = { ...a.pane, leafId: "other", viewId: "other", sessionId: "other" };
    const remote = { ...a.pane, leafId: "remote", viewId: "remote", hostId: "remote" };
    const remoteKey = activitySessionKey("remote", "a");
    act(() => {
      useWorkbenchStore.setState({ panes: { a: a.pane, b: b.pane, alias, other, remote } });
      useTerminalActivity.setState({ unread: new Set(["a", "b", "other", remoteKey]) });
    });
    ui.rerender(ui.chat([
      { ...a, label: "API first" }, { ...b, label: "API middle" },
      { ...b, label: "API mirror", pane: alias }, { ...a, label: "Web", pane: other },
      { ...a, label: "API last", pane: remote },
    ]));
    const cards = ui.container.querySelectorAll(".fleet-talk-grid article");
    const read = (index: number) => cards[index].querySelector<HTMLButtonElement>(".fleet-talk-read button")!;
    const last = cards[4].querySelector("pre")!;
    readEarlier(last);
    const filter = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-unread")!;
    click(filter);
    const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
    const status = ui.container.querySelector(".fleet-talk-find [role=status]")!;
    setValue(search, "API");
    pressKey(search, "ArrowDown");
    pressKey(search, "Enter");
    expect(document.activeElement).toBe(cards[1].querySelector("pre"));
    read(1).focus();
    click(read(1));
    expect(document.activeElement).toBe(last);
    expect(last.scrollTop).toBe(180);
    expect(read(4).disabled).toBe(true);
    expect(status.textContent).toContain("2 / 2 · API last");
    expect(useTerminalActivity.getState().unread).toEqual(new Set(["a", "other", remoteKey]));
    pressKey(last, "End");
    click(read(4));
    expect(document.activeElement).toBe(cards[0].querySelector("pre"));
    expect(status.textContent).toContain("1 / 1 · API first");
    click(read(0));
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("API");
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(status.textContent).toBe(t("missions.talk.noUnread"));
    expect(useTerminalActivity.getState().unread).toEqual(new Set(["other"]));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); useTerminalActivity.setState({ unread: previous }); }
});

it("새 출력 확인 중 화면이 바뀌거나 외부에서 읽음 처리하면 다른 카드로 초점을 옮기지 않는다", () => {
  const previous = useTerminalActivity.getState().unread;
  const ui = openChat();
  try {
    act(() => useTerminalActivity.setState({ unread: new Set(["a", "b"]) }));
    click(ui.container.querySelector(".fleet-talk-unread"));
    const read = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-read button")!;
    read.focus();
    Object.assign(ui.output, { seq: "2", text: "Updated" });
    click(read);
    expect(document.activeElement).toBe(read);
    expect(useTerminalActivity.getState().unread).toEqual(new Set(["a", "b"]));
    ui.input.focus();
    act(() => useTerminalActivity.setState({ unread: new Set(["b"]) }));
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); useTerminalActivity.setState({ unread: previous }); }
});

it("수신자 목록에서 중복 창만 제외하고 남은 창에만 명시적으로 전송한다", async () => {
  const ui = openChat({ sessionId: "a" });
  try {
    expect(ui.send.disabled).toBe(true);
    const [first, second] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-picks button");
    expect(first.getAttribute("aria-label")).toBe(t("missions.talk.removeRecipient", { name: "a" }));
    first.focus();
    click(first);
    expect(document.activeElement).toBe(second);
    expect(ui.boxes[0].checked).toBe(false);
    expect(ui.boxes[1].checked).toBe(true);
    expect(ui.input.value).toBe("Review both");
    expect(ui.send.disabled).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id, text]) => [id, text])).toEqual([["b", "Review both"]]);
  } finally { ui.unmount(); }
});

it("마지막 수신자를 제외하면 초안과 이전 출력은 유지하고 입력창에서 다시 선택할 수 있다", () => {
  const ui = openChat();
  try {
    const bubble = ui.container.querySelector("pre")!;
    readEarlier(bubble);
    const picks = () => ui.container.querySelectorAll<HTMLButtonElement>(".fleet-talk-picks button");
    click(picks()[1]);
    expect(document.activeElement).toBe(picks()[0]);
    expect(ui.send.disabled).toBe(true);
    click(picks()[0]);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe("Review both");
    const hint = ui.container.querySelector(".fleet-talk-pick-hint [role=status]")!;
    expect(hint.textContent).toBe(t("missions.talk.chooseRecipient"));
    expect(ui.input.getAttribute("aria-describedby")).toBe(hint.id);
    expect(ui.send.getAttribute("aria-describedby")).toBe(hint.id);
    pressKey(ui.input, "Enter", { ctrlKey: true });
    click(ui.container.querySelector(".fleet-talk-pick-hint button"));
    expect(document.activeElement).toBe(ui.boxes[0]);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    click(ui.boxes[0]);
    expect(ui.container.querySelector(".fleet-talk-pick-hint")).toBeNull();
    expect(ui.container.querySelector(".fleet-talk-review")).not.toBeNull();
    expect(bubble.scrollTop).toBe(180);
    expect(ui.send.disabled).toBe(true);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("전체 해제 뒤에는 입력 가능한 카드만 안내하고 읽기 전용이면 이동 버튼을 숨긴다", () => {
  const ui = openChat();
  try {
    const clear = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-recipients > button")!;
    expect(clear.textContent).toBe(t("missions.talk.clearRecipients"));
    clear.focus();
    click(clear);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.container.querySelector(".fleet-talk-recipients")).toBeNull();
    const [a, b] = ui.members;
    const readOnly = { ...a, pane: { ...a.pane, readOnly: true } };
    ui.rerender(ui.chat([readOnly, b]));
    click(ui.container.querySelector(".fleet-talk-pick-hint button"));
    expect(document.activeElement).toBe(ui.boxes[1]);
    ui.rerender(ui.chat([readOnly]));
    expect(ui.container.querySelector(".fleet-talk-pick-hint button")).toBeNull();
    expect(ui.container.querySelector(".fleet-talk-pick-hint")?.textContent).toBe(t("missions.talk.noRecipient"));
    ui.rerender(ui.chat([]));
    const empty = document.getElementById(ui.input.getAttribute("aria-describedby")!);
    expect(empty?.textContent).toBe(t("missions.agents.empty"));
    expect(ui.send.textContent).toBe(t("missions.talk.sendDirect"));
    expect(ui.input.value).toBe("Review both");
    expect(ui.send.disabled).toBe(true);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("일부 전송 확인이 필요하면 순서와 이름이 바뀌어도 원래 AI의 화면으로만 이동한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(t("summary.sendUnknown")));
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.members;
    ui.rerender(ui.chat([{ ...b, label: "#01 · API" }, a]));
    const cards = ui.container.querySelectorAll("article");
    const status = cards[0].querySelector("[data-last-send=check]")!;
    expect(status.textContent).toContain(t("missions.talk.check"));
    expect(cards[0].querySelector("input")?.getAttribute("aria-describedby")).toBe(status.id);
    expect(cards[1].querySelector("[data-last-send=sent]")?.textContent).toContain(t("missions.talk.sent"));
    expect(ui.container.querySelector("[data-receipt=sent] button")).toBeNull();
    expect(ui.container.querySelector("[data-receipt=check] bdi")?.textContent).toBe("#01 · API");
    const jump = ui.container.querySelector<HTMLButtonElement>("[data-receipt=check] button[aria-controls]")!;
    expect(jump.getAttribute("aria-label")).toBe(t("missions.talk.findCardFor", { name: "#01 · API" }));
    expect(jump.getAttribute("aria-controls")).toBe(cards[0].id);
    jump.focus();
    click(jump);
    expect(document.activeElement).toBe(cards[0].querySelector("pre"));
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
    expect(b.open).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("같은 초안을 한 곳에만 다시 보내도 다른 미확인 결과와 초안은 남아 있다", async () => {
  const ui = openChat();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const summary = () => ui.container.querySelector(".fleet-talk-summary")?.textContent;
  try {
    ui.sendDraft.mockRejectedValueOnce(new Error("A unknown")).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    expect(summary()).toBe(t("missions.talk.deliverySummary", { total: 2, sent: 0, pending: 0, check: 2 }));
    ui.sendDraft.mockReturnValueOnce(pending);
    click(ui.boxes[0]);
    click(ui.send);
    expect(summary()).toBe(t("missions.talk.deliverySummary", { total: 2, sent: 0, pending: 1, check: 1 }));
    expect(ui.container.querySelector("[data-receipt]")?.textContent).toContain("B unknown");
    expect(ui.container.textContent).not.toContain("A unknown");
    await act(async () => { finish(); await pending; });
    expect(summary()).toBe(t("missions.talk.deliverySummary", { total: 2, sent: 1, pending: 0, check: 1 }));
    expect(ui.input.value).toBe("Review both");
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.sendDraft).toHaveBeenCalledTimes(3);
    ui.rerender(<div />);
    ui.rerender(ui.chat(ui.members));
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain("B unknown");
    click(ui.container.querySelectorAll("input")[1]);
    await act(async () => { ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")!.click(); });
    expect(summary()).toBe(t("missions.talk.deliverySummary", { total: 2, sent: 2, pending: 0, check: 0 }));
    expect(ui.container.querySelector("textarea")?.value).toBe("");
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a", "b"]);
  } finally { finish(); ui.unmount(); }
});

it("알림을 개별로 닫고 복원해도 전송 결과와 초안이 남고 키보드 초점을 유지한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockRejectedValueOnce(new Error("A unknown")).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    const toggle = ui.container.querySelector<HTMLButtonElement>(".fleet-delivery-toggle")!;
    expect(toggle.getAttribute("aria-label")).toContain(" · a");
    toggle.focus();
    click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.textContent).toBe(t("missions.talk.restoreAlert"));
    expect(ui.container.querySelector("[data-receipt]")?.textContent).toContain("B unknown");
    expect(ui.container.querySelector("[data-receipt=dismissed]")?.textContent).toContain("A unknown");
    expect(ui.container.querySelector("[data-last-send=dismissed]")?.textContent).toContain(t("missions.talk.dismissed"));
    const summary = ui.container.querySelector(".fleet-talk-summary")!;
    expect(summary.textContent).toContain(t("missions.talk.deliverySummary", { total: 2, sent: 0, pending: 0, check: 1 }));
    expect(summary.textContent).toContain(t("missions.talk.dismissedCount", { count: 1 }));
    click(toggle);
    expect(ui.container.querySelectorAll("[data-receipt=check]")).toHaveLength(2);
    expect(summary.textContent).toBe(t("missions.talk.deliverySummary", { total: 2, sent: 0, pending: 0, check: 2 }));
    expect(ui.input.value).toBe("Review both");
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("다른 전송이 완료돼도 닫은 알림을 성공으로 처리하지 않고 새 오류는 다시 알린다", async () => {
  const ui = openChat();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    ui.sendDraft.mockRejectedValueOnce(new Error("First")).mockReturnValueOnce(pending);
    await act(async () => { ui.send.click(); });
    click(ui.container.querySelector(".fleet-delivery-toggle"));
    expect(ui.container.querySelector("[data-receipt=pending]")).not.toBeNull();
    await act(async () => { finish(); await pending; });
    expect(ui.input.value).toBe("Review both");
    expect(ui.container.querySelectorAll("[data-receipt=sent]")).toHaveLength(1);
    expect(ui.container.querySelector("[data-receipt=dismissed]")?.textContent).toContain("First");
    ui.sendDraft.mockRejectedValueOnce(new Error("Second"));
    click(ui.boxes[0]);
    await act(async () => { ui.send.click(); });
    expect(ui.container.querySelector("[data-receipt=dismissed]")).toBeNull();
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain("Second");
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a"]);
  } finally { finish(); ui.unmount(); }
});

it("같은 초안에서 카드로 이동하면 확인이 필요한 창에 초점만 두고 선택하거나 재전송하지 않는다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    const jump = () => ui.container.querySelector<HTMLButtonElement>(".fleet-talk-pick-hint button")!;
    const hint = ui.container.querySelector(".fleet-talk-pick-hint [role=status]")!;
    expect(hint.textContent).toBe(t("missions.talk.checkBeforeRetry", { name: "b" }));
    expect(jump().getAttribute("aria-controls")).toBe(ui.boxes[1].closest("article")!.id);
    expect(jump().getAttribute("aria-label")).toBe(t("missions.talk.findCardFor", { name: "b" }));
    click(jump());
    expect(document.activeElement).toBe(ui.boxes[1]);
    setValue(ui.input, "Another request");
    expect(hint.textContent).toBe(t("missions.talk.chooseRecipient"));
    expect(jump().hasAttribute("aria-controls")).toBe(false);
    click(jump());
    expect(document.activeElement).toBe(ui.boxes[0]);
    setValue(ui.input, "Review both  ");
    click(jump());
    expect(document.activeElement).toBe(ui.boxes[1]);
    const [a, b] = ui.members;
    ui.rerender(ui.chat([a, { ...b, pane: { ...b.pane, readOnly: true } }]));
    const originalCard = ui.boxes[1].closest("article")!;
    expect(jump().getAttribute("aria-controls")).toBe(originalCard.id);
    expect(jump().getAttribute("aria-describedby")).toBe(hint.id);
    expect(hint.textContent).toBe(t("missions.talk.checkOutputOnly", { name: "b" }));
    click(jump());
    expect(document.activeElement).toBe(originalCard.querySelector("pre"));
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.send.disabled).toBe(true);
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("여러 창의 입력이 미확인일 때 입력 가능한 원래 창을 우선하고 모두 닫히면 전송 기록을 안내한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockRejectedValue(new Error("Unknown"));
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.members;
    const readOnly = { ...a, pane: { ...a.pane, readOnly: true } };
    const jump = () => ui.container.querySelector<HTMLButtonElement>(".fleet-talk-pick-hint button")!;
    ui.rerender(ui.chat([readOnly, b]));
    click(jump());
    expect(document.activeElement).toBe(ui.boxes[1]);
    ui.rerender(ui.chat([readOnly]));
    click(jump());
    expect(document.activeElement).toBe(ui.boxes[0].closest("article")!.querySelector("pre"));
    ui.rerender(ui.chat([]));
    expect(jump().textContent).toContain(t("missions.talk.reviewDelivery", { count: 2 }));
    const description = document.getElementById(ui.input.getAttribute("aria-describedby")!);
    expect(description?.textContent).toBe(t("missions.talk.checkReceipt"));
    click(jump());
    expect(document.activeElement).toBe(ui.container.querySelector("[data-receipt=check]"));
    expect(ui.input.value).toBe("Review both");
    expect(ui.send.disabled).toBe(true);
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("같은 AI의 다른 창도 중복 입력을 경고하되 결과와 선택은 원래 창에서 옮기지 않는다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.members;
    const alias = { ...a, label: "A2", pane: { ...a.pane, viewId: "a2", leafId: "a2" } };
    ui.rerender(ui.chat([alias, b]));
    const other = ui.container.querySelector<HTMLInputElement>(".fleet-talk-grid input")!;
    expect(other.checked).toBe(false);
    expect(other.closest("article")?.querySelector("[data-last-send]")).toBeNull();
    expect(ui.container.querySelector("[data-receipt=sent] bdi")?.textContent).toBe("a");
    click(other);
    click(ui.boxes[1]);
    const warning = ui.container.querySelector(".fleet-talk-repeat")!;
    expect(warning.textContent).toBe(t("missions.talk.repeatWarning", { names: "A2" }));
    expect(ui.input.getAttribute("aria-describedby")).toBe(warning.id);
    click(ui.container.querySelector(".fleet-talk-retry button"));
    expect(other.checked).toBe(false);
    expect(ui.boxes[1].checked).toBe(true);
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "b"]);
  } finally { ui.unmount(); }
});

it.each(["host", "agent"])("세션 번호가 같아도 호스트나 AI가 바뀌면 중복 입력으로 취급하지 않는다 (%s)", async change => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.members;
    const pane = change === "host" ? { ...a.pane, hostId: "remote" }
      : { ...a.pane, agent: { ...a.pane.agent!, detected_at_ms: 2 } };
    ui.rerender(ui.chat([{ ...a, pane }, b]));
    const replacement = ui.container.querySelector<HTMLInputElement>(".fleet-talk-grid input")!;
    click(replacement);
    expect(replacement.checked).toBe(true);
    expect(ui.container.querySelector(".fleet-talk-repeat")).toBeNull();
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("이미 입력한 창의 재전송이 미확인이어도 중복 경고를 유지하고 입력 이력이 없는 창부터 안내한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"))
      .mockRejectedValueOnce(new Error("A retry unknown"));
    await act(async () => { ui.send.click(); });
    click(ui.boxes[0]);
    setValue(ui.input, "Review both  ");
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.container.querySelectorAll("[data-receipt=check]");
    expect(a.textContent).toContain("A retry unknown");
    expect(a.textContent).toContain(t("missions.talk.confirmedWrite"));
    expect(b.textContent).toContain("B unknown");
    expect(b.textContent).not.toContain(t("missions.talk.confirmedWrite"));
    expect(ui.container.querySelector("[data-receipt=sent]")).toBeNull();
    click(ui.container.querySelector(".fleet-talk-pick-hint button"));
    expect(document.activeElement).toBe(ui.boxes[1]);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    click(ui.boxes[0]);
    click(ui.boxes[1]);
    expect(ui.container.querySelector(".fleet-talk-repeat")?.textContent)
      .toBe(t("missions.talk.repeatWarning", { names: "a" }));
    click(ui.container.querySelector(".fleet-talk-retry button"));
    expect(ui.boxes[0].checked).toBe(false);
    expect(ui.boxes[1].checked).toBe(true);
    expect(ui.sendDraft).toHaveBeenCalledTimes(3);
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a", "b"]);
    expect(ui.container.querySelector(".fleet-talk-pick-hint [role=status]")?.textContent)
      .toBe(t("missions.talk.checkRepeat", { name: "a" }));
    expect(ui.input.value).toBe("Review both  ");
  } finally { ui.unmount(); }
});

it("재전송 알림을 닫고 대화를 다시 열어도 이전 입력을 경고하되 새 메시지에는 이력을 넘기지 않는다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValue(new Error("Unknown"));
    await act(async () => { ui.send.click(); });
    click(ui.boxes[0]);
    await act(async () => { ui.send.click(); });
    click(ui.container.querySelector("[data-receipt=check] .fleet-delivery-toggle"));
    expect(ui.container.querySelector("[data-receipt=dismissed]")?.textContent).toContain(t("missions.talk.confirmedWrite"));
    ui.rerender(<div />);
    ui.rerender(ui.chat(ui.members));
    const box = ui.container.querySelector(".fleet-talk-grid input");
    click(box);
    expect(ui.container.querySelector(".fleet-talk-repeat")?.textContent)
      .toBe(t("missions.talk.repeatWarning", { names: "a" }));
    setValue(ui.container.querySelector("textarea")!, "Different request");
    await act(async () => { ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")!.click(); });
    expect(ui.sendDraft).toHaveBeenCalledTimes(4);
    const result = ui.container.querySelector("[data-receipt=check]")!;
    expect(result.textContent).toContain("Unknown");
    expect(result.textContent).not.toContain(t("missions.talk.confirmedWrite"));
    click(box);
    expect(ui.container.querySelector("input:checked")).toBe(box);
    expect(ui.container.querySelector(".fleet-talk-repeat")).toBeNull();
  } finally { ui.unmount(); }
});

it("이미 입력한 수신자는 재전송 전에 알리고 내용을 수정하면 새 전송으로 구분한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    click(ui.boxes[0]);
    const warning = ui.container.querySelector(".fleet-talk-repeat")!;
    expect(warning.textContent).toBe(t("missions.talk.repeatWarning", { names: "a" }));
    expect(ui.input.getAttribute("aria-describedby")).toBe(warning.id);
    expect(ui.send.getAttribute("aria-describedby")).toBe(warning.id);
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
    setValue(ui.input, "Next request");
    expect(ui.container.querySelector(".fleet-talk-repeat")).toBeNull();
    expect(ui.send.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain("B unknown");
    await act(async () => { ui.send.click(); });
    expect(ui.container.querySelectorAll("[data-receipt]")).toHaveLength(1);
    expect(ui.container.querySelector("[data-receipt=sent] bdi")?.textContent).toBe("a");
    expect(ui.container.querySelector(".fleet-talk-summary")).toBeNull();
    expect(ui.input.value).toBe("");
  } finally { ui.unmount(); }
});

it.each(["Review both", "Review both   "])("편집 후 같은 터미널 입력으로 돌아오면 이미 입력된 창만 제외할 수 있다 · %j", async restored => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    click(ui.boxes[0]);
    click(ui.boxes[1]);
    setValue(ui.input, " Review both");
    expect(ui.container.querySelector(".fleet-talk-retry")).toBeNull();
    setValue(ui.input, restored);
    const warning = ui.container.querySelector(".fleet-talk-repeat")!;
    const exclude = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-retry button")!;
    expect(warning.textContent).toBe(t("missions.talk.repeatWarning", { names: "a" }));
    expect(exclude.getAttribute("aria-describedby")).toBe(warning.id);
    expect(exclude.textContent).toBe(t("missions.talk.excludeSent", { count: 1 }));
    exclude.focus();
    click(exclude);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe(restored);
    expect(ui.boxes[0].checked).toBe(false);
    expect(ui.boxes[1].checked).toBe(true);
    expect(ui.container.querySelector(".fleet-talk-retry")).toBeNull();
    expect(ui.input.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain("B unknown");
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "b"]);
    expect(ui.container.querySelectorAll("[data-receipt=sent]")).toHaveLength(2);
    expect(ui.input.value).toBe("");
    setValue(ui.input, restored);
    click(ui.boxes[0]);
    expect(ui.container.querySelector(".fleet-talk-repeat")).toBeNull();
  } finally { ui.unmount(); }
});

it("미확인 초안을 편집하고 대화를 다시 연 뒤 원문으로 재시도해도 다른 창의 결과를 잃지 않는다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockRejectedValueOnce(new Error("A unknown")).mockRejectedValueOnce(new Error("B unknown"));
    await act(async () => { ui.send.click(); });
    setValue(ui.input, "New draft");
    ui.input.focus();
    ui.input.setSelectionRange(1, 4, "backward");
    ui.rerender(<div />);
    ui.rerender(ui.chat(ui.members));
    const editor = ui.container.querySelector("textarea")!;
    expect(editor.value).toBe("New draft");
    expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([1, 4, "backward"]);
    expect(document.activeElement).toBe(ui.container.querySelector("[data-receipt=check]"));
    setValue(editor, "Review both");
    click(ui.container.querySelector(".fleet-talk-grid input"));
    await act(async () => { ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")!.click(); });
    expect(ui.sendDraft.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a"]);
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain("B unknown");
    expect(editor.value).toBe("Review both");
    click(ui.container.querySelector(".fleet-talk-grid input"));
    click(ui.container.querySelector(".fleet-talk-retry button"));
    expect(ui.container.querySelector("input:checked")).toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")?.disabled).toBe(true);
    expect(ui.sendDraft).toHaveBeenCalledTimes(3);
  } finally { ui.unmount(); }
});

it("같은 위치에 새 AI가 실행되면 수신자 안내에서 대체 카드나 성공한 창 대신 원래 전송 결과로 이동한다", async () => {
  const ui = openChat();
  try {
    ui.sendDraft.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(t("summary.sendUnknown")));
    await act(async () => { ui.send.click(); });
    const [a, b] = ui.members;
    const replacement = { ...b.pane, agent: { ...b.pane.agent!, detected_at_ms: 2 } };
    ui.rerender(ui.chat([a, { ...b, pane: replacement }]));
    const result = ui.container.querySelector("[data-receipt=check]")!;
    expect(result.querySelector("bdi")?.textContent).toBe(b.label);
    expect(result.textContent).toContain(t("missions.talk.cardUnavailable"));
    expect(result.textContent).toContain(t("summary.sendUnknown"));
    expect(result.querySelector("button[aria-controls]")).toBeNull();
    expect(result.querySelectorAll("button")).toHaveLength(1);
    const hint = ui.container.querySelector(".fleet-talk-pick-hint [role=status]")!;
    const jump = ui.container.querySelector(".fleet-talk-pick-hint button")!;
    expect(hint.textContent).toBe(t("missions.talk.checkReceipt"));
    expect(jump.getAttribute("aria-controls")).toBe(result.id);
    expect(jump.textContent).toContain(t("missions.talk.reviewDelivery", { count: 1 }));
    ui.input.focus();
    click(jump);
    expect(document.activeElement).toBe(result);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    click(result.querySelector(".fleet-delivery-toggle"));
    expect(result.getAttribute("data-receipt")).toBe("dismissed");
    expect(hint.textContent).toBe(t("missions.talk.chooseRecipient"));
    expect(b.open).not.toHaveBeenCalled();
    expect(ui.container.querySelectorAll("article")[1].querySelector("[data-last-send]")).toBeNull();
    expect(ui.input.value).toBe("Review both");
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("전송 전 UTF-8 한도와 숨은 제어 문자를 안내하고 수정하는 동안 수신자를 유지한다", async () => {
  const ui = openChat();
  try {
    const limit = "한".repeat(1365); // 4095 bytes plus Enter.
    const remaining = () => ui.container.querySelector(".fleet-talk-draft-tools small");
    setValue(ui.input, "a".repeat(3582));
    expect(remaining()).toBeNull();
    setValue(ui.input, "a".repeat(3583));
    expect(remaining()?.textContent).toBe(t("missions.talk.remainingBytes", { count: "512" }));
    setValue(ui.input, "a".repeat(3583) + "📦한  ");
    expect(remaining()?.textContent).toBe(t("missions.talk.remainingBytes", { count: "505" }));
    setValue(ui.input, limit + "📦");
    expect(remaining()).toBeNull();
    expect(ui.send.disabled).toBe(true);
    expect(ui.input.getAttribute("aria-invalid")).toBe("true");
    const message = document.getElementById(ui.input.getAttribute("aria-describedby")!);
    expect(message?.textContent).toBe(t("missions.talk.tooLong", { excess: "4" }));
    expect(ui.send.getAttribute("aria-describedby")).toBe(message?.id);
    setValue(ui.input, "review\u202eabc");
    expect(ui.send.disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("summary.draftControlChars"));
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.container.querySelector("[data-receipt]")).toBeNull();
    expect(ui.sendDraft).not.toHaveBeenCalled();
    setValue(ui.input, limit + "  ");
    expect(ui.input.hasAttribute("aria-invalid")).toBe(false);
    expect(ui.send.disabled).toBe(false);
    await act(async () => { ui.send.click(); });
    expect(ui.sendDraft).toHaveBeenCalledTimes(2);
  } finally { ui.unmount(); }
});

it("숨은 문자를 앞에서부터 선택하고 붙여넣기 마커 전체를 한 번에 지정한다", () => {
  const ui = openChat();
  try {
    const prefix = "🧭 한글 ";
    const end = "끝";
    const locate = () => ui.container.querySelector(".fleet-talk-draft-tools button");
    const controls = ["\u202e", "\x1b[201~", "\u0085", "\x7f"];
    setValue(ui.input, prefix + controls.join("") + end);
    for (const [index, control] of controls.entries()) {
      const button = locate()!;
      expect(button.textContent).toBe(t("missions.talk.selectControl"));
      expect(button.getAttribute("aria-describedby")).toBe(ui.input.getAttribute("aria-describedby"));
      click(button);
      expect(document.activeElement).toBe(ui.input);
      expect(ui.input.value).toBe(prefix + controls.slice(index).join("") + end);
      expect([ui.input.selectionStart, ui.input.selectionEnd]).toEqual([prefix.length, prefix.length + control.length]);
      expect(ui.send.disabled).toBe(true);
      setValue(ui.input, ui.input.value.slice(0, ui.input.selectionStart) + ui.input.value.slice(ui.input.selectionEnd));
    }
    expect(locate()).toBeNull();
    expect(ui.input.value).toBe(prefix + end);
    expect(ui.send.disabled).toBe(false);
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each([
  ["한".repeat(1364) + "ab", "한끝"],
  ["한".repeat(1363) + "ab", "👩‍💻끝"],
])("초과 부분 선택은 UTF-8 한도에 걸친 글자 전체를 포함하고 끝 공백은 남긴다 · %#", (prefix, excess) => {
  const ui = openChat();
  try {
    const value = prefix + excess + "  ";
    setValue(ui.input, value);
    const button = ui.container.querySelector(".fleet-talk-draft-tools button")!;
    expect(button.textContent).toBe(t("missions.talk.selectOverflow"));
    click(button);
    expect(document.activeElement).toBe(ui.input);
    expect(ui.input.value).toBe(value);
    expect([ui.input.selectionStart, ui.input.selectionEnd]).toEqual([prefix.length, prefix.length + excess.length]);
    expect(ui.send.disabled).toBe(true);
    setValue(ui.input, prefix + "  ");
    expect(ui.send.disabled).toBe(false);
    expect(ui.container.querySelector(".fleet-talk-draft-tools button")).toBeNull();
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("입력 이벤트 없이 초안이 바뀌면 이전 오류 위치를 선택하지 않는다", () => {
  const ui = openChat();
  try {
    setValue(ui.input, "a\u202eb");
    ui.input.setRangeText("새 초안", 0, ui.input.value.length, "end");
    click(ui.container.querySelector(".fleet-talk-draft-tools button"));
    expect(ui.input.value).toBe("새 초안");
    expect(ui.input.selectionStart).toBe(ui.input.value.length);
    expect(ui.input.selectionEnd).toBe(ui.input.value.length);
    expect(ui.input.hasAttribute("aria-invalid")).toBe(false);
    expect(ui.sendDraft).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("다른 화면에서 한 세션에 전송 중이면 전체 선택을 보존하고 완료 후 자동 전송하지 않는다", async () => {
  const ui = openChat();
  let finish!: (value: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  let prior!: Promise<void>;
  try {
    expect(ui.send.disabled).toBe(false);
    act(() => { prior = submitReviewedDraft({ sendReviewedDraft: () => pending }, "previous", "1", () => true, "b"); });
    expect(ui.send.disabled).toBe(true);
    expect(ui.container.textContent).toContain(t("missions.talk.sessionPending", { name: "b" }));
    ui.send.click();
    await act(async () => { finish(true); await prior; });
    expect(ui.sendDraft).not.toHaveBeenCalled();
    expect(ui.container.querySelectorAll("input:checked")).toHaveLength(2);
    expect(ui.send.disabled).toBe(false);
    expect(ui.input.value).toBe("Review both");
  } finally { ui.unmount(); finish(true); await prior; }
});

it.each(["local", "remote"])("같은 세션 ID의 중복 여부를 호스트까지 구분한다 · %s", hostId => {
  const ui = openChat({ sessionId: "a", hostId });
  try {
    expect(ui.send.disabled).toBe(hostId === "local");
    if (hostId === "local") {
      expect(ui.container.textContent).toContain(t("missions.talk.duplicateSession", { first: "a", second: "b" }));
      click(ui.boxes[1]);
      expect(ui.send.disabled).toBe(false);
    }
  } finally { ui.unmount(); }
});
