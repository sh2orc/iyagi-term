import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flashToast, setToastPaused, useWorkbenchStore } from "./workbenchStore";

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  setHidden(false);
});

afterEach(() => {
  useWorkbenchStore.getState().setToast(null);
  Reflect.deleteProperty(document, "hidden");
  vi.useRealTimers();
});

it("창이 숨겨진 시간은 토스트 표시 시간에서 빼고 돌아오면 남은 시간만 보여 준다", () => {
  flashToast("저장 실패", 4000);
  vi.advanceTimersByTime(1500);
  setHidden(true);
  vi.advanceTimersByTime(10000);
  setHidden(false);
  vi.advanceTimersByTime(2499);
  expect(useWorkbenchStore.getState().toast).toBe("저장 실패");
  vi.advanceTimersByTime(1);
  expect(useWorkbenchStore.getState().toast).toBeNull();
});

it("창이 보이더라도 다른 앱을 사용하는 동안에는 토스트의 남은 시간이 줄지 않는다", () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    flashToast("저장 실패", 4000);
    vi.advanceTimersByTime(1500);
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(10000);
    expect(useWorkbenchStore.getState().toast).toBe("저장 실패");
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(2499);
    expect(useWorkbenchStore.getState().toast).toBe("저장 실패");
    vi.advanceTimersByTime(1);
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally {
    focus.mockRestore();
  }
});

it("숨겨진 창에서 새로 뜬 안내는 창이 보이고 읽기 일시정지도 풀려야 시간이 흐른다", () => {
  setHidden(true);
  flashToast("완료", 4000);
  vi.advanceTimersByTime(5000);
  setToastPaused(true);
  setHidden(false);
  vi.advanceTimersByTime(5000);
  expect(useWorkbenchStore.getState().toast).toBe("완료");
  setToastPaused(false);
  vi.advanceTimersByTime(4000);
  expect(useWorkbenchStore.getState().toast).toBeNull();
});
