import { isTauri, tauriIpcAdapter } from "../bridge/ipc";
import type { ApiKeyStatus, ClaudeUsageStatus, ProviderUsage } from "./types";

export const SUBSCRIPTION_REFRESH_EVENT = "iyagi-subscription-refresh";

function validEpochSeconds(seconds: number | null): number | null {
  return seconds !== null && Number.isFinite(new Date(seconds * 1000).getTime()) ? seconds : null;
}

/**
 * 구독 사용량을 다시 읽는다. CLI로 읽는 행은 브리지가 짧게 캐시한다 —
 * `force`(사용자가 명시적으로 누른 새로고침, 설정 변경 직후)는 캐시를 건너뛴다.
 * 자동 주기 갱신은 캐시를 그대로 쓴다.
 */
export async function refreshSubscriptionUsage(options: { force?: boolean } = {}): Promise<ProviderUsage[]> {
  if (!isTauri()) {
    if (!import.meta.env.DEV) return [];
    const preview = window as unknown as {
      __mockSubscriptionUsage?: () => ProviderUsage[] | Promise<ProviderUsage[]>;
    };
    return preview.__mockSubscriptionUsage?.() ?? [];
  }
  const providers = await (options.force
    ? tauriIpcAdapter.invoke<ProviderUsage[]>("subscription_usage_refresh", { force: true })
    : tauriIpcAdapter.invoke<ProviderUsage[]>("subscription_usage_refresh"));
  // 공급자의 초 단위 정수가 Date 범위를 벗어나면 잔여량은 유지하고 시각만 생략한다.
  for (const provider of providers) {
    provider.observedAt = validEpochSeconds(provider.observedAt);
    for (const window of provider.windows) {
      window.resetsAt = validEpochSeconds(window.resetsAt);
    }
  }
  return providers;
}

export function refreshUsageSoon(): void {
  window.dispatchEvent(new Event(SUBSCRIPTION_REFRESH_EVENT));
}

export function getZaiKeyStatus(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("zai_api_key_status");
}

export function saveZaiKey(apiKey: string): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("zai_api_key_set", { apiKey });
}

export function removeZaiKey(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("zai_api_key_remove");
}

/** Kimi Code membership key (shares the membership quota with the CLI login). */
export function getKimiKeyStatus(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("kimi_api_key_status");
}

export function saveKimiKey(apiKey: string): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("kimi_api_key_set", { apiKey });
}

export function removeKimiKey(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("kimi_api_key_remove");
}

/** MiniMax M Plan key (usage gauge and the `ccm` launch profile). */
export function getMinimaxKeyStatus(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("minimax_api_key_status");
}

export function saveMinimaxKey(apiKey: string): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("minimax_api_key_set", { apiKey });
}

export function removeMinimaxKey(): Promise<ApiKeyStatus> {
  return tauriIpcAdapter.invoke<ApiKeyStatus>("minimax_api_key_remove");
}

/** 풀 키 요약(비밀 없음) — 09-key-pool-rotation. */
export interface PoolKeyView {
  id: string;
  label: string;
  created_epoch_ms: number;
}

export function listZaiKeyPool(): Promise<PoolKeyView[]> {
  return tauriIpcAdapter.invoke<PoolKeyView[]>("zai_key_pool_list");
}

export function addZaiKeyPoolKey(label: string, apiKey: string): Promise<PoolKeyView[]> {
  return tauriIpcAdapter.invoke<PoolKeyView[]>("zai_key_pool_add", { label, apiKey });
}

export function removeZaiKeyPoolKey(id: string): Promise<PoolKeyView[]> {
  return tauriIpcAdapter.invoke<PoolKeyView[]>("zai_key_pool_remove", { id });
}

export function getClaudeUsageStatus(): Promise<ClaudeUsageStatus> {
  return tauriIpcAdapter.invoke<ClaudeUsageStatus>("claude_usage_status");
}

export function applyClaudeUsage(): Promise<ClaudeUsageStatus> {
  return tauriIpcAdapter.invoke<ClaudeUsageStatus>("claude_usage_apply");
}

export function removeClaudeUsage(): Promise<ClaudeUsageStatus> {
  return tauriIpcAdapter.invoke<ClaudeUsageStatus>("claude_usage_remove");
}
