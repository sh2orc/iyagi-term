/**
 * 상단 바 토글(happy-dom): 마우스로 눌러도 초점을 가져가지 않는다 — 초점이 단추에 남으면
 * 터미널이 키를 받지 못한다(pane 배지·벨과 같은 규칙). 누르는 동작과 키보드 경로는 그대로다.
 * 브라우저의 "누르면 초점을 가져간다"는 happy-dom이 재현하지 못하니, 실제로 초점이
 * 터미널에 머무는지는 tests/terminal-ui/focus.spec.ts가 실제 엔진에서 지킨다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { BroadcastToggle, LanguageToggle } from "./Workbench";

let container: HTMLElement | null = null;
let root: Root | null = null;
const initialBroadcast = useWorkbenchStore.getState().broadcastInput;
const initialLanguage = useI18nStore.getState().language;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  useWorkbenchStore.setState({ broadcastInput: false });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ broadcastInput: initialBroadcast });
  useI18nStore.setState({ language: initialLanguage });
  vi.unstubAllGlobals();
});

function render(element: JSX.Element): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

/**
 * 마우스로 누르기: 브라우저는 이 단계에서 초점을 단추로 옮긴다. 돌려주는 값은 단추가 그
 * 기본 동작을 막았는가이다.
 */
function press(element: HTMLElement): boolean {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { element.dispatchEvent(event); });
  return event.defaultPrevented;
}

it("동시 입력 토글: 마우스로 눌러도 초점을 가져가지 않고, 누르면 켠다·끈다", () => {
  const toggleBroadcast = vi.fn();
  const el = render(
    <ControllerContext.Provider value={{ toggleBroadcast } as unknown as SessionController}>
      <BroadcastToggle />
    </ControllerContext.Provider>,
  );
  const button = el.querySelector<HTMLButtonElement>("button.broadcast-toggle")!;
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(press(button)).toBe(true);
  act(() => button.click());
  expect(toggleBroadcast).toHaveBeenCalledTimes(1);
  // 컨트롤러가 스토어를 켜면 단추가 그것을 따른다.
  act(() => useWorkbenchStore.setState({ broadcastInput: true }));
  expect(button.getAttribute("aria-pressed")).toBe("true");
  act(() => button.click());
  expect(toggleBroadcast).toHaveBeenCalledTimes(2);
});

it("언어 전환: 마우스로 눌러도 초점을 가져가지 않고, 누르면 언어를 바꾼다", () => {
  const el = render(<LanguageToggle />);
  const button = el.querySelector<HTMLButtonElement>("button.lang-toggle")!;
  expect(button.title).toContain("KO → EN");
  expect(press(button)).toBe(true);
  act(() => button.click());
  expect(useI18nStore.getState().language).toBe("en");
  expect(button.title).toContain("EN → KO");
  act(() => button.click());
  expect(useI18nStore.getState().language).toBe("ko");
});

it.each([
  ["동시 입력", BroadcastToggle],
  ["언어 전환", LanguageToggle],
] as const)("%s: 키보드 경로는 그대로다 — Tab으로 초점을 받고 Enter로 누른다", (_name, Toggle) => {
  const el = render(
    <ControllerContext.Provider value={{ toggleBroadcast: vi.fn() } as unknown as SessionController}>
      <Toggle />
    </ControllerContext.Provider>,
  );
  const button = el.querySelector<HTMLButtonElement>("button")!;
  act(() => button.focus());
  expect(document.activeElement).toBe(button);
  for (const key of ["Enter", " ", "Tab"]) {
    const keydown = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    act(() => { button.dispatchEvent(keydown); });
    expect(keydown.defaultPrevented, key).toBe(false);
  }
});
