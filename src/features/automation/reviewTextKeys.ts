import type { KeyboardEvent } from "react";

/** WebKit에서 한 줄짜리 검토 입력의 Home·End가 문서를 스크롤하지 않도록 한다. */
export function handleReviewTextKey(event: KeyboardEvent<HTMLTextAreaElement>): void {
  if ((event.key !== "Home" && event.key !== "End") || event.defaultPrevented || event.shiftKey || event.ctrlKey ||
      event.metaKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  const field = event.currentTarget;
  if (field.value.includes("\n")) return;
  event.preventDefault();
  const position = event.key === "Home" ? 0 : field.value.length;
  field.setSelectionRange(position, position);
  field.scrollTop = event.key === "Home" ? 0 : field.scrollHeight;
}
