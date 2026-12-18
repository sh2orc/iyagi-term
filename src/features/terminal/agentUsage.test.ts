/**
 * 사용량 한도 배지 판정(agentUsage) — 공식 관찰값(퍼센트·리셋 시각)만 따르는지.
 */

import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../generated/AgentStatus";
import { blockedWindow, paneUsageLimitResetsAt, tabUsageLimitResetsAt, usageLimitVisible } from "./agentUsage";
import { makeRoot, type PaneLike } from "./agentUsageTestUtils";

function agent(limits: AgentStatus["usage_limits"]): AgentStatus {
  return {
    agent: "claude",
    pid: 7,
    detected_at_ms: 1,
    usage_limits: limits,
  } as AgentStatus;
}

function limits(
  fiveHour: [number, number | null] | null,
  sevenDay?: [number, number | null] | null,
): AgentStatus["usage_limits"] {
  const window = (pair: [number, number | null] | null | undefined) =>
    pair
      ? { used_percent: pair[0], resets_at_unix_ms: pair[1] as number | null }
      : null;
  return {
    five_hour: window(fiveHour) as never,
    seven_day: window(sevenDay) as never,
    observed_at_unix_ms: 1_000,
  };
}

describe("blockedWindow", () => {
  it("공급자가 기간을 밝히지 않은 한도 신호는 최근 관찰일 때만 표시한다", () => {
    const reported = agent({ provider_window: { used_percent: 100 }, observed_at_unix_ms: 1000 });
    expect(blockedWindow(reported, 1000)?.used_percent).toBe(100);
    expect(blockedWindow(reported, 301000)).toBeNull();
  });

  it("100% 이상인 창만 본다", () => {
    expect(blockedWindow(agent(limits([99, 500])), 0)).toBeNull();
    expect(blockedWindow(agent(limits([100, 500])), 0)).not.toBeNull();
    expect(blockedWindow(agent(null))).toBeNull();
    expect(blockedWindow(agent(undefined))).toBeNull();
  });

  it("여러 창이 막혔으면 리셋이 가장 늦은 것이 이긴다 — 모두 풀려야 다시 쓸 수 있다", () => {
    const best = blockedWindow(agent(limits([100, 900], [100, 300])), 0);
    expect(best?.resets_at_unix_ms).toBe(900);
    // 주간 창이 5시간 창보다 늦게 풀리면 처음부터 주간 창까지 센다(1시간 뒤 "0"이 되었다가 며칠로 뛰지 않는다).
    expect(blockedWindow(agent(limits([100, 3_600_000], [100, 259_200_000])), 0)?.resets_at_unix_ms).toBe(259_200_000);
    // 100% 미만인 창은 리셋이 늦어도 막힌 이유가 아니다.
    expect(blockedWindow(agent(limits([100, 300], [99, 900])), 0)?.resets_at_unix_ms).toBe(300);
  });

  it("단기 한도가 풀린 뒤에도 주간 한도와 전환 배지를 유지한다", () => {
    const quota = agent(limits([100, 1000], [100, 300000]));
    expect(blockedWindow(quota, 200000)?.resets_at_unix_ms).toBe(300000);
    expect(tabUsageLimitResetsAt({ a: { agent: quota } }, makeRoot(["a"]), 200000)).toBe(300000);
  });

  it("같은 pane에서 막힌 한도의 리셋을 하나라도 모르면 정적 표시를 쓴다", () => {
    expect(blockedWindow(agent(limits([100, null])))?.resets_at_unix_ms).toBeNull();
    for (const quota of [limits([100, null], [100, 700]), limits([100, 700], [100, null])]) {
      expect(blockedWindow(agent(quota), 0)?.resets_at_unix_ms).toBeNull();
      expect(paneUsageLimitResetsAt(agent(quota), 0)).toBeNull();
    }
    expect(paneUsageLimitResetsAt(agent(limits([100, 700], [99, null])), 0)).toBe(700);
  });
});

describe("usageLimitVisible", () => {
  it("리셋이 지나도 유예 동안은 보인다", () => {
    expect(usageLimitVisible(1_000, 1_500)).toBe(true);
    expect(usageLimitVisible(1_000, 1_000 + 120_000)).toBe(true);
    expect(usageLimitVisible(1_000, 1_001 + 120_000)).toBe(false);
    expect(usageLimitVisible(null, 0)).toBe(true);
  });
});

describe("tabUsageLimitResetsAt", () => {
  it("중첩 분할에서 가장 이른 한도가 풀리면 다음 시각과 정적 배지를 차례로 표시한다", () => {
    const root = makeRoot(["missing", "static", "later", "earlier"]);
    const panes = {
      static: { agent: agent(limits([100, null])) },
      later: { agent: agent(limits([100, 300_000])) },
      earlier: { agent: agent(limits([100, 100_000])) },
    };
    expect(tabUsageLimitResetsAt(panes, null, 0)).toBeUndefined();
    expect(tabUsageLimitResetsAt(panes, root, 0)).toBe(100_000);
    expect(tabUsageLimitResetsAt(panes, root, 220_001)).toBe(300_000);
    expect(tabUsageLimitResetsAt(panes, root, 420_001)).toBeNull();
  });

  it("탭 전체에서 가장 이른 리셋을 고르고 없음/정적을 구분한다", () => {
    const panes: Record<string, PaneLike | undefined> = {
      a: { agent: agent(limits([100, 900])) },
      b: { agent: agent(limits([42, 100])) },
    };
    expect(tabUsageLimitResetsAt(panes, makeRoot(["a", "b"]), 0)).toBe(900);

    panes.b = { agent: agent(limits([100, null])) };
    expect(tabUsageLimitResetsAt(panes, makeRoot(["a", "b"]), 0)).toBe(900);

    panes.a = { agent: agent(limits([30, 100])) };
    expect(tabUsageLimitResetsAt(panes, makeRoot(["a", "b"]), 0)).toBeNull();

    panes.b = { agent: null };
    expect(tabUsageLimitResetsAt(panes, makeRoot(["a", "b"]), 0)).toBeUndefined();
  });
});
