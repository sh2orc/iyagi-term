import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QuotaGauges } from "./SubscriptionUsageIndicator";
import { quotaGauges } from "./quotaGauges";
import { handoffQuota } from "../terminal/handoff";
import type { ProviderId, ProviderUsage, UsageWindow } from "./types";

const NOW = 1_800_000_000_000;
const IN_AN_HOUR = NOW / 1000 + 3600;
const AN_HOUR_AGO = NOW / 1000 - 3600;

const usageWindow = (id: string, remainingPercent: number, windowDurationMinutes: number | null, resetsAt: number | null = IN_AN_HOUR): UsageWindow => ({
  id, label: id, usedPercent: 100 - remainingPercent, remainingPercent, windowDurationMinutes, resetsAt, used: null, limit: null,
});

const usage = (provider: ProviderId, displayName: string, windows: UsageWindow[]): ProviderUsage => ({
  provider, displayName, status: "ready", reasonCode: null, detail: null, plan: null, windows, observedAt: NOW / 1000,
});

describe("표시줄 할당량 — 보이지 않는 창이 다 찼을 때", () => {
  it("Z.ai 월간 MCP 잔여율을 코딩 한도로 표시하지 않는다", () => {
    const mcp = usageWindow("time_limit-0", 0, null, null);
    const coding = usageWindow("credit_limit-1", 72, null, null);
    for (const windows of [[mcp, coding], [coding, mcp]]) {
      expect(quotaGauges([usage("zai", "Z.ai", windows)], NOW)).toEqual([
        { provider: "zai", name: "Z.ai", remaining: 72 },
      ]);
    }
    expect(quotaGauges([usage("zai", "Z.ai", [mcp])], NOW)).toEqual([]);
  });

  it("Claude 7일 한도가 다 차면 5시간 창이 남아 있어도 0%다(자동 전환도 막힌 것으로 본다)", () => {
    const claude = usage("claude", "Claude", [usageWindow("five_hour", 57, 300), usageWindow("seven_day", 0, 10_080)]);
    expect(handoffQuota(claude, NOW)).toBe("blocked");
    expect(quotaGauges([claude], NOW)).toEqual([{ provider: "claude", name: "Claude", remaining: 0 }]);
  });

  it("Codex 5시간 한도가 다 차면 주간 창이 남아 있어도 0%다", () => {
    const codex = usage("codex", "Codex", [usageWindow("0-primary", 0, 300), usageWindow("0-secondary", 64, 10_080)]);
    expect(handoffQuota(codex, NOW)).toBe("blocked");
    expect(quotaGauges([codex], NOW)).toEqual([{ provider: "codex", name: "Codex", remaining: 0 }]);
  });

  it("MiniMax는 주간 창을 보인다 — M4는 5시간 한도를 쓰지 않으므로 그 창이 차도 막힘이 아니다", () => {
    const minimax = (weekly: number) => usage("minimax", "MiniMax", [usageWindow("5h", 0, 300), usageWindow("7d", weekly, 10_080)]);
    expect(quotaGauges([minimax(81)], NOW)).toEqual([{ provider: "minimax", name: "MiniMax", remaining: 81 }]);
    expect(quotaGauges([minimax(0)], NOW)).toEqual([{ provider: "minimax", name: "MiniMax", remaining: 0 }]);
  });

  it("다 찬 창이 이미 초기화 시각을 지났으면 대표 창 값을 그대로 보인다", () => {
    const claude = usage("claude", "Claude", [usageWindow("five_hour", 57, 300), usageWindow("seven_day", 0, 10_080, AN_HOUR_AGO)]);
    expect(handoffQuota(claude, NOW)).not.toBe("blocked");
    expect(quotaGauges([claude], NOW)).toEqual([{ provider: "claude", name: "Claude", remaining: 57 }]);
  });

  it("자동 전환이 보지 않는 창은 막힘으로 치지 않는다 — Z.ai 월간 MCP 횟수, Claude 모델별 창", () => {
    const zai = usage("zai", "Z.ai", [usageWindow("tokens_limit-0", 70, 300), usageWindow("time_limit-1", 0, null, null)]);
    const claude = usage("claude", "Claude", [
      usageWindow("five_hour", 57, 300), usageWindow("seven_day", 43, 10_080), usageWindow("model-scoped:Fable", 0, 10_080),
    ]);
    expect(quotaGauges([zai, claude], NOW)).toEqual([
      { provider: "zai", name: "Z.ai", remaining: 70 },
      { provider: "claude", name: "Claude", remaining: 57 },
      { provider: "claude", name: "Fable", remaining: 0 },
    ]);
  });

  it("막힌 공급자는 낮음(빨강)으로, 빈 막대로 그려진다", () => {
    const html = renderToStaticMarkup(<QuotaGauges gauges={quotaGauges([
      usage("claude", "Claude", [usageWindow("five_hour", 57, 300), usageWindow("seven_day", 0, 10_080)]),
    ], NOW)} />);
    expect(html).toContain('strip-quota-low"><span class="strip-label">Claude');
    expect(html).toContain("width:0%");
  });
});
