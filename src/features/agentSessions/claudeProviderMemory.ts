/**
 * Claude Code 대화가 마지막으로 돌던 제공자(Claude·Z.ai·MiniMax).
 *
 * 데몬의 대화 기록에는 모델이 없다. 이어서 열 때 설정의 라우팅만 보면 지금까지의 대화 전체가
 * 다른 제공자로 말없이 넘어가므로, 관찰한 제공자를 대화 id별로 기억한다. 대화 내용은 저장하지 않는다.
 */

import type { AgentStatus } from "../../generated/AgentStatus";
import { CLAUDE_PROVIDER_PREFERENCES, type ClaudeProviderPreference } from "../../store/preferences";
import { isAgentModelProvisional } from "../terminal/agentModel";
import { agentDisplayId } from "../terminal/agentNames";
import { CLAUDE_ROUTE_PROVIDERS } from "../terminal/handoff";

const STORAGE_KEY = "iyagi.claude-conversation-providers.v1";
/** "최근 에이전트 세션"이 보여 주는 100개보다 넉넉하게. */
export const CLAUDE_PROVIDERS_RETAINED = 256;

type Entry = [conversationId: string, provider: ClaudeProviderPreference];

function readEntries(): Entry[] {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is Entry =>
      Array.isArray(entry) && typeof entry[0] === "string" && CLAUDE_PROVIDER_PREFERENCES.includes(entry[1]));
  } catch {
    return [];
  }
}

/** 이 대화가 마지막으로 돌던 제공자. 본 적이 없으면 null — 그때는 설정을 따른다. */
export function rememberedClaudeProvider(conversationId: string): ClaudeProviderPreference | null {
  return readEntries().find(([id]) => id === conversationId)?.[1] ?? null;
}

/** 실행 중인 대화에서 관찰한 제공자를 기억한다. 모델이 아직 잠정값이면 무엇으로 도는지 모른다. */
export function rememberClaudeProvider(status: AgentStatus): void {
  if (status.agent !== "claude" || !status.session_id || !status.model || isAgentModelProvisional(status)) return;
  const display = agentDisplayId(status.agent, status.model);
  const provider = CLAUDE_PROVIDER_PREFERENCES.find((candidate) => CLAUDE_ROUTE_PROVIDERS[candidate] === display);
  const entries = readEntries();
  // 같은 제공자라도 다시 사용한 대화는 보관 순서의 끝으로 옮긴다.
  const latest = entries.at(-1);
  if (!provider || (latest?.[0] === status.session_id && latest[1] === provider)) return;
  const kept = entries.filter(([id]) => id !== status.session_id);
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY, JSON.stringify([...kept, [status.session_id, provider]].slice(-CLAUDE_PROVIDERS_RETAINED)));
  } catch {
    // 저장소가 막히면 다음 재개는 전처럼 설정을 따른다.
  }
}
