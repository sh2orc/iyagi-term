import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../i18n";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const saved = useWorkbenchStore.getState();

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  act(() => useWorkbenchStore.setState({ modal: null, panes: saved.panes, tabs: saved.tabs }));
});

function render(controller: Partial<SessionController>): void {
  act(() => root.render(
    <ControllerContext.Provider value={controller as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
}

/** 브라우저가 알리는 누름 횟수(`detail`)를 단 클릭: 더블클릭의 둘째 누름은 2다. */
function press(target: Element, detail: number): boolean {
  let accepted = true;
  act(() => { accepted = target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })); });
  return accepted;
}

/** 막지 않은 Enter keydown은 브라우저가 초점 단추의 클릭으로 바꾼다 — 막혔는지를 돌려준다. */
function enterIgnored(target: Element, repeat: boolean): boolean {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat });
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

/** WebKit의 두드림처럼: 터치인 것은 pointerdown만 알리고, 클릭은 이어 두드려도 누름 횟수 1로 온다. 받았는지를 돌려준다. */
function tap(target: Element, at: number, pointerType = "touch"): boolean {
  const down = new PointerEvent("pointerdown", { bubbles: true, pointerType });
  Object.defineProperty(down, "timeStamp", { value: at });
  let accepted = true;
  act(() => {
    target.dispatchEvent(down);
    accepted = target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
  return accepted;
}

/** 확인창을 여는 팔레트의 줄처럼 확인창 밖에 있다가 두드리면 사라지는 자리. */
function tapOpener(at: number): void {
  const row = document.body.appendChild(document.createElement("button"));
  tap(row, at);
  row.remove();
}

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent?.includes(label))!;

it("창 닫기 확인은 더블클릭의 둘째 누름과 길게 누른 Enter를 받지 않고, 새로 누른 것은 받는다", () => {
  const confirmClosePanes = vi.fn();
  act(() => {
    useWorkbenchStore.setState({ panes: { a: {
      leafId: "a", viewId: "view", sessionId: "session", workloadId: "work", title: "sh",
      cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
    } } });
    useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "tab", leafIds: ["a"] });
  });
  render({ confirmClosePanes });
  const cancel = button(t("terminal.close.cancel"));
  expect(document.activeElement).toBe(cancel);

  // 확인창을 연 Enter를 누른 채로 두면 반복이 초점을 받은 취소에 온다.
  expect(enterIgnored(cancel, true)).toBe(true);
  expect(enterIgnored(button(t("terminal.close.terminate")), true)).toBe(true);
  expect(enterIgnored(cancel, false)).toBe(false);

  // 확인창을 연 더블클릭의 둘째 누름이 그 자리에 온 단추·체크박스에 닿는다.
  for (const label of ["terminal.close.terminate", "terminal.close.detach", "terminal.close.cancel"]) press(button(t(label)), 2);
  const remember = host.querySelector<HTMLInputElement>("#close-panes-remember")!;
  expect(press(remember, 2)).toBe(false);
  expect(confirmClosePanes).not.toHaveBeenCalled();
  expect(useWorkbenchStore.getState().modal?.kind).toBe("close-panes");
  expect(button(t("terminal.close.detach")).disabled).toBe(false);

  // 키보드와 보조 기술의 누름(횟수 0)과 첫 클릭(1)은 그대로다.
  press(remember, 1);
  expect(button(t("terminal.close.detach")).disabled).toBe(true);
  press(remember, 0);
  expect(button(t("terminal.close.detach")).disabled).toBe(false);
  press(button(t("terminal.close.terminate")), 1);
  expect(confirmClosePanes.mock.calls).toEqual([[["a"], true, "tab", false]]);
  expect(useWorkbenchStore.getState().modal).toBeNull();
});

it("종료 확인은 더블클릭의 둘째 누름과 길게 누른 Enter를 받지 않고, 새로 누른 것은 받는다", () => {
  const confirmQuit = vi.fn(() => new Promise<void>(() => {}));
  const cancelQuit = vi.fn();
  act(() => useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 2 }));
  render({ confirmQuit, cancelQuit, quitPending: false } as unknown as Partial<SessionController>);
  const cancel = button(t("quit.cancel"));
  expect(document.activeElement).toBe(cancel);

  expect(enterIgnored(cancel, true)).toBe(true);
  expect(enterIgnored(cancel, false)).toBe(false);

  for (const label of ["quit.keep", "quit.terminate", "quit.cancel"]) press(button(t(label)), 2);
  expect(confirmQuit).not.toHaveBeenCalled();
  expect(cancelQuit).not.toHaveBeenCalled();

  press(button(t("quit.terminate")), 1);
  expect(confirmQuit.mock.calls).toEqual([[true, { remember: false }]]);
});

it("종료 확인은 확인창을 연 두드림에서 0.5초 안에 이어진 두드림을 받지 않고, 그 뒤의 두드림은 받는다", () => {
  const confirmQuit = vi.fn(() => new Promise<void>(() => {}));
  tapOpener(1000);
  act(() => useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 2 }));
  render({ confirmQuit, cancelQuit: vi.fn(), quitPending: false } as unknown as Partial<SessionController>);

  // 더블탭의 둘째 두드림, 그리고 연달아 세 번째 두드림.
  expect(tap(button(t("quit.keep")), 1150)).toBe(false);
  expect(tap(button(t("quit.terminate")), 1499)).toBe(false);
  expect(confirmQuit).not.toHaveBeenCalled();

  expect(tap(button(t("quit.keep")), 1500)).toBe(true);
  expect(confirmQuit.mock.calls).toEqual([[false, { remember: false }]]);
});

it("창 닫기 확인은 이어진 두드림만 거른다 — 마우스·키보드와 확인창 안에서 이어 누른 것은 받는다", () => {
  const confirmClosePanes = vi.fn();
  act(() => {
    useWorkbenchStore.setState({ panes: { a: {
      leafId: "a", viewId: "view", sessionId: "session", workloadId: "work", title: "sh",
      cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
    } } });
  });
  tapOpener(1000);
  act(() => useWorkbenchStore.getState().openModal({ kind: "close-panes", tabId: "tab", leafIds: ["a"] }));
  render({ confirmClosePanes });
  const remember = host.querySelector<HTMLInputElement>("#close-panes-remember")!;
  const detach = button(t("terminal.close.detach"));

  expect(tap(button(t("terminal.close.terminate")), 1200)).toBe(false);
  expect(tap(remember, 1300)).toBe(false);
  expect(detach.disabled).toBe(false);
  expect(confirmClosePanes).not.toHaveBeenCalled();

  // 같은 0.5초 안이어도 터치가 아닌 누름은 그대로다.
  tap(remember, 1350, "mouse");
  expect(detach.disabled).toBe(true);
  tapOpener(2000);
  tapOpener(2100);
  press(remember, 0);
  expect(detach.disabled).toBe(false);

  // 확인창 안에서 빠르게 이어 누른 것은 확인창을 연 두드림의 연속이 아니다.
  tap(remember, 4000);
  expect(detach.disabled).toBe(true);
  tap(remember, 4200);
  expect(detach.disabled).toBe(false);
  tap(button(t("terminal.close.terminate")), 4400);
  expect(confirmClosePanes.mock.calls).toEqual([[["a"], true, "tab", false]]);
});
