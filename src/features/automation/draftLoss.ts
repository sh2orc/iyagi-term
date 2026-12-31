import { formHasDraft } from "./automationForm";
import { useAutomationStore } from "./automationStore";

/**
 * 앱을 끝내면 사라지는 자동 입력 초안이 있는가 — 쓰다 만 새 규칙이나 고치던 규칙(formHasDraft).
 * 초안은 이 문서의 메모리에만 있고, 새로고침용 임시 저장(reviewReload)은 앱을 다시 열면 남지 않는다.
 * 있다는 사실만 돌려준다: 내용은 내보내지 않고, 여기서 새로 저장하지도 않는다.
 */
export function unsavedAutomationDraft(): boolean {
  const { draft } = useAutomationStore.getState();
  return draft !== null && formHasDraft(draft);
}
