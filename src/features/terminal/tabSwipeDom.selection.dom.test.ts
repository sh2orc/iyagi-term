// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { DEFAULT_TAB_SWIPE } from "./tabSwipe";
import { attachTabSwipe } from "./tabSwipeDom";

it("스크롤백 선택 중에는 휠을 터미널에 전달하고 버튼을 놓으면 새 스와이프부터 센다", () => {
  const root = document.createElement("div");
  root.innerHTML = '<div class="xterm"><div class="xterm-screen"></div></div>';
  const screen = root.querySelector(".xterm-screen")!;
  const cycle = vi.fn(() => true);
  const stop = attachTabSwipe(root, { prefs: () => DEFAULT_TAB_SWIPE, cycle });
  const received = vi.fn();
  screen.addEventListener("wheel", received);
  const wheel = (deltaX: number, buttons: number, timeStamp: number) => {
    const event = new WheelEvent("wheel", { deltaX, deltaY: 10, bubbles: true, cancelable: true });
    Object.defineProperties(event, { buttons: { value: buttons }, timeStamp: { value: timeStamp } });
    screen.dispatchEvent(event);
    return event;
  };
  try {
    wheel(50, 0, 0);
    const drag = wheel(90, 1, 16);
    expect(cycle).not.toHaveBeenCalled();
    expect(drag.defaultPrevented).toBe(false);
    expect(received).toHaveBeenCalledWith(drag);
    wheel(50, 0, 32);
    expect(cycle).not.toHaveBeenCalled();
    wheel(50, 0, 48);
    expect(cycle.mock.calls).toEqual([["next"]]);
  } finally {
    stop();
  }
});
