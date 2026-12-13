import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from "react";

/** 상태 갱신으로 조작 중인 요소가 사라졌을 때만 제목에서 다시 시작한다. */
export function useAutomationFocusRecovery(headingRef: RefObject<HTMLHeadingElement>) {
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || document.activeElement === previous) return;
    focused.current = null;
    if (!previous.isConnected && document.activeElement === document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
  });
  return {
    onFocusCapture(event: FocusEvent<HTMLElement>) { focused.current = event.target; },
    onBlurCapture(event: FocusEvent<HTMLElement>) { if (event.relatedTarget) focused.current = null; },
  };
}
