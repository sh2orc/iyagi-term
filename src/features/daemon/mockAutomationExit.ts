/**
 * 끝난 터미널의 자동 입력 대상을 실제 데몬처럼 닫는다(`automation/mod.rs`의 `cancel_session`·`sync_targets`).
 *
 * 목업은 고른 터미널 규칙의 대상을 터미널이 끝난 뒤에도 '감시 중'으로 남겼다 — 그래서 미리보기와 브라우저
 * 시험에서는 '지금 보내기'가 끝난 터미널에도 보낸 것으로 세었고, AI가 작성 중이던 입력은 중단도 알림도 없이
 * '작성 중'으로 남았다. 데몬은 끝난 터미널에 보내지 않는다: 대상을 `session-exited`로 닫고, 작성 중이던 AI 입력은
 * 보내지 않은 채 `ai-session-ended`로 닫는다.
 *
 * 모든 터미널 규칙은 다루지 않는다 — 목록을 만들 때 살아 있는 터미널만 남는다(데몬도 조용히 뺀다).
 * 검토 대기 중인 초안은 부른 쪽(`invalidateSessionReviews`)이 이미 닫는다.
 *
 * shortcut: 대상이 모두 끝나도 규칙은 '실행 중'으로 남는다(데몬은 `maybe_end`에서 `sessions-exited`로 끝낸다),
 * 끝난 규칙 화면을 목업으로 시험하게 되면 그 전이를 옮긴다.
 */
import type { AutomationRule } from "../../generated/AutomationRule";

type Target = AutomationRule["targets"][number];

/** 터미널이 끝났을 때 이 대상이 바뀔 모습. 그대로 둘 대상이면 null이다. */
export function endedTarget(rule: AutomationRule, target: Target): Target | null {
  if (rule.status === "ended" || rule.spec.target.kind !== "sessions" || target.phase === "done" ||
      target.review_status === "pending") return null;
  const writing = target.reason_code === "ai-writing";
  // 보낸 횟수와 수동 실행 영수증은 데몬처럼 남긴다 — 이미 보낸 입력의 기록이다.
  const { session_id, fires, last_fired_at_ms, manual_fire } = target;
  return {
    session_id, phase: "done", fires, reason_code: writing ? "ai-session-ended" : "session-exited",
    ...(last_fired_at_ms != null ? { last_fired_at_ms } : {}), ...(manual_fire ? { manual_fire } : {}),
  };
}
