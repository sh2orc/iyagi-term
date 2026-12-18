import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_RECOVERY_MS, WAKE_GAP_MS, watchRendererRecovery } from "./rendererRecovery";

function fakeDocument(state: "visible" | "hidden" = "visible") {
  const listeners = new Set<() => void>();
  return {
    visibilityState: state as string,
    addEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.delete(listener),
    set(next: "visible" | "hidden") {
      this.visibilityState = next;
      for (const listener of Array.from(listeners)) listener();
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

describe("watchRendererRecovery", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("오래 숨었다 돌아온 창만 다시 올린다", () => {
    const doc = fakeDocument();
    const recover = vi.fn();
    const stop = watchRendererRecovery(recover, doc);

    doc.set("hidden");
    vi.advanceTimersByTime(HIDDEN_RECOVERY_MS - 1000);
    doc.set("visible");
    expect(recover).not.toHaveBeenCalled();

    doc.set("hidden");
    vi.advanceTimersByTime(HIDDEN_RECOVERY_MS);
    expect(recover).not.toHaveBeenCalled(); // 숨어 있는 동안에는 하지 않는다
    doc.set("visible");
    expect(recover).toHaveBeenCalledTimes(1);
    stop();
  });

  it("타이머가 멈췄다 이어지면(잠자기) 한 번 다시 올리고, 평소에는 하지 않는다", () => {
    const doc = fakeDocument();
    const recover = vi.fn();
    const stop = watchRendererRecovery(recover, doc);
    vi.advanceTimersByTime(10 * 60_000);
    expect(recover).not.toHaveBeenCalled();

    // 잠자는 동안에는 타이머가 돌지 않고 시계만 간다.
    vi.setSystemTime(Date.now() + WAKE_GAP_MS);
    vi.advanceTimersByTime(5000);
    expect(recover).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(recover).toHaveBeenCalledTimes(1);
    stop();
  });

  it("잠자기 후 첫 타이머가 돌기 전에 잠깐 숨긴 창도 다시 보일 때 한 번 복구한다", () => {
    const doc = fakeDocument();
    const recover = vi.fn();
    const stop = watchRendererRecovery(recover, doc);
    vi.setSystemTime(Date.now() + WAKE_GAP_MS);
    doc.set("hidden");
    vi.advanceTimersByTime(1000);
    expect(recover).not.toHaveBeenCalled();
    doc.set("visible");
    expect(recover).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(WAKE_GAP_MS);
    expect(recover).toHaveBeenCalledTimes(1);
    stop();
  });

  it("숨은 채 잠들었다 돌아와도 한 번만 다시 올린다", () => {
    const doc = fakeDocument();
    const recover = vi.fn();
    const stop = watchRendererRecovery(recover, doc);
    doc.set("hidden");
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    vi.advanceTimersByTime(5000);
    expect(recover).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    doc.set("visible");
    vi.advanceTimersByTime(30_000);
    expect(recover).toHaveBeenCalledTimes(1);
    stop();
  });

  it("해제하면 타이머와 리스너를 남기지 않는다", () => {
    const doc = fakeDocument();
    const recover = vi.fn();
    watchRendererRecovery(recover, doc)();
    expect(doc.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("숨은 창은 타이머를 사용하지 않고 다시 보이면 하나만 재개한다", () => {
    const doc = fakeDocument("hidden");
    const recover = vi.fn();
    const stop = watchRendererRecovery(recover, doc);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HIDDEN_RECOVERY_MS);
    doc.set("visible");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    doc.set("visible");
    expect(vi.getTimerCount()).toBe(1);
    doc.set("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HIDDEN_RECOVERY_MS - 1);
    doc.set("visible");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("복구 도중 감시를 해제해도 타이머를 다시 시작하지 않는다", () => {
    const doc = fakeDocument("hidden");
    let stop = () => {};
    const recover = vi.fn(() => stop());
    stop = watchRendererRecovery(recover, doc);
    vi.advanceTimersByTime(HIDDEN_RECOVERY_MS);
    doc.set("visible");
    expect(recover).toHaveBeenCalledTimes(1);
    expect(doc.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
