import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePreferences } from "../../store/preferences";
import { OVERRIDABLE_ACTIONS } from "../terminal/shortcuts";
import { ShortcutsPanel } from "./ShortcutsPanel";

let host: HTMLDivElement;
let root: Root;
const previous = usePreferences.getState().shortcutOverrides;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePreferences.setState({ shortcutOverrides: {} });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<><input type="search" /><ShortcutsPanel platform="darwin" /></>));
  host.querySelector("details")!.open = true;
  act(() => host.querySelector<HTMLButtonElement>(".shortcut-override-list button")!.click());
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePreferences.setState({ shortcutOverrides: previous });
  vi.unstubAllGlobals();
});

function press(target: Element, key: string, code: string, modifiers: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code, ...modifiers, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
}

it("설정 검색으로 초점을 옮기면 검색 입력과 단축키를 가로채지 않는다", () => {
  const search = host.querySelector("input")!;
  act(() => search.focus());
  expect(press(search, "a", "KeyA").defaultPrevented).toBe(false);
  expect(press(search, "y", "KeyY", { metaKey: true }).defaultPrevented).toBe(false);
  expect(usePreferences.getState().shortcutOverrides).toEqual({});
  expect(host.querySelector(".shortcut-capturing")).toBeNull();
});

it("기록 중 Tab으로 빠져나가고, 다시 변경을 선택한 뒤에만 새 조합을 저장한다", () => {
  expect(press(document.activeElement!, "Tab", "Tab").defaultPrevented).toBe(false);
  expect(host.querySelector(".shortcut-capturing")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".shortcut-override-list button")!.click());
  expect(press(document.activeElement!, "y", "KeyY", { metaKey: true }).defaultPrevented).toBe(true);
  expect(usePreferences.getState().shortcutOverrides[OVERRIDABLE_ACTIONS[0]]).toEqual({
    code: "KeyY", meta: true, ctrl: false, shift: false,
  });
});
