import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { normalizeHostId } from "../bridge/hostKeys";
import type { PaneMeta } from "../../store/workbenchStore";
import { workloadHostId } from "../../store/workloadMemory";
import { isFinishedWorkload } from "../../store/workloadState";

/**
 * 이 작업이 그 대화를 붙들었는가 — 확정된 AI 터미널(`agent`)이거나, 데몬이 그 CLI를 확인하기 전이면 실행 명령의
 * 임시 식별(`launch_stamp`). 같은 대화를 또 띄우지 않는 데만 쓴다: AI 터미널인지는 `agent`만 본다.
 */
export function holdsConversation(workload: WorkloadSummary, agent: string, agentSessionId: string): boolean {
  const held = workload.agent ?? workload.launch_stamp;
  return held?.agent === agent && held.session_id === agentSessionId;
}

/**
 * 새로고침 전에 이 자리에서 보낸 "이어서 열기"를 복원이 알아본다. 실행 응답을 받기 전에 저장된 자리는 대화 기록만
 * 있고 세션이 없다 — 그 실행은 데몬에 남아 있다.
 * - 떴으면 데몬이 실행 인수에서 읽은 대화 ID가 찍혀 있다(확인 전에는 `launch_stamp`에): 그 세션을 돌려준다(복원이 이 자리에 붙인다).
 * - 아직 뜨는 중이면 어느 대화인지 알 수 없다: "starting" — 다시 띄우면 같은 대화가 둘이 되므로 버튼으로 남긴다.
 *   일반 셸과 재개는 대기열 없이 곧바로 뜨므로, 실행 전인 셸은 방금 보낸 실행뿐이다.
 * 다른 창이 이미 붙든 작업은 보지 않는다.
 */
export function resumeSentBeforeReload(
  pane: PaneMeta,
  state: { workloads: readonly WorkloadSummary[]; panes: Record<string, PaneMeta> },
): { sessionId: string; workloadId: string } | "starting" | null {
  const resume = pane.resume;
  if (pane.sessionId || pane.workloadId || !resume) return null;
  const host = normalizeHostId(pane.hostId);
  const claimed = new Set(Object.values(state.panes)
    .filter((other) => other.sessionId && normalizeHostId(other.hostId) === host).map((other) => other.sessionId));
  const unclaimed = state.workloads.filter((w) =>
    !isFinishedWorkload(w.state) && workloadHostId(w) === host && !(w.session_id && claimed.has(w.session_id)));
  const started = unclaimed.find((w) => w.session_id && holdsConversation(w, resume.agent, resume.agentSessionId));
  if (started) return { sessionId: started.session_id!, workloadId: started.workload_id };
  return unclaimed.some((w) => w.mode === "shell" && (w.state === "QUEUED" || w.state === "STARTING") && !(w.agent ?? w.launch_stamp)?.session_id)
    ? "starting" : null;
}
