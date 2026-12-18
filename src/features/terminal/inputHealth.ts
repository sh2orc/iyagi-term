import { create } from "zustand";
import { workloadHostId } from "../../store/workloadMemory";
import { useWorkbenchStore } from "../../store/workbenchStore";

/**
 * pane 입력이 데몬에서 거절된 원인(좀비 pane 진단).
 *
 * - `stalled`: 터미널 안 프로그램이 입력을 읽지 않는다(tty 입력 큐가 가득 참 —
 *   멈추거나 바쁜 TUI). 데몬이 `BUSY` + `reason_code: INPUT_STALLED`로 거절한다.
 * - `suspended`: 자원 가드가 일시정지했다(SIGSTOP). `INVALID_STATE` +
 *   `reason_code: GUARD_SUSPENDED`. 포커스가 오면 데몬이 자동 정지를 푼다.
 * - `unknown`: PTY가 일부만 받았을 수 있다. 재입력 전에 화면을 확인하도록 알린다.
 */
export type InputIssue = "stalled" | "suspended" | "unknown";

/** 입력 거절의 분류: 다시 붙어야 하는 경우(detached)와 pane에 알릴 원인. */
export type InputRejection = "detached" | InputIssue | "other";

/**
 * 데몬이 `session.input` 거절에 싣는 `details.reason_code` 목록(dispatch.rs의
 * `REASON_*` 상수와 한 쌍). Rust 쪽 이름이 바뀌면 이 표가 컴파일 타임에 잡지
 * 못하므로 — 양쪽을 함께 고친다(01-contracts 오류 표가 계약의 정본이다).
 */
export const INPUT_REJECTION_REASONS = {
  /** 프로그램이 tty 입력을 읽지 않는다(막힘 — 배지). */
  stalled: "INPUT_STALLED",
  /** 자원 가드가 일시정지했다(배지 + 재개 버튼). */
  guardSuspended: "GUARD_SUSPENDED",
  /** 연결 단위 완료 예산 초과(dispatch 전 거절 — 클라이언트 재시도). */
  pendingBudget: "PENDING_BUDGET",
  /** 액터 큐 포화(프로그램은 건강 — 배지 없음, 경고만). */
  queueFull: "INPUT_QUEUE_FULL",
} as const;

const DETACHED_CODES = new Set(["STALE_EPOCH", "NOT_INPUT_OWNER", "DAEMON_UNAVAILABLE"]);

export function classifyInputRejection(error: Error): InputRejection {
  const { code, details } = error as Error & { code?: unknown; details?: { reason_code?: unknown } };
  if (typeof code === "string" && DETACHED_CODES.has(code)) {
    return "detached";
  }
  if (code === "INPUT_OUTCOME_UNKNOWN") return "unknown";
  const reason = details?.reason_code;
  // 브리지 응답 기한이 지나도 데몬은 이미 입력을 기록했을 수 있다.
  if (code === "BUSY" && (reason === "rpc_deadline" || (!reason && error.message === "rpc timed out"))) return "unknown";
  if (reason === INPUT_REJECTION_REASONS.stalled) return "stalled";
  if (reason === INPUT_REJECTION_REASONS.guardSuspended) return "suspended";
  // 명시된 다른 원인은 메시지만 보고 막힘·일시정지로 추측하지 않는다.
  if (typeof reason === "string" && reason.length > 0) return "other";
  // reason_code를 싣지 않는 구 데몬: 메시지로 같은 두 경우를 알아본다.
  if (error.message === "not attached") return "detached";
  if (code === "BUSY" && error.message === "input queue is full") return "stalled";
  if (code === "INVALID_STATE" && error.message.includes("suspended by the resource guard")) return "suspended";
  return "other";
}

export const useInputHealth = create<{ issues: ReadonlyMap<string, InputIssue> }>(() => ({ issues: new Map() }));

/**
 * `stalled` 표시는 더 이상 거절이 오지 않으면 이만큼 뒤 스스로 걷힌다 — 사용자가
 * 타이핑을 멈추면 회복을 알릴 성공 응답도 오지 않으므로.
 */
export const INPUT_STALL_BADGE_MS = 15_000;
const stallTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** 세션의 입력 문제를 기록하거나(issue) 걷는다(null). 바뀔 때만 상태를 갈아 끼운다. */
export function setInputIssue(sessionId: string, issue: InputIssue | null): void {
  // 정상 입력이 전달될 때마다 호출된다. 지울 배지가 없으면 타이머도 건드리지 않는다.
  const current = useInputHealth.getState().issues;
  if (issue === null && !current.has(sessionId)) return;
  const timer = stallTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    stallTimers.delete(sessionId);
  }
  if (issue === "stalled") {
    stallTimers.set(
      sessionId,
      setTimeout(() => {
        stallTimers.delete(sessionId);
        if (inputIssueOf(sessionId) === "stalled") setInputIssue(sessionId, null);
      }, INPUT_STALL_BADGE_MS),
    );
  }
  if ((current.get(sessionId) ?? null) === issue) return;
  const next = new Map(current);
  if (issue === null) next.delete(sessionId);
  else next.set(sessionId, issue);
  useInputHealth.setState({ issues: next });
}

export function inputIssueOf(sessionId: string | null | undefined): InputIssue | null {
  if (typeof sessionId !== "string") return null;
  return useInputHealth.getState().issues.get(sessionId) ?? null;
}

/**
 * 가드가 포커스로 자동 재개하면 'suspended' 입력 문제를 걷는다 — 미러
 * (workbenchStore.workloads)가 일시정지→실행 **전이**를 확인하는 순간.
 * 스토어 구독으로 처리하는 이유: pane 컴포넌트의 생애와 무관해야 탭 전환
 * (unmount/remount) 사이에 벌어진 재개의 전이를 놓치지 않는다. 스냅샷 지연
 * (≈1 s) 동안의 잘못된 걷기를 막으려 전이로만 판정한다 — 거절 직후의 오래된
 * Running 스냅샷이 방금 설정된 표시를 지우지 않는다. 미러에서 사라진 세션
 * (종료·회수)은 전이가 아니므로 건드리지 않는다(세션 종료 경로가 정리한다).
 */
function attachGuardMirrorWatch(): void {
  useWorkbenchStore.subscribe((state, prev) => {
    if (state.workloads === prev.workloads || !useInputHealth.getState().issues.size) return;
    // 같은 ID를 쓰는 다른 호스트의 실행 상태는 재개 근거가 아니다.
    const suspended = new Map<string, Set<string>>();
    for (const workload of prev.workloads) {
      const id = workload.session_id;
      if (id == null || workload.guard?.kind !== "SUSPENDED" || inputIssueOf(id) !== "suspended") continue;
      const hosts = suspended.get(id) ?? new Set<string>();
      hosts.add(workloadHostId(workload));
      suspended.set(id, hosts);
    }
    if (!suspended.size) return;
    for (const workload of state.workloads) {
      const id = workload.session_id;
      if (id == null || workload.guard?.kind === "SUSPENDED") continue;
      const hosts = suspended.get(id);
      if (hosts?.delete(workloadHostId(workload)) && !hosts.size) setInputIssue(id, null);
    }
  });
}
attachGuardMirrorWatch();
