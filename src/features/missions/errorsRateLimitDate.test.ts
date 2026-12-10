/**
 * 제공자 한도 오류의 해제 시각: 오늘 안이면 HH:MM, 그 뒤면 날짜까지 보인다.
 * 예전에는 며칠 뒤 풀리는 한도도 "14:02"처럼 시각만 보여 오늘로 읽혔다.
 */

import { afterEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { t, useI18nStore } from "../../i18n";
import { missionError } from "./errors";
import { formatClock } from "./viewUtils";

afterEach(() => vi.useRealTimers());

it("다음 날 이후에 풀리는 한도는 날짜와 함께 알린다", () => {
  useI18nStore.setState({ language: "ko" });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-17T03:00:00.000Z"));
  const waitMs = 3 * 24 * 60 * 60_000;
  const at = new Date(Date.now() + waitMs);
  const error = missionError(t, new RpcClientError("PROVIDER_RATE_LIMITED", "slow down", true, { retry_after_ms: waitMs }));
  expect(error.message).toBe(t("missions.error.code.providerRateLimitedUntil", { time: at.toLocaleString("ko") }));
  expect(error.message).not.toBe(t("missions.error.code.providerRateLimitedUntil", { time: formatClock(at.toISOString()) }));

  // 언어 "자동"(null)이어도 날짜 표기가 깨지지 않는다.
  useI18nStore.setState({ language: null });
  expect(missionError(t, new RpcClientError("PROVIDER_RATE_LIMITED", "slow down", true, { retry_after_ms: waitMs })).message).toContain(String(at.getDate()));
  useI18nStore.setState({ language: "ko" });
});
