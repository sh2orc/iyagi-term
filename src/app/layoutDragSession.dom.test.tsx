import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../store/workbenchStore";
import { startLayoutDrag, useLayoutDragStore, type LayoutDragController } from "./layoutDragSession";

let frames: FrameRequestCallback[] = [];
const flushFrame = () => {
  const due = frames;
  frames = [];
  for (const callback of due) callback(0);
};

/** 탭 바 x 100–500(오른쪽 끝 32px은 sticky +), 내용 1000px 중 400px이 보인다. */
function mountTabBar() {
  const rect = (left: number, width: number, top = 0, height = 40) =>
    () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  const header = document.body.appendChild(document.createElement("header"));
  header.className = "top-bar";
  header.getBoundingClientRect = rect(0, 800);
  const bar = header.appendChild(document.createElement("nav"));
  bar.className = "tab-bar";
  bar.getBoundingClientRect = rect(100, 400);
  const tab = bar.appendChild(document.createElement("div"));
  tab.dataset.tabId = "t1";
  tab.getBoundingClientRect = rect(100, 120, 6, 28);
  const add = bar.appendChild(document.createElement("button"));
  add.className = "tab-add";
  add.getBoundingClientRect = rect(468, 32, 6, 28);
  let scrollLeft = 0;
  Object.defineProperties(bar, {
    scrollWidth: { configurable: true, get: () => 1000 },
    clientWidth: { configurable: true, get: () => 400 },
    scrollLeft: { configurable: true, get: () => scrollLeft, set: (value: number) => { scrollLeft = Math.max(0, Math.min(600, value)); } },
  });
  return { header, bar, tab };
}

function pointer(type: string, clientX: number, clientY: number): Event {
  const event = new Event(type);
  Object.defineProperties(event, {
    pointerId: { value: 1 }, clientX: { value: clientX }, clientY: { value: clientY }, buttons: { value: 1 },
  });
  return event;
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  // 탭 바 밖(오른쪽 도구 단추 위)에서는 pane을 찾는다 — 놓을 pane은 없다.
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
  useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "t1", title: "A", root: null }], activeTabId: "t1", modal: null });
});

afterEach(() => {
  window.dispatchEvent(new Event("blur"));
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.unstubAllGlobals();
});

it.each(["blur", "visibilitychange"])("창을 벗어나 취소된 끌기는 돌아와서 놓아도 탭 클릭으로 처리하지 않는다 (%s)", async event => {
  const { tab } = mountTabBar();
  const applyLayoutDrop = vi.fn(() => true);
  const focusPaneTerminal = vi.fn();
  const controller = { applyLayoutDrop, toast: vi.fn(), focusPaneTerminal } satisfies LayoutDragController;
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    startLayoutDrag({
      button: 0, isPrimary: true, target: tab, currentTarget: tab, nativeEvent: pointer("pointerdown", 150, 20),
    } as unknown as ReactPointerEvent<HTMLElement>, { kind: "tab", tabId: "t1" }, controller);
    window.dispatchEvent(pointer("pointermove", 300, 20));
    flushFrame();
    expect(document.body.classList.contains("layout-dragging")).toBe(true);
    expect(useLayoutDragStore.getState().view).not.toBeNull();

    if (event === "blur") {
      window.dispatchEvent(new Event("blur"));
    } else {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    expect(useLayoutDragStore.getState().view).toBeNull();
    if (event === "blur") {
      window.dispatchEvent(new Event("focus"));
    } else {
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    window.dispatchEvent(pointer("pointerup", 455, 20));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    tab.dispatchEvent(click);
    flushFrame();
    expect(applyLayoutDrop).not.toHaveBeenCalled();
    expect(click.defaultPrevented).toBe(true);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 0));
    const nextClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    tab.dispatchEvent(nextClick);
    expect(nextClick.defaultPrevented).toBe(false);
  } finally {
    hidden.mockRestore();
  }
});

it("넘친 탭 바를 오른쪽으로 끌면 + 단추에 가린 끝 근처와 그 너머에서도 저절로 스크롤한다", () => {
  const { bar, tab } = mountTabBar();
  const controller = { applyLayoutDrop: () => false, toast: () => undefined, focusPaneTerminal: () => undefined } as LayoutDragController;
  startLayoutDrag({
    button: 0, isPrimary: true, target: tab, currentTarget: tab, nativeEvent: pointer("pointerdown", 150, 20),
  } as unknown as ReactPointerEvent<HTMLElement>, { kind: "tab", tabId: "t1" }, controller);

  window.dispatchEvent(pointer("pointermove", 300, 20));
  flushFrame();
  expect(bar.scrollLeft).toBe(0);

  // 보이는 마지막 탭의 오른쪽 끝(+ 바로 왼쪽) — 예전에는 + 위 몇 px에서만 스크롤했다.
  window.dispatchEvent(pointer("pointermove", 455, 20));
  flushFrame();
  expect(bar.scrollLeft).toBe(12);

  // 탭 바를 지나쳐 도구 단추 위로 가도 계속 민다(왼쪽 끝과 같다).
  window.dispatchEvent(pointer("pointermove", 560, 20));
  flushFrame();
  expect(bar.scrollLeft).toBe(24);

  window.dispatchEvent(pointer("pointermove", 105, 20));
  flushFrame();
  expect(bar.scrollLeft).toBe(12);
});
