/**
 * 제공자 한도 오류의 해제 시각: 대기 안내(RateLimitNotice)·알림과 같은 표기(endTimeText) —
 * 오늘이면 시각만, 다른 날은 짧은 날짜까지, 초는 없다. 예전에는 며칠 뒤 풀리는 한도도 "14:02"처럼
 * 시각만 보여 오늘로 읽혔고, 그 뒤에는 "12/12/2026, 8:17:43 AM"처럼 월·일이 모호한 숫자 날짜였다.
 */

import { afterEach, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import { t, useI18nStore } from "../../i18n";
import { missionError, prepareMissionError } from "./errors";

afterEach(() => {
  vi.useRealTimers();
  useI18nStore.setState({ language: "ko" });
});

const limited = (waitMs: number) =>
  missionError(t, new RpcClientError("PROVIDER_RATE_LIMITED", "slow down", true, { retry_after_ms: waitMs })).message;

it("자정을 지나 언어가 바뀌어도 한도 해제 시각은 오류를 받은 때를 기준으로 표시한다", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 17, 23, 45));
  useI18nStore.setState({ language: "ko" });
  const error = prepareMissionError(new RpcClientError("PROVIDER_RATE_LIMITED", "wait", true, { retry_after_ms: 45 * 60_000 }));
  expect(error(t).message).toContain("9월 18일 오전 12:30");
  vi.setSystemTime(new Date(2026, 8, 18, 0, 10));
  useI18nStore.setState({ language: "en" });
  expect(error(t).message).toMatch(/after 12:30\sAM\.$/u);
});

it("다음 날 이후에 풀리는 한도는 날짜와 함께 알린다", () => {
  useI18nStore.setState({ language: "ko" });
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 17, 6, 0));
  expect(limited(3 * 24 * 60 * 60_000 + (2 * 60 + 17) * 60_000)).toBe(
    t("missions.error.code.providerRateLimitedUntil", { time: "9월 20일 오전 8:17" }),
  );

  // 언어 "자동"(null)이어도 날짜 표기가 깨지지 않는다.
  useI18nStore.setState({ language: null });
  expect(limited(3 * 24 * 60 * 60_000)).toContain("20");
});

it("오늘 풀리는 한도는 대기 안내와 같은 모양의 시각만, 영어도 월·일이 모호한 숫자 날짜 없이", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 11, 6, 0));
  useI18nStore.setState({ language: "ko" });
  expect(limited((2 * 60 + 17) * 60_000 + 43_000)).toBe(t("missions.error.code.providerRateLimitedUntil", { time: "오전 8:17" }));
  useI18nStore.setState({ language: "en" });
  expect(limited((26 * 60 + 17) * 60_000)).toMatch(/after Dec 12, 8:17\sAM\.$/u);
});
