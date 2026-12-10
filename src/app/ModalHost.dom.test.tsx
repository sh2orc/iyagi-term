/**
 * ModalHost(happy-dom): 어느 대화상자든 초점이 안으로 들어오고 Esc로 닫힌다 — 닫기 단추가
 * 없는 검색처럼 바깥 클릭만으로 닫던 것도 키보드로 빠져나올 수 있게.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { usePreferences } from "../store/preferences";
import { useWorkbenchStore, type ModalState } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const cancelQuit = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  cancelQuit.mockReset();
  vi.unstubAllGlobals();
});

function render(controller: Partial<SessionController> = { cancelQuit, quitPending: false, clearSearchHighlights: vi.fn() }): void {
  act(() => root.render(
    <ControllerContext.Provider value={controller as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
}

function key(target: Element, init: KeyboardEventInit): void {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
}

describe("ModalHost", () => {
  it("초점이 밖(터미널 입력 칸)에 남은 채 열리면 안으로 옮기고, Esc로 닫는다", () => {
    const terminal = document.createElement("textarea");
    document.body.appendChild(terminal);
    terminal.focus();
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" });
    render();
    expect(host.contains(document.activeElement), "대화상자 안의 단추에 초점").toBe(true);
    key(document.activeElement!, { key: "Escape" });
    expect(useWorkbenchStore.getState().modal).toBeNull();
    terminal.remove();
  });

  it.each<[string, ModalState]>([
    ["검색", { kind: "search" }],
    ["pane 닫기 확인", { kind: "close-panes", leafIds: ["a"] }],
    ["붙여넣기 안내", { kind: "notice", message: "too large" }],
  ])("닫기 단추가 없어도 %s은(는) Esc로 닫힌다", (_name, modal) => {
    useWorkbenchStore.getState().openModal(modal);
    render();
    expect(host.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, { key: "Escape" });
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("조합 중인 Esc(한글 입력기)와 이미 처리된 Esc는 닫지 않는다", () => {
    useWorkbenchStore.getState().openModal({ kind: "search" });
    render();
    const input = document.activeElement!;
    key(input, { key: "Escape", isComposing: true });
    key(input, { key: "Escape", keyCode: 229 });
    // 이미 다른 처리기가 막은 Esc(WebKit이 조합 확정 때 229 없이 보내는 경우를 멱등으로).
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => { input.dispatchEvent(handled); });
    expect(useWorkbenchStore.getState().modal?.kind).toBe("search");
  });

  it("종료 확인은 자기 Esc(취소)를 그대로 쓴다 — 취소를 두 번 부르지 않는다", () => {
    useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
    render();
    key(document.activeElement!, { key: "Escape" });
    expect(cancelQuit).toHaveBeenCalledTimes(1);
  });

  it("다시 묻지 않기를 눌러도 터미널 종료를 처리하는 동안은 기존 설정을 유지한다", async () => {
    const previous = usePreferences.getState().quitBehavior;
    usePreferences.getState().setQuitBehavior("ask");
    let finish!: () => void;
    const confirmQuit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
      useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 1 });
      render({ confirmQuit });
      act(() => { host.querySelector<HTMLInputElement>(".quit-remember input")!.click(); });
      act(() => { host.querySelector<HTMLButtonElement>(".quit-choice-danger")!.click(); });
      expect(usePreferences.getState().quitBehavior).toBe("ask");
      expect(confirmQuit).toHaveBeenCalledWith(true, { remember: true });
    } finally {
      await act(async () => { finish(); });
      usePreferences.getState().setQuitBehavior(previous);
    }
  });
});


it.each([{ name: "Tab", shiftKey: false }, { name: "Shift+Tab", shiftKey: true }])("모달의 끝에서 $name도 뒤의 터미널로 빠지지 않고 안에서 순환한다", ({ shiftKey }) => {
  const terminal = document.createElement("textarea");
  document.body.appendChild(terminal);
  try {
    useWorkbenchStore.getState().openModal({ kind: "notice", message: "too large" });
    render();
    const button = host.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(button);
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(event); });
    // happy-dom은 기본 Tab 이동을 수행하지 않으므로, 막지 못한 경우만 브라우저처럼 뒤로 볼낸다.
    if (!event.defaultPrevented) terminal.focus();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("notice");
    expect(document.activeElement).toBe(button);
    expect(event.defaultPrevented).toBe(true);
  } finally {
    terminal.remove();
  }
});
