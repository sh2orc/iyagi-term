import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { sessionLastOutputAt } from "../terminal/activity";

/** 데몬 관찰과 이 창의 최신 화면 출력 중 먼저 도착한 신선도 신호를 사용한다. */
export function isAutomationDraftStale(
  sessionId: string,
  createdAtMs: number,
  target?: AutomationTargetState,
  hostId?: string | null,
): boolean {
  if (target?.draft_stale === true) return true;
  const outputAt = sessionLastOutputAt(sessionId, hostId);
  return outputAt !== null && outputAt > createdAtMs;
}
