import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from "react";

/** 상태 갱신으로 조작 중인 요소가 사라졌을 때만 지정한 곳으로 초점을 옮긴다. */
export function useAutomationFocusRecovery(fallbackRef: RefObject<HTMLElement>) {
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || document.activeElement === previous) return;
    focused.current = null;
    if (!previous.isConnected && document.activeElement === document.body) {
      fallbackRef.current?.focus({ preventScroll: true });
    }
  });
  return {
    onFocusCapture(event: FocusEvent<HTMLElement>) { focused.current = event.target; },
    onBlurCapture(event: FocusEvent<HTMLElement>) { if (event.relatedTarget) focused.current = null; },
  };
}
