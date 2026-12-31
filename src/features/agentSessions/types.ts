/**
 * 기록된 에이전트 세션(01 §6 `agent_session.*`, 02 §8)을 UI 모양으로
 * 옮기는 순수 변환들 — 04-ui.md §5 "AI 에이전트 세션 이어서 열기".
 *
 * 실행 중 확인한 대화 식별자를 작업공간에 보존한다. 사용자가 연결하거나
 * 재실행할 때 resumeAgentSession 경로에서 이 식별자를 사용한다.
 */

import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { autonomyArgv, type AutonomySetting } from "../workloads/autonomy";
import { t } from "../../i18n";
import { normalizeHostId } from "../bridge/hostKeys";

/** 이어서 열기 인자가 계약으로 확정된 에이전트만 재개할 수 있다. */
const RESUMABLE_AGENTS = ["claude", "codex", "opencode", "kimi", "mcode"] as const;
export type ResumableAgent = typeof RESUMABLE_AGENTS[number];

export function isResumableAgent(agent: string): agent is ResumableAgent {
  return RESUMABLE_AGENTS.some(kind => kind === agent);
}

/** pane이 기억하는 "이 자리에서 이어서 열 수 있는 세션" 정보. */
export interface AgentResumeInfo {
  /** 데몬 기록의 식별자. 프로세스 관찰만으로 표시한 경우 아직 없을 수 있다. */
  recordId: string | null;
  agent: ResumableAgent;
  /** 각 CLI의 재개 옵션에 전달할 대화 ID. */
  agentSessionId: string;
  /** 기록된 작업 디렉터리 — 재개는 반드시 이 경로에서 시작한다. */
  cwd: string;
  title: string | null;
  /** 데몬이 관찰한 실행 파일 절대 경로(네이티브 바이너리일 때만). */
  program: string | null;
}

/**
 * 재개 인자로 그대로 들어갈 수 있는 세션 id인가.
 *
 * `claude --resume <id>` / `codex resume <id>`의 인자는 셸을 거치지 않고
 * argv로 전달되지만, `-`로 시작하는 값은 그 CLI가 플래그로 해석한다
 * (예: `--yolo`). 기록이 오염됐을 때 그것이 옵션 주입이 되지 않도록,
 * 첫 글자는 ASCII 영숫자로 못박고 나머지도 id에 쓰이는 문자만 허용한다.
 * 경로로 오해될 `.`/`..`는 첫 글자 규칙에서 이미 걸린다.
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function isSafeSessionId(id: string): boolean {
  if (id.length < 1 || id.length > 128) return false;
  if (id === "." || id === "..") return false;
  return SAFE_SESSION_ID.test(id);
}

export function resumeInfoFrom(record: AgentSessionRecord): AgentResumeInfo | null {
  if (!isResumableAgent(record.agent)) return null;
  // 인자로 쓸 수 없는 id면 "재개 가능"이 아니다 — 목록은 잠근 버튼을 낸다.
  if (!isSafeSessionId(record.agent_session_id)) return null;
  return {
    recordId: record.id,
    agent: record.agent,
    agentSessionId: record.agent_session_id,
    cwd: record.cwd,
    title: record.title ?? null,
    program: record.program ?? null,
  };
}

/** 로컬 저장에는 검증된 대화 식별자와 재개 경로만 남긴다. */
export function decodeResumeInfo(value: unknown): AgentResumeInfo | null {
  if (!value || typeof value !== "object") return null;
  const info = value as Record<string, unknown>;
  const bounded = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096 && !v.includes("\0");
  if (typeof info.agent !== "string" || !isResumableAgent(info.agent) ||
    typeof info.agentSessionId !== "string" || !isSafeSessionId(info.agentSessionId) || !bounded(info.cwd)) return null;
  return {
    recordId: bounded(info.recordId) ? info.recordId : null,
    agent: info.agent,
    agentSessionId: info.agentSessionId,
    cwd: info.cwd,
    title: bounded(info.title) && info.title.trim() ? info.title : null,
    program: bounded(info.program) ? info.program : null,
  };
}

/** 표시용 축약 id — 전체 id는 툴팁에 그대로 남긴다. */
export function shortSessionId(id: string): string {
  // Kimi Code의 공통 접두사만으로는 서로 다른 대화를 구분할 수 없다.
  return id.replace(/^session_(?=.)/, "").slice(0, 8);
}

/** 행/배지 표시 이름: 에이전트가 붙인 제목 → 없으면 짧은 id. */
export function sessionDisplayLabel(title: string | null | undefined, sessionId: string): string {
  return title && title.trim().length > 0 ? title : shortSessionId(sessionId);
}

/**
 * 끝난 채 "이어서 열기"를 기다리는 pane — 같은 호스트의 같은 대화는 첫 것만 센다.
 * 한 pane이라도 시작 줄에서 기다리면 같은 대화의 다른 pane도 뺀다.
 */
export function panesAwaitingResume<P extends { phase: string; resume?: AgentResumeInfo | null; pendingStart?: unknown; hostId?: string }>(
  panes: Iterable<P>,
): Array<P & { resume: AgentResumeInfo }> {
  type Candidate = P & { resume: AgentResumeInfo };
  const waiting = new Map<string, Candidate | null>();
  for (const pane of panes) {
    const { resume } = pane;
    if (pane.phase !== "exited" || !resume) continue;
    const key = JSON.stringify([normalizeHostId(pane.hostId), resume.agent, resume.agentSessionId]);
    if (pane.pendingStart) waiting.set(key, null);
    else if (!waiting.has(key)) waiting.set(key, { ...pane, resume });
  }
  return Array.from(waiting.values()).filter((pane): pane is Candidate => pane !== null);
}

/** CLI가 문서화한 재개 명령 — 복사해 셸에 넣어도 안전한 ID만 표시한다. */
export function resumeCommand(agent: string, sessionId: string): string | null {
  if (!isResumableAgent(agent)) return null;
  const argv = resumeArgv(agent, sessionId, false);
  return argv && [agent, ...argv].join(" ");
}

/**
 * pane의 재개 명령: 살아 있는 에이전트 세션의 것, 없으면 이어서 열 수 있는 기록의 것. 오른쪽 클릭
 * 메뉴와 메뉴 막대가 함께 쓴다(React가 없는 이 모듈에 둔다).
 */
export function paneResumeCommand(pane: {
  agent?: { agent: string; session_id?: string | null } | null;
  resume?: { agent: string; agentSessionId: string } | null;
}): string | null {
  if (pane.agent?.session_id) return resumeCommand(pane.agent.agent, pane.agent.session_id);
  if (pane.resume) return resumeCommand(pane.resume.agent, pane.resume.agentSessionId);
  return null;
}

/**
 * 재개 실행의 argv(프로그램 뒤 인자). codex는 하위 명령이 맨 앞에 와야
 * 하므로 자율 실행 플래그를 뒤에 붙이고, claude는 옵션이라 순서가 자유롭다.
 *
 * claude는 이어서 열면 설정(완전 자율·샌드박스)과 상관없이 모든 권한을 허용한다(소유자 지시
 * 2026-12-21). `false`는 실행이 아니라 복사용 명령이라 플래그를 붙이지 않는다.
 *
 * `readOnlyCwd`는 AI 작업 실행의 codex 대화다(runConversations.ts). 설정과 상관없이 그 폴더에서 읽기
 * 전용으로 시작하고 변경은 사용자가 승인한다. Codex는 넘기지 않은 권한과 폴더를 원래 실행의 값으로
 * 되살리므로 승인자(기본값은 AI 자동 검토)까지 모두 넘긴다.
 *
 * 인자로 쓸 수 없는 세션 id면 null이다 — 호출자는 아무것도 실행하지 않고
 * 문구만 남긴다(옵션 주입 방어선, isSafeSessionId).
 */
export function resumeArgv(
  agent: ResumableAgent,
  sessionId: string,
  autonomy: boolean | AutonomySetting,
  readOnlyCwd?: string,
): string[] | null {
  if (!isSafeSessionId(sessionId)) return null;
  if (agent === "codex" && readOnlyCwd !== undefined) {
    return ["resume", sessionId, "-C", readOnlyCwd, "-a", "on-request", "-s", "read-only", "-c", "approvals_reviewer=user"];
  }
  if (agent === "codex") return ["resume", sessionId, ...autonomyArgv("codex", [], autonomy)];
  if (agent === "claude") {
    return autonomyArgv("claude", ["--resume", sessionId], autonomy && { enabled: true, sandbox: false, network: false });
  }
  // OpenCode, Kimi Code, MiniMax Code는 CLI의 기존 권한 설정을 유지한다.
  return ["--session", sessionId];
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 상대 시각(분/시간/일). 시계 차이로 크게 미래인 기록은 원문 시각을 표시한다. */
export function relativeTimeText(iso: string, now: number = Date.now()): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  if (at - now >= MINUTE_MS) return iso;
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE_MS) return t("agentSessions.time.now");
  if (elapsed < HOUR_MS) return t("agentSessions.time.minutes", { n: Math.floor(elapsed / MINUTE_MS) });
  if (elapsed < DAY_MS) return t("agentSessions.time.hours", { n: Math.floor(elapsed / HOUR_MS) });
  return t("agentSessions.time.days", { n: Math.floor(elapsed / DAY_MS) });
}
