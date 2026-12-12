/** 구독 사용량 자동 갱신 판단 — 시스템 시계가 뒤로 바뀌어도 자동 갱신이 멈추지 않는다. */

import { expect, it } from "vitest";
import { autoRefreshAllowed, SUBSCRIPTION_MIN_GAP_MS } from "./autoRefresh";

const base = { hidden: false, pressure: "NORMAL" as const, minGapMs: SUBSCRIPTION_MIN_GAP_MS };

it("마지막 갱신보다 시계가 뒤로 가 있으면 간격을 지난 것으로 본다", () => {
  const last = Date.UTC(2026, 11, 11, 9, 0);
  // 예전에는 시계가 하루 뒤로 바뀌면 하루 동안 자동 갱신(5분 주기·창 복귀)이 모두 막혔다.
  expect(autoRefreshAllowed({ ...base, now: last - 24 * 3_600_000, lastRefreshAt: last })).toBe(true);
  expect(autoRefreshAllowed({ ...base, now: last - 1, lastRefreshAt: last })).toBe(true);
});

it("시계가 정상이면 최소 간격은 그대로 지킨다", () => {
  const last = Date.UTC(2026, 11, 11, 9, 0);
  expect(autoRefreshAllowed({ ...base, now: last, lastRefreshAt: last })).toBe(false);
  expect(autoRefreshAllowed({ ...base, now: last + SUBSCRIPTION_MIN_GAP_MS - 1, lastRefreshAt: last })).toBe(false);
  expect(autoRefreshAllowed({ ...base, now: last + SUBSCRIPTION_MIN_GAP_MS, lastRefreshAt: last })).toBe(true);
});
