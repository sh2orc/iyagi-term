import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { copyOnSelectFailedMessage, copySelectionOnRelease } from "./copyOnSelect";

/** 선택하면 바로 복사: 켜져 있을 때 왼쪽 버튼 누름이 끝나면(창 어디서 떼든) 그때의 선택만 복사한다. */

let writeText: ReturnType<typeof vi.fn>;
let selection = "";
const terminal = { hasSelection: () => selection !== "", getSelection: () => selection };

beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  selection = "";
  usePreferences.getState().setCopyOnSelect(true);
});

afterEach(() => {
  usePreferences.getState().resetPreference("copyOnSelect");
  vi.unstubAllGlobals();
});

const release = () => window.dispatchEvent(new MouseEvent("mouseup"));

it("누르고 끌어 고른 글을 뗄 때 복사한다 — 누를 때가 아니라 뗄 때의 선택", () => {
  selection = "old";
  copySelectionOnRelease({ button: 0 }, terminal);
  expect(writeText).not.toHaveBeenCalled();
  selection = "npm run build";
  release();
  expect(writeText).toHaveBeenCalledWith("npm run build");
  // 한 번의 누름에 한 번만.
  release();
  expect(writeText).toHaveBeenCalledTimes(1);
});

it("선택 중 다른 창에서 자동 복사를 끄면 버튼을 놓아도 클립보드를 덮어쓰지 않는다", async () => {
  selection = "previous selection";
  copySelectionOnRelease({ button: 0 }, terminal);
  const key = usePreferences.persist.getOptions().name;
  if (!key) throw new Error("Missing preferences storage key");
  const saved = JSON.parse(localStorage.getItem(key)!);
  saved.state.copyOnSelect = false;
  localStorage.setItem(key, JSON.stringify(saved));
  await usePreferences.persist.rehydrate();
  expect(usePreferences.getState().copyOnSelect).toBe(false);
  release();
  expect(writeText).not.toHaveBeenCalled();

  usePreferences.getState().setCopyOnSelect(true);
  selection = "next selection";
  copySelectionOnRelease({ button: 0 }, terminal);
  release();
  expect(writeText.mock.calls).toEqual([["next selection"]]);
});

it("터미널 밖에서 다른 버튼을 먼저 떼도 왼쪽 버튼을 놓을 때의 선택만 복사한다", () => {
  copySelectionOnRelease({ button: 0 }, terminal);
  selection = "partial";
  window.dispatchEvent(new MouseEvent("mousedown", { button: 1, buttons: 5 }));
  window.dispatchEvent(new MouseEvent("mouseup", { button: 1, buttons: 1 }));
  selection = "complete";
  release();
  expect(writeText.mock.calls).toEqual([["complete"]]);
});

it("고른 것 없이 뗀 클릭·오른쪽 버튼·꺼진 설정은 클립보드를 건드리지 않는다", () => {
  copySelectionOnRelease({ button: 0 }, terminal);
  release();
  selection = "word";
  copySelectionOnRelease({ button: 2 }, terminal);
  release();
  usePreferences.getState().setCopyOnSelect(false);
  copySelectionOnRelease({ button: 0 }, terminal);
  release();
  copySelectionOnRelease({ button: 0 }, null);
  release();
  expect(writeText).not.toHaveBeenCalled();
});

it("선택 중 창 포커스를 잃으면 다른 터미널에서 뗄 때 이전 선택을 복사하지 않는다", () => {
  const oldTerminal = { hasSelection: () => true, getSelection: () => "old pane" };
  const newTerminal = { hasSelection: () => true, getSelection: () => "new pane" };
  copySelectionOnRelease({ button: 0 }, oldTerminal);
  window.dispatchEvent(new Event("blur"));

  copySelectionOnRelease({ button: 0 }, newTerminal);
  release();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith("new pane");
});

it.each([false, true])("이전 mouseup을 놓쳤어도 다음 클릭에 예전 선택을 복사하지 않는다 (다른 터미널: %s)", (inTerminal) => {
  selection = "old selection";
  copySelectionOnRelease({ button: 0 }, terminal);
  // 창 포커스는 그대로인 채 첫 mouseup이 누락되고 다른 곳에서 새 누름이 시작된다.
  const target = document.body.appendChild(document.createElement("div"));
  target.onmousedown = event => {
    event.stopPropagation();
    if (inTerminal) copySelectionOnRelease(event, { hasSelection: () => true, getSelection: () => "new selection" });
  };
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  release();
  target.remove();
  expect(writeText.mock.calls).toEqual(inTerminal ? [["new selection"]] : []);
});

it("명시적으로 취소하면 마우스를 놓거나 창 포커스를 잃어도 복사하지 않는다", () => {
  selection = "cancelled";
  const cleanup = copySelectionOnRelease({ button: 0 }, terminal);
  cleanup?.();
  release();
  window.dispatchEvent(new Event("blur"));
  expect(writeText).not.toHaveBeenCalled();
});

it("웹뷰가 쓰기를 거절하거나 클립보드 API가 없으면 조용히 넘어가지 않고 알린다", async () => {
  // 누른 채 5초가 넘은 끌기: WebKit·Chromium 모두 NotAllowedError로 거절한다.
  writeText.mockImplementation(() => Promise.reject(new DOMException("blocked", "NotAllowedError")));
  const failed = vi.fn();
  selection = "long selection";
  copySelectionOnRelease({ button: 0 }, terminal, failed);
  release();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  vi.stubGlobal("navigator", {});
  copySelectionOnRelease({ button: 0 }, terminal, failed);
  release();
  expect(failed).toHaveBeenCalledTimes(2);
});

it("클립보드 접근이 동기적으로 차단돼도 한 번 알리고 다음 선택은 정상 복사한다", () => {
  const failed = vi.fn();
  selection = "가나다\n".repeat(5000);
  writeText.mockImplementationOnce(() => { throw new DOMException("blocked", "SecurityError"); });
  copySelectionOnRelease({ button: 0 }, terminal, failed);
  release();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledTimes(1);

  copySelectionOnRelease({ button: 0 }, terminal, failed);
  release();
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith(selection);
  expect(failed).toHaveBeenCalledTimes(1);
});

it("실패 안내는 지금 복사 단축키를 알려 주고, 단축키를 껐으면 오른쪽 클릭 메뉴를 알려 준다", () => {
  const saved = usePreferences.getState().shortcutOverrides;
  try {
    expect(copyOnSelectFailedMessage()).toMatch(/⌘C|Ctrl\+Shift\+C/);
    usePreferences.setState({ shortcutOverrides: { copy: "pass" } });
    expect(copyOnSelectFailedMessage()).toBe(t("terminal.copyOnSelect.failedNoKey"));
  } finally {
    usePreferences.setState({ shortcutOverrides: saved });
  }
});
