/**
 * 자동 감지된 에이전트 id → 표시 이름. 서명 테이블(iyagi-termd
 * agent_watch)의 id와 대응한다 — 새 에이전트를 추가할 때 이쪽 문구도
 * 함께 늘린다(모르는 id는 그대로 표시해 깨지지 않게).
 */

import type { AgentStatus } from "../../generated/AgentStatus";
import { resumeCommand, sessionDisplayLabel } from "../agentSessions/types";
import { t } from "../../i18n";
import { agentModelLabel, isAgentModelProvisional } from "./agentModel";
import type { McodeStatus } from "./mcodeStatus";

const KNOWN_AGENTS = new Set(["claude", "codex", "opencode", "kimi", "mcode", "gemini"]);

/** 서명 테이블이 아는 에이전트 id인가(claude/codex/opencode/kimi/mcode). */
export function isKnownAgent(id: string): boolean {
  return KNOWN_AGENTS.has(id);
}

/** 표시 이름과 색상에만 쓰는 공급자 id. 실행·복구용 에이전트 id는 유지한다. */
export function agentDisplayId(id: string, model?: string | null): string {
  if (id !== "claude") return id;
  const name = model?.trim().toLowerCase() ?? "";
  return name.startsWith("glm") ? "zai" : name.startsWith("minimax") ? "minimax" : id;
}

export function agentDisplayName(id: string, model?: string | null, provider?: string | null): string {
  if (id === "kimi") {
    const actual = provider?.trim();
    if (actual === "Kimi Code") return "Kimi Code";
    return actual ? `${t("terminal.agent.kimi")} · ${actual}` : t("terminal.agent.kimi");
  }
  const display = agentDisplayId(id, model);
  if (display === "zai") return "Z.ai";
  if (display === "minimax") return "MiniMax";
  return KNOWN_AGENTS.has(id) ? t(`terminal.agent.${id}`) : id;
}

/** 이어받는 AI 이름. Z.ai와 MiniMax는 Claude Code로 돈다. */
export function handoffTargetName(provider: string): string {
  return provider === "zai" ? "Claude Code · Z.ai" : provider === "minimax" ? "Claude Code · MiniMax" : agentDisplayName(provider);
}

/**
 * 창 제목(W1-3)에 붙는 에이전트 표시: "Kimi Code · K3.1 Pro · high" —
 * provider를 아는 이름(agentDisplayName)과 현재 모델·effort
 * (agentModelLabel)를 이어 붙인다. 어떤 에이전트인지는 항상 알므로
 * 빈 문자열이 나오지 않는다.
 */
export function agentTitleLabel(
  status: Pick<AgentStatus, "agent" | "model" | "effort" | "provider">,
): string {
  return [agentDisplayName(status.agent, status.model, status.provider), agentModelLabel(status)]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

/**
 * pane의 제목에 덧붙이는 에이전트 표시 — "MiniMax Code · M4 · max".
 *
 * 데몬이 알려 준 모델·effort가 정본이다. mcode처럼 데몬이 모델을 모르는
 * 에이전트는 화면 상태줄에서 읽은 값(PaneMeta.mcodeStatus)으로 대신한다.
 * 아무 근거도 없으면 null — 추측해서 붙이지 않는다.
 */
export function paneAgentLabel(
  pane: {
    agent?: Pick<AgentStatus, "agent" | "model" | "effort" | "provider"> | null;
    mcodeStatus?: McodeStatus | null;
  },
): string | null {
  const agent = pane.agent ?? null;
  const status = pane.mcodeStatus ?? null;
  if (agent && agent.agent !== "mcode") return agentTitleLabel(agent);
  // 상태줄에 모델도 effort도 없으면(`✦ no model`) 붙일 근거가 없다 — 추측하지 않는다.
  if (!agent && !status?.model && !status?.effort) return null;
  return agentTitleLabel({
    agent: agent?.agent ?? "mcode",
    // 상태줄의 명시적인 no model은 이전 모델과 effort를 지운다.
    model: status ? status.model : agent?.model ?? null,
    effort: status?.model === null ? status.effort : status?.effort ?? agent?.effort ?? null,
    provider: agent?.provider ?? null,
  });
}

/**
 * pane·탭 제목 뒤에 덧붙이는 상태줄 기반 표시 — 상태줄에서 읽은 mcode만.
 * 다른 에이전트는 헤더 배지(AgentBadge)가 이미 이름·모델·effort를 보여 준다.
 */
export function paneStatusLabel(
  pane: {
    agent?: Pick<AgentStatus, "agent" | "model" | "effort" | "provider"> | null;
    mcodeStatus?: McodeStatus | null;
  },
): string | null {
  const agent = pane.agent ?? null;
  // 다른 에이전트가 감지된 pane은 그 에이전트의 배지가 정본이다.
  if (agent && agent.agent !== "mcode") return null;
  const status = pane.mcodeStatus;
  if (status?.model === null && !status.effort) return null;
  // 화면 상태줄에 값이 없을 때(좁은 pane이라 상태줄이 minimal로 줄었을 때)는 데몬이
  // mcode 자신의 기록에서 읽은 모델·effort로 대신한다 — 추측이 아니라 mcode가 남긴 값이다.
  if (!status?.model && !status?.effort && !agent?.model && !agent?.effort) return null;
  return paneAgentLabel(pane);
}

/**
 * 배지에 에이전트 이름 뒤로 붙는 세션 표시(04-ui §5): 에이전트가 붙인
 * 이름이 있으면 그대로, 없으면 세션 id 앞 8자. 세션 id를 아직 모르면
 * 아무것도 붙이지 않는다(추정하지 않는다).
 */
export function agentSessionBadgeLabel(
  status: Pick<AgentStatus, "session_id" | "session_name">,
): string | null {
  if (!status.session_id) return null;
  return sessionDisplayLabel(status.session_name, status.session_id);
}

/**
 * 배지 툴팁: 감지 문구 + (세션을 알면) 전체 세션 id와 그 CLI의 재개
 * 명령. 명령은 사용자가 터미널에서 직접 칠 수 있는 원문 그대로다.
 */
export function agentBadgeTooltip(status: AgentStatus): string {
  const lines = [t("terminal.agent.tooltip", { name: agentDisplayName(status.agent, status.model, status.provider) })];
  if (status.provider) lines.push(t("terminal.agent.provider", { provider: status.provider }));
  if (status.session_id) {
    lines.push(t("terminal.agent.sessionId", { id: status.session_id }));
    const command = resumeCommand(status.agent, status.session_id);
    if (command) lines.push(t("terminal.agent.sessionResume", { command }));
  }
  // 모델·effort는 에이전트 기록 원문 그대로(배지에는 줄인 형태가 붙는다).
  if (status.model) lines.push(t("terminal.agent.model", { model: status.model }));
  if (status.effort) lines.push(t("terminal.agent.effort", { effort: status.effort }));
  if ((status.model || status.effort) && isAgentModelProvisional(status)) {
    lines.push(t("terminal.agent.modelProvisional"));
  }
  return lines.join("\n");
}

/**
 * 타이틀 앞 활동 마커의 상태. `working`은 응답 생성·도구/셸 실행 중,
 * `waiting`은 사용자 확인(권한·질문·대화상자) 대기, `idle`은 프롬프트 대기.
 */
export type AgentActivity = "working" | "waiting" | "idle";

/**
 * 에이전트가 스스로 보고한 상태 원문 → 활동 상태. Claude Code 레지스트리
 * (`~/.claude/sessions/<pid>.json`)의 `status`는 "busy" | "shell" | "idle" |
 * "waiting" 넷이다(2.1.x 바이너리 확인 — waiting은 `waitingFor`를 동반한다).
 * 모르는 값·없음은 null — 호출자가 출력 활동으로 대신 판정한다.
 */
export function agentActivityFromStatus(status: string | null | undefined): AgentActivity | null {
  switch (status) {
    case "busy":
    case "shell":
      return "working";
    case "waiting":
      return "waiting";
    case "idle":
      return "idle";
    default:
      return null;
  }
}

/**
 * pane의 에이전트 활동 상태. 자체 보고가 있으면 그것을 믿고, 없으면
 * (Codex·opencode는 밖으로 상태를 알리지 않는다) 최근 출력 활동으로
 * 대신한다 — TUI 스피너가 도는 동안은 출력이 흐르고, 입력 대기 중엔 멎는다.
 * `reported`는 mcode가 상태 보고(OSC 7501)로 알린 값 — 데몬이 상태를 모르는
 * mcode의 자체 보고이므로 출력 추론보다 앞선다.
 */
export function resolveAgentActivity(
  status: Pick<AgentStatus, "session_status">,
  outputActive: boolean,
  reported?: AgentActivity | null,
): AgentActivity {
  return agentActivityFromStatus(status.session_status) ?? reported ?? (outputActive ? "working" : "idle");
}

/** 마커 툴팁·aria 문구. idle은 마커가 없으므로 null. 탭과 pane 헤더가 같이 쓴다. */
export function agentActivityLabel(activity: AgentActivity, agentId: string): string | null {
  if (activity === "idle") return null;
  return t(activity === "working" ? "terminal.agent.working" : "terminal.agent.waiting", {
    name: agentDisplayName(agentId),
  });
}

/** 에이전트가 스스로 "작업 중"(busy·shell)이라고 보고했는가 — 추론하지 않는다. */
export function isAgentBusy(status: Pick<AgentStatus, "session_status">): boolean {
  return agentActivityFromStatus(status.session_status) === "working";
}
