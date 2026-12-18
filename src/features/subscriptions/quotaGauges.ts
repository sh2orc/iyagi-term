import { handoffQuota } from "../terminal/handoff";
import type { ProviderUsage, UsageWindow } from "./types";

const WEEK_MINUTES = 7 * 24 * 60;

export interface QuotaGauge {
  provider: ProviderUsage["provider"];
  name: string;
  /** 표시 대상 창의 잔여율(0–100). 공급자가 막혔으면 0. */
  remaining: number;
}

function gaugePercent(value: number): number {
  // 1% 미만은 소진과 구분할 수 있도록 막대와 표시값에 소수부를 남긴다.
  return value > 0 && value < 1 ? value : Math.min(100, Math.max(0, Math.round(value)));
}

/** Codex와 MiniMax는 7일 창, 나머지 공급자는 가장 짧은 창의 잔여율로 요약한다. */
export function quotaGauges(providers: ProviderUsage[], now = Date.now()): QuotaGauge[] {
  return providers.flatMap((provider) => {
    if (provider.status !== "ready") return [];
    // 주간 데이터가 없을 때 단기 사용량을 7일 기준으로 대신 표시하지 않는다.
    // Z.ai의 월간 MCP 호출 횟수는 코딩 한도와 별개이므로 상세 화면에서만 보여 준다.
    const accountWindows = provider.windows.filter(window => !window.id.startsWith("model-scoped:")
      && !(provider.provider === "zai" && window.id.startsWith("time_limit-") && window.windowDurationMinutes === null));
    const window = provider.provider === "codex" || provider.provider === "minimax"
      ? accountWindows.find((window) => window.windowDurationMinutes === WEEK_MINUTES)
      : primaryWindow(accountWindows);
    // 보이지 않는 창(Claude 7일, Codex 5시간)이 다 차면 공급자가 일을 받지 않는다 — 자동 전환과 같은 판정으로 0%를 보인다.
    // MiniMax 5시간 창은 예외: ccm이 쓰는 M4는 주간 한도만 쓰므로 5시간 창이 차도 계속 일한다.
    const blocked = provider.provider !== "minimax" && handoffQuota(provider, now) === "blocked";
    const gauges: QuotaGauge[] = window
      ? [{ provider: provider.provider, name: provider.displayName, remaining: blocked ? 0 : gaugePercent(window.remainingPercent) }]
      : [];
    if (provider.provider === "claude") {
      for (const scoped of provider.windows.filter((window) => window.id.startsWith("model-scoped:"))) {
        gauges.push({ provider: "claude", name: scoped.id.slice("model-scoped:".length),
          remaining: gaugePercent(scoped.remainingPercent) });
      }
    }
    return gauges;
  });
}

function primaryWindow(windows: UsageWindow[]): UsageWindow | null {
  return [...windows].sort((a, b) => (a.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER) - (b.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER))[0] ?? null;
}
