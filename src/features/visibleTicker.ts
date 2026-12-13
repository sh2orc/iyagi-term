/** 같은 주기를 쓰는 표시를 한 타이머로 갱신한다. 숨은 창에서는 멈추고 복귀 시 즉시 맞춘다. */
export function createVisibleTicker(intervalMs: number) {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function notify() {
    for (const listener of listeners) listener();
  }

  function stop() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  function sync() {
    if (!listeners.size || (typeof document !== "undefined" && document.hidden)) stop();
    else if (timer === null) timer = setInterval(notify, intervalMs);
  }

  function onVisibilityChange() {
    sync();
    if (timer !== null) notify();
  }

  return (listener: () => void) => {
    // 같은 콜백을 여러 곳에서 구독해도 해제는 독립적이다.
    const subscription = () => listener();
    listeners.add(subscription);
    if (listeners.size === 1) {
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
      sync();
    }
    return () => {
      listeners.delete(subscription);
      if (listeners.size) return;
      stop();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  };
}
