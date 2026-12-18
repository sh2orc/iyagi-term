import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { refreshSubscriptionUsage } from "./client";
import { SubscriptionUsageIndicator } from "./SubscriptionUsageIndicator";
import type { UsageWindow } from "./types";

vi.mock("../bridge/ipc", () => ({ isTauri: () => true }));
vi.mock("./client", () => ({
  refreshSubscriptionUsage: vi.fn(),
  SUBSCRIPTION_REFRESH_EVENT: "iyagi-subscription-refresh",
}));

const start = Date.UTC(2026, 10, 1, 10);
let host: HTMLElement;
let root: Root;

function usageWindow(label: string, secondsUntilReset: number | null): UsageWindow {
  return {
    id: label, label, resetsAt: secondsUntilReset === null ? null : start / 1000 + secondsUntilReset,
    remainingPercent: 10, usedPercent: 90, windowDurationMinutes: null, used: null, limit: null,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  useI18nStore.setState({ language: "ko" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.mocked(refreshSubscriptionUsage).mockReset().mockResolvedValue([{
    provider: "claude", displayName: "Claude", status: "ready", plan: null, detail: null,
    observedAt: start / 1000, reasonCode: null,
    windows: [usageWindow("단기", 120), usageWindow("주간", 2 * 86400 + 3600), usageWindow("기타", null)],
  }]);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openUsage() {
  await act(async () => root.render(<SubscriptionUsageIndicator />));
  const trigger = host.querySelector<HTMLButtonElement>(".strip-subscription-button")!;
  act(() => trigger.click());
  return trigger;
}

it("Kimi 로그인 갱신 실패 시 이전 사용량과 재로그인 안내를 함께 표시하고 복구하면 안내를 지운다", async () => {
  const usage = {
    provider: "kimi-code" as const, displayName: "Kimi Code", status: "ready" as const, plan: null, detail: null,
    observedAt: start / 1000, windows: [usageWindow("5h", null)],
  };
  vi.mocked(refreshSubscriptionUsage)
    .mockResolvedValueOnce([{ ...usage, reasonCode: null }])
    .mockResolvedValueOnce([{ ...usage, reasonCode: "kimi_login_stale" }])
    .mockResolvedValue([{ ...usage, reasonCode: null }]);
  await openUsage();
  const warning = t("monitor.quota.reason.kimi_login_stale");
  const refresh = host.querySelector<HTMLButtonElement>(".subscription-popover header button")!;
  refresh.focus();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => refresh.click());
  expect(host.querySelector(".subscription-window")?.textContent).toContain("5h");
  expect(host.querySelector('.subscription-provider [role="alert"]')?.textContent).toBe(warning);
  expect(document.activeElement).toBe(refresh);
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector(".subscription-provider")?.textContent).not.toContain(warning);
  expect(host.querySelector(".subscription-window")?.textContent).toContain("5h");
});

it("표시줄과 접근성 이름에서 1% 미만의 잔여량을 소진된 한도와 구분한다", async () => {
  vi.mocked(refreshSubscriptionUsage).mockResolvedValue([{
    provider: "claude", displayName: "Claude", status: "ready", plan: null, detail: null,
    observedAt: start / 1000, reasonCode: null, windows: [
      { ...usageWindow("5h", 120), windowDurationMinutes: 300, usedPercent: 99.75, remainingPercent: 0.25 },
      { ...usageWindow("model-scoped:Fable", 120), usedPercent: 99.2, remainingPercent: 0.8 },
      { ...usageWindow("model-scoped:Opus", 120), usedPercent: 100, remainingPercent: 0 },
    ],
  }]);
  const trigger = await openUsage();
  expect(host.querySelector(".subscription-window")?.textContent).toContain("0.25%");
  expect(Array.from(trigger.querySelectorAll(".strip-quota-value"), el => el.textContent)).toEqual(["<1%", "<1%", "0%"]);
  expect(trigger.getAttribute("aria-label")).toBe("Claude <1% · Fable <1% · Opus 0%");
  expect(trigger.title).toBe(trigger.getAttribute("aria-label"));
});

it("상세 사용률과 잔여율은 소수점 두 자리까지 표시하고 합계 100%를 유지한다", async () => {
  vi.mocked(refreshSubscriptionUsage).mockResolvedValue([{
    provider: "minimax", displayName: "MiniMax", status: "ready", plan: null, detail: null,
    observedAt: start / 1000, reasonCode: null, windows: [
      { ...usageWindow("7d", null), windowDurationMinutes: 10080, usedPercent: 41.5, remainingPercent: 58.5 },
      { ...usageWindow("5h", null), windowDurationMinutes: 300, usedPercent: 99.875, remainingPercent: 0.125 },
    ],
  }]);
  const trigger = await openUsage();
  const percentages = () => [...host.querySelectorAll(".subscription-window strong")].map(el => el.textContent);
  expect(percentages()).toEqual(["41.5% 사용 · 58.5% 남음", "99.87% 사용 · 0.13% 남음"]);
  expect(host.querySelectorAll<HTMLProgressElement>(".subscription-window progress")[1].value).toBe(0.125);
  expect(trigger.title).toBe("MiniMax 59%");
});

it("상태 표시줄은 소진된 보조 한도가 초기화될 때마다 추가 조회 없이 대표 잔여율을 다시 표시한다", async () => {
  const limited = { ...usageWindow("5h", 60), windowDurationMinutes: 300, remainingPercent: 0, usedPercent: 100 };
  const weekly = { ...usageWindow("7d", 86400), windowDurationMinutes: 10080, remainingPercent: 64, usedPercent: 36 };
  vi.mocked(refreshSubscriptionUsage).mockResolvedValue([
    { provider: "codex", displayName: "Codex", status: "ready", plan: null, detail: null,
      observedAt: start / 1000, reasonCode: null, windows: [limited, weekly] },
    { provider: "claude", displayName: "Claude", status: "ready", plan: null, detail: null,
      observedAt: start / 1000, reasonCode: null, windows: [
        { ...usageWindow("5h", 3600), windowDurationMinutes: 300, remainingPercent: 57, usedPercent: 43 },
        { ...limited, id: "7d", label: "7d", windowDurationMinutes: 10080, resetsAt: start / 1000 + 90 },
      ] },
  ]);
  await act(async () => root.render(<SubscriptionUsageIndicator />));
  const strip = host.querySelector<HTMLButtonElement>(".strip-subscription-button")!;
  const values = () => [...strip.querySelectorAll(".strip-quota-value")].map(el => el.textContent);
  act(() => vi.advanceTimersByTime(59_999));
  expect(values()).toEqual(["0%", "0%"]);
  act(() => vi.advanceTimersByTime(1));
  expect(values()).toEqual(["64%", "0%"]);
  expect(strip.getAttribute("aria-label")).toBe("Codex 64% · Claude 0%");
  expect(strip.querySelectorAll(".strip-quota-low")).toHaveLength(1);
  act(() => vi.advanceTimersByTime(30_000));
  expect(values()).toEqual(["64%", "57%"]);
  expect(strip.title).toBe("Codex 64% · Claude 57%");
  expect(strip.querySelector(".strip-quota-low")).toBeNull();
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(1);
});

it("각 한도의 초기화 시각과 남은 시간을 표시하고, 경과 후에는 갱신 전 잔여량을 유지한다", async () => {
  await openUsage();
  const [short, weekly, unknown] = host.querySelectorAll(".subscription-window");
  expect(short.textContent).toContain("2분 남음");
  expect(short.querySelector("time")?.dateTime).toBe(new Date(start + 120_000).toISOString());
  expect(weekly.textContent).toContain("2일 1시간 남음");
  expect(unknown.querySelector("time")).toBeNull();
  expect(unknown.textContent).not.toContain("초기화");
  act(() => vi.advanceTimersByTime(60_000));
  expect(short.textContent).toContain("1분 남음");
  act(() => vi.advanceTimersByTime(60_000));
  expect(short.textContent).toContain("새로고침해 잔여량을 확인하세요");
  expect(short.querySelector("progress")?.value).toBe(10);
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(1);
});

it("상세를 닫으면 카운트다운 타이머를 해제하고 다시 열 때 현재 시각으로 계산한다", async () => {
  const trigger = await openUsage();
  const whileOpen = vi.getTimerCount();
  act(() => trigger.click());
  expect(vi.getTimerCount()).toBe(whileOpen - 1);
  act(() => vi.advanceTimersByTime(90_000));
  act(() => trigger.click());
  expect(host.querySelector(".subscription-window")?.textContent).toContain("1분 남음");
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(1);
});

it("같은 기간의 공급자별 게이지를 잔여량으로 구분해 읽고 언어 변경을 반영한다", async () => {
  vi.mocked(refreshSubscriptionUsage).mockResolvedValue([
    { provider: "claude", displayName: "Claude", status: "ready", plan: null, detail: null, observedAt: null,
      reasonCode: null, windows: [{ ...usageWindow("5h", null), remainingPercent: 10, usedPercent: 90 }] },
    { provider: "codex", displayName: "Codex", status: "ready", plan: null, detail: null, observedAt: null,
      reasonCode: null, windows: [{ ...usageWindow("5h", null), remainingPercent: 80, usedPercent: 20 }] },
  ]);
  await openUsage();
  const bars = [...host.querySelectorAll<HTMLProgressElement>(".subscription-window progress")];
  expect(bars).toHaveLength(2);
  expect(bars.map(bar => bar.value)).toEqual([10, 80]);
  expect(bars.map(bar => bar.getAttribute("aria-label"))).toEqual([
    t("monitor.quota.remainingAria", { provider: "Claude", window: "5h" }),
    t("monitor.quota.remainingAria", { provider: "Codex", window: "5h" }),
  ]);
  expect(bars[0].getAttribute("aria-label")).not.toBe(bars[1].getAttribute("aria-label"));
  act(() => useI18nStore.setState({ language: "en" }));
  expect(bars[0].getAttribute("aria-label")).toBe("Claude · 5h remaining");
  expect(bars[1].getAttribute("aria-label")).toBe("Codex · 5h remaining");
});
