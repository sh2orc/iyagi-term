import { useRef, type CompositionEvent, type KeyboardEvent } from "react";

// 일부 IME는 조합 중에도 isComposing과 키 코드 229를 모두 생략한다.
// 자식의 단축키 처리보다 먼저 걸러낸다 입력기의 기본 동작은 유지한다.
// 폼의 기본 제출은 필요한 화면에서만 막는다.
export function useCompositionKeys(preventFormSubmit = false) {
  return useCompositionGuard(preventFormSubmit).keys;
}

export function useCompositionGuard(preventFormSubmit = false) {
  const composing = useRef<EventTarget | null>(null);
  const clear = () => { composing.current = null; };
  const keys = {
    onCompositionStartCapture(event: CompositionEvent) { composing.current = event.target; },
    onCompositionEndCapture: clear,
    onBlurCapture: clear,
    onKeyDownCapture(event: KeyboardEvent) {
      if (composing.current !== event.target) return;
      if (event.key === "Escape" || event.key === "Enter" || event.key.startsWith("Arrow") ||
          event.key === "Home" || event.key === "End" || event.key === "PageUp" || event.key === "PageDown") {
        event.stopPropagation();
        if (preventFormSubmit && event.key === "Enter") event.preventDefault();
      }
    },
  };
  // 버튼이나 requestSubmit()으로 제출하면 키 이벤트를 거치지 않는다.
  const isComposingIn = (form: HTMLFormElement) =>
    composing.current instanceof Node && form.contains(composing.current);
  return { keys, isComposingIn };
}
