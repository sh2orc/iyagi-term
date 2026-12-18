import { create } from "zustand";
import { normalizeHostId } from "../bridge/hostKeys";
// shortcut: 머리글의 로컬 호스트 칩 규칙(paneHostBadge.css)을 TerminalPane.tsx의 hosts.css 옆이 아니라 여기서 읽는다 —
// 그 파일의 변경이 여러 작업에 섞여 있는 동안은 건드리지 않기로 했다. 정리되면 옮긴다. 이 모듈은 TerminalPane·
// SplitContainer이 함께 읽어 칩이 그려지는 곳마다 따라온다.
import "./paneHostBadge.css";

/** Preserve ordinary local keys; escape reserved local prefixes and encode remote tuples. */
export function activitySessionKey(hostId: string | null | undefined, sessionId: string): string {
  const host = normalizeHostId(hostId);
  if (host === "local") return sessionId.startsWith("\u0000") ? `\u0000l${sessionId}` : sessionId;
  return `\u0000r${JSON.stringify([host, sessionId])}`;
}

export const ACTIVITY_IDLE_MS = 3000;
export const useTerminalActivity = create<{ sessions: ReadonlySet<string>; unread: ReadonlySet<string> }>(() => ({
  sessions: new Set(),
  unread: new Set(),
}));
let visibleOutputSessions: ReadonlySet<string> = new Set();
const latest = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * 세션별 마지막 출력 시각(에이전트 응답 경과 배지용). 화면 글자를 바꾼 live
 * 출력만 기록된다(pipeline `onScreenOutput`, screenOutput.ts) — 이벤트성 제어
 * 바이트로 늘 0초가 되지 않게. 3초 idle 전환으로 지우지 않는다 — "얼마나 오래
 * 조용한가"가 정보이므로 세션이 끝날 때까지 남긴다(clearTerminalActivity에서 정리).
 */
const lastOutputAt = new Map<string, number>();
// 같은 밀리초의 출력도 구분한다. 초안을 검토한 뒤 새 출력이 오면 재검토해야 한다.
const outputRevision = new Map<string, number>();
// 세션을 떼었다 다시 붙여도 이전 초안 검토의 revision과 겹치지 않게 한다.
let nextOutputRevision = 0;

/** 화면을 바꾼 live 출력이 적용됐다 — 활동 점과 별개로 마지막 출력 시각을 기억한다. */
export function recordSessionOutput(sessionId: string, hostId?: string | null): void {
  sessionId = activitySessionKey(hostId, sessionId);
  lastOutputAt.set(sessionId, Date.now());
  outputRevision.set(sessionId, ++nextOutputRevision);
  if (visibleOutputSessions.has(sessionId) || useTerminalActivity.getState().unread.has(sessionId)) return;
  useTerminalActivity.setState(s => ({ unread: new Set([...s.unread, sessionId]) }));
}

/** 보이는 활동 키가 바뀌었다 — 그동안 쌓인 미확인 출력을 해제한다. */
export function setVisibleOutputSessions(sessionIds: readonly string[]): void {
  visibleOutputSessions = new Set(sessionIds);
  markSessionsRead(sessionIds);
}

/** 활동 점의 3초와 무관하게, 사용자가 실제로 연 세션의 미확인 표시만 지운다. */
export function markSessionsRead(sessionIds: readonly string[]): void {
  const { unread } = useTerminalActivity.getState();
  if (!sessionIds.some(id => unread.has(id))) return;
  const remaining = new Set(unread);
  for (const id of sessionIds) remaining.delete(id);
  useTerminalActivity.setState({ unread: remaining });
}

/** 마지막 live 출력 시각(ms). 아직 출력이 없으면 null. */
export function sessionLastOutputAt(sessionId: string, hostId?: string | null): number | null {
  return lastOutputAt.get(activitySessionKey(hostId, sessionId)) ?? null;
}

/** 세션에서 관찰한 화면 출력의 순번. */
export function sessionOutputRevision(sessionId: string, hostId?: string | null): number {
  return outputRevision.get(activitySessionKey(hostId, sessionId)) ?? 0;
}

/** 활동 키의 활동 점과 마지막 출력 시각을 모두 지운다. */
export function clearTerminalActivity(sessionId: string): void {
  expireTerminalActivity(sessionId);
  lastOutputAt.delete(sessionId);
  outputRevision.delete(sessionId);
  if (useTerminalActivity.getState().unread.has(sessionId)) {
    useTerminalActivity.setState(s => {
      const unread = new Set(s.unread);
      unread.delete(sessionId);
      return { unread };
    });
  }
}

/**
 * 활동 점(3초 창)만 끈다. 마지막 출력 시각은 건드리지 않는다 — 여기서 함께 지우면
 * 출력이 멈추고 3초 뒤 배지가 사라져 "마지막 출력 N분"이 한 번도 보이지 않는다.
 */
function expireTerminalActivity(sessionId: string): void {
  clearTimeout(timers.get(sessionId));
  timers.delete(sessionId);
  latest.delete(sessionId);
  if (!useTerminalActivity.getState().sessions.has(sessionId)) return;
  useTerminalActivity.setState(s => {
    const sessions = new Set(s.sessions);
    sessions.delete(sessionId);
    return { sessions };
  });
}

/** Accepts an activity key; only idle/active transitions notify React. */
export function markTerminalActivity(sessionId: string): void {
  // Activity is a duration, so wall-clock corrections must not extend it.
  latest.set(sessionId, performance.now());
  if (timers.has(sessionId)) return;
  const expire = () => {
    const remaining = ACTIVITY_IDLE_MS - (performance.now() - (latest.get(sessionId) ?? 0));
    if (remaining > 0) timers.set(sessionId, setTimeout(expire, remaining));
    else expireTerminalActivity(sessionId);
  };
  timers.set(sessionId, setTimeout(expire, ACTIVITY_IDLE_MS));
  useTerminalActivity.setState(s => ({ sessions: new Set([...s.sessions, sessionId]) }));
}
