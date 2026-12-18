import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { SessionController } from "./sessionController";
import { AT_BOTTOM, NewOutputButton, nextNewOutputState } from "./NewOutputButton";
import { DEFAULT_TAB_SWIPE, tabSwipeStep } from "./tabSwipe";
import { attachTabSwipe } from "./tabSwipeDom";

describe("nextNewOutputState", () => {
  it("올라가 있는 동안 쓰인 출력만 새 출력이고, 맨 아래로 오면 지운다 — 바뀌지 않으면 같은 객체", () => {
    expect(nextNewOutputState(AT_BOTTOM, false, true)).toBe(AT_BOTTOM);
    const away = nextNewOutputState(AT_BOTTOM, true, false);
    expect(away).toEqual({ away: true, fresh: false });
    expect(nextNewOutputState(away, true, false)).toBe(away);
    const fresh = nextNewOutputState(away, true, true);
    expect(fresh).toEqual({ away: true, fresh: true });
    // 더 굴려 올라가도(쓰기 없음) 알림은 남는다.
    expect(nextNewOutputState(fresh, true, false)).toBe(fresh);
    expect(nextNewOutputState(fresh, false, false)).toEqual(AT_BOTTOM);
  });
});

describe("NewOutputButton", () => {
  type Listener = () => void;
  let host: HTMLDivElement;
  let root: Root;
  let scroll: Listener[];
  let write: Listener[];
  let active: { type: string; viewportY: number; baseY: number };
  let element: HTMLDivElement;
  let wheels: number;
  let controller: { registry: { get: ReturnType<typeof vi.fn> } };
  const scrollToBottom = vi.fn(() => {
    active.viewportY = active.baseY;
    for (const listener of scroll) listener();
  });
  const fire = (listeners: Listener[]) => act(() => { for (const listener of Array.from(listeners)) listener(); });
  const subscribe = (list: Listener[]) => (listener: Listener) => {
    list.push(listener);
    return { dispose: () => list.splice(list.indexOf(listener), 1) };
  };
  const button = () => host.querySelector<HTMLButtonElement>("button.new-output-below");

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    scroll = [];
    write = [];
    wheels = 0;
    active = { type: "normal", viewportY: 100, baseY: 100 };
    element = document.createElement("div");
    element.innerHTML = '<div class="xterm-screen"></div><textarea></textarea>';
    element.querySelector(".xterm-screen")!.addEventListener("wheel", () => { wheels += 1; });
    document.body.appendChild(element);
    const terminal = { buffer: { active }, onScroll: subscribe(scroll), onWriteParsed: subscribe(write), scrollToBottom, element };
    controller = { registry: { get: vi.fn((viewId: string) => (viewId === "v1" ? { terminal } : undefined)) } };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(
      <ControllerContext.Provider value={controller as unknown as SessionController}>
        <NewOutputButton viewId="v1" />
      </ControllerContext.Provider>,
    ));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    element.remove();
    scrollToBottom.mockClear();
    vi.unstubAllGlobals();
  });

  it("맨 아래의 출력과 출력 없는 스크롤에는 없고, 올라가 있는 동안 출력이 오면 뜬다", () => {
    fire(write);
    expect(button()).toBeNull();
    active.viewportY = 60;
    fire(scroll);
    expect(button()).toBeNull();
    active.baseY = 101;
    fire(write);
    expect(button()?.textContent).toBe(t("terminal.newOutputBelow"));
    // 손으로 맨 아래까지 돌아오면 사라진다.
    active.viewportY = active.baseY;
    fire(scroll);
    expect(button()).toBeNull();
  });

  it.each([true, false])("스크롤로 새 출력 버튼이 사라질 때 버튼에 있던 초점만 터미널로 돌린다 (버튼 초점=%s)", focused => {
    active.viewportY = 10;
    fire(write);
    const other = document.body.appendChild(document.createElement("input"));
    try {
      (focused ? button()! : other).focus();
      active.viewportY = active.baseY;
      fire(scroll);
      expect(button()).toBeNull();
      expect(document.activeElement).toBe(focused ? element.querySelector("textarea") : other);
      expect(scrollToBottom).not.toHaveBeenCalled();
    } finally {
      other.remove();
    }
  });

  it("새 출력이 오면 상시 live region으로 알리고 맨 아래로 돌아오면 지운다", () => {
    const live = host.querySelector<HTMLElement>('[role="status"]')!;
    expect(live).not.toBeNull();
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toBe("");

    active.viewportY = 10;
    fire(write);
    expect(live.textContent).toBe(t("terminal.newOutputBelow"));
    active.viewportY = active.baseY;
    fire(scroll);
    expect(live.textContent).toBe("");
  });

  it("누르면 맨 아래로 가고 키보드를 터미널에 돌려주며, 그 위에서 굴린 휠은 터미널로 간다", () => {
    active.viewportY = 10;
    fire(write);
    act(() => { button()!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 })); });
    expect(wheels).toBe(1);
    act(() => button()!.click());
    expect(scrollToBottom).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(element.querySelector("textarea"));
    expect(button()).toBeNull();
  });

  it("새 출력 버튼에서 터미널로 전달한 휠 이동량은 탭 전환에 한 번만 반영한다", () => {
    active.viewportY = 10;
    fire(write);
    const cycle = vi.fn(() => true);
    const detach = attachTabSwipe(document.body, { prefs: () => DEFAULT_TAB_SWIPE, cycle });
    const wheel = (deltaX: number) => {
      button()!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX }));
    };
    try {
      wheel(3);
      expect(wheels).toBe(1);
      wheel(tabSwipeStep(DEFAULT_TAB_SWIPE.sensitivity) - 4);
      expect(cycle).not.toHaveBeenCalled();
      wheel(1);
      expect(cycle).toHaveBeenCalledTimes(1);
      expect(cycle).toHaveBeenCalledWith("next");
    } finally {
      detach();
    }
  });

  it("전체 화면 앱의 대체 버퍼에서는 뜨지 않고, 내리면 구독을 푼다", () => {
    active.type = "alternate";
    active.viewportY = 0;
    fire(write);
    expect(button()).toBeNull();
    act(() => root.unmount());
    expect(scroll).toHaveLength(0);
    expect(write).toHaveLength(0);
    root = createRoot(host);
  });

  it("두 패널의 스크롤 위치와 새 출력 알림·하단 이동이 서로 영향을 주지 않는다", () => {
    const nextActive = { type: "normal", viewportY: 100, baseY: 100 };
    const nextScroll: Listener[] = [];
    const nextWrite: Listener[] = [];
    const nextBottom = vi.fn(() => {
      nextActive.viewportY = nextActive.baseY;
      for (const listener of nextScroll) listener();
    });
    const nextTerminal = {
      buffer: { active: nextActive }, onScroll: subscribe(nextScroll), onWriteParsed: subscribe(nextWrite), scrollToBottom: nextBottom,
    };
    const first = controller.registry.get("v1");
    controller.registry.get.mockImplementation((viewId: string) =>
      viewId === "v2" ? { terminal: nextTerminal } : viewId === "v1" ? first : undefined);
    act(() => root.render(
      <ControllerContext.Provider value={controller as unknown as SessionController}>
        <><NewOutputButton viewId="v1" /><NewOutputButton viewId="v2" /></>
      </ControllerContext.Provider>,
    ));
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button.new-output-below")];
    active.viewportY = 10;
    fire(scroll);
    nextActive.viewportY = 20;
    fire(nextScroll);
    fire(write);
    fire(nextWrite);
    expect(buttons()).toHaveLength(2);

    active.viewportY = active.baseY;
    fire(scroll);
    expect(buttons()).toHaveLength(1);
    expect(nextActive.viewportY).toBe(20);
    act(() => buttons()[0].click());
    expect(nextBottom).toHaveBeenCalledTimes(1);
    expect(scrollToBottom).not.toHaveBeenCalled();
    expect(buttons()).toHaveLength(0);
  });

  it("터미널을 바꾸면 이전 터미널의 새 출력 표시가 남지 않고 새 터미널의 출력을 따른다", () => {
    active.viewportY = 10;
    fire(write);
    expect(button()).not.toBeNull();

    const nextScroll: Listener[] = [];
    const nextWrite: Listener[] = [];
    const nextActive = { type: "normal", viewportY: 100, baseY: 100 };
    const nextTerminal = {
      buffer: { active: nextActive }, onScroll: subscribe(nextScroll), onWriteParsed: subscribe(nextWrite), scrollToBottom,
    };
    controller.registry.get.mockImplementation((viewId: string) => viewId === "v2" ? { terminal: nextTerminal } : undefined);
    act(() => root.render(
      <ControllerContext.Provider value={controller as unknown as SessionController}>
        <NewOutputButton viewId="v2" />
      </ControllerContext.Provider>,
    ));
    expect(button()).toBeNull();
    expect(scroll).toHaveLength(0);
    expect(write).toHaveLength(0);

    nextActive.viewportY = 10;
    fire(nextWrite);
    expect(button()).not.toBeNull();
  });
});
