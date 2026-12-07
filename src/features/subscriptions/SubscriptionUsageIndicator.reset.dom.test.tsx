import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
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
