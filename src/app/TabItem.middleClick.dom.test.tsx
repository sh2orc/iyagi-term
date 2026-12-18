import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type TabState } from "../store/workbenchStore";
import { LiveTabItem } from "./TabItem";

const initial = useWorkbenchStore.getState();
const tab: TabState = { id: "t1", title: "zsh", kind: "terminal", root: makeLeaf("t1", "view-t1", null) };
const onClose = vi.fn();
const onSelect = vi.fn();
let host: HTMLElement;
let root: Root;

function render(renaming: boolean): HTMLElement {
  act(() => root.render(
    <LiveTabItem tab={tab} index={0} tabCount={1} active renaming={renaming}
      onSelect={onSelect} onClose={onClose} onCloseAll={() => {}} onRenameStart={() => {}} onRenameCommit={() => {}} onRenameCancel={() => {}} />,
  ));
  return host.querySelector<HTMLElement>('[role="tab"]')!;
}

/** 실제 브라우저처럼 누름 → 뗌 → auxclick/click 순서로 보낸다. 누름의 기본 동작이 막혔는지 돌려준다. */
function press(target: HTMLElement, button: number): boolean {
  const init = { bubbles: true, cancelable: true, button };
  let prevented = false;
  act(() => {
    prevented = !target.dispatchEvent(new MouseEvent("mousedown", init));
    target.dispatchEvent(new MouseEvent("mouseup", init));
    target.dispatchEvent(new MouseEvent(button === 0 ? "click" : "auxclick", init));
  });
  return prevented;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.setState({ tabs: [tab], panes: {} });
  host = document.createElement("nav");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.setState(initial);
  onClose.mockReset();
  onSelect.mockReset();
  vi.unstubAllGlobals();
});

it("Shift+F10으로 연 탭 메뉴를 탐색하다 Escape를 누르면 선택한 탭으로 초점이 돌아온다", () => {
  const tab = render(false);
  const pressKey = (key: string, shiftKey = false) => {
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    });
  };
  tab.focus();
  pressKey("F10", true);
  const menu = document.querySelector('[role="menu"]')!;
  expect(menu.getAttribute("aria-label")).toBeTruthy();
  const items = menu.querySelectorAll('[role="menuitem"]:not([disabled])');
  expect(document.activeElement).toBe(items[0]);
  pressKey("ArrowDown");
  expect(document.activeElement).toBe(items[1]);
  pressKey("Escape");
  expect(menu.isConnected).toBe(false);
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tab);
  expect(onClose).not.toHaveBeenCalled();
});

it("가운데 버튼으로 누르면 ×처럼 닫고, 누름의 기본 동작(자동 스크롤·붙여넣기)을 막는다", () => {
  const element = render(false);
  expect(press(element, 1)).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSelect).not.toHaveBeenCalled();
  // × 위에서 눌러도 같다(한 번만).
  expect(press(element.querySelector<HTMLElement>(".tab-close")!, 1)).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("왼쪽·오른쪽 버튼과 이름을 고치는 중의 가운데 버튼은 닫지 않는다", () => {
  const element = render(false);
  expect(press(element, 0)).toBe(false);
  expect(onSelect).toHaveBeenCalledTimes(1);
  press(element, 2);
  expect(onClose).not.toHaveBeenCalled();
  const editing = render(true);
  expect(press(editing, 1)).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
});
