import { useRef, type CompositionEvent, type KeyboardEvent } from "react";

// 일부 IME는 조합 중에도 isComposing과 키 코드 229를 모두 생략한다.
// 자식의 단축키 처리보다 먼저 걸러내되 입력기의 기본 동작은 유지한다.
export function useCompositionKeys() {
  const composing = useRef<EventTarget | null>(null);
  const clear = () => { composing.current = null; };
  return {
    onCompositionStartCapture(event: CompositionEvent) { composing.current = event.target; },
    onCompositionEndCapture: clear,
    onBlurCapture: clear,
    onKeyDownCapture(event: KeyboardEvent) {
      if (composing.current !== event.target) return;
      if (event.key === "Escape" || event.key === "Enter" || event.key.startsWith("Arrow") ||
          event.key === "Home" || event.key === "End" || event.key === "PageUp" || event.key === "PageDown") {
        event.stopPropagation();
      }
    },
  };
}
