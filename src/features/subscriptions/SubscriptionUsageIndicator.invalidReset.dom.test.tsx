import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { tauriIpcAdapter } from "../bridge/ipc";
import { SubscriptionUsageIndicator } from "./SubscriptionUsageIndicator";

vi.mock("../bridge/ipc", () => ({ isTauri: () => true, tauriIpcAdapter: { invoke: vi.fn() } }));

it("Claude 관측 시각이 Date 범위를 벗어나도 상세를 열고 새로고침으로 관측 시각을 복구한다", async () => {
  const usage = (observedAt: number) => [{
    provider: "claude", displayName: "Claude", status: "ready", observedAt,
    windows: [{ id: "five_hour", label: "5h", windowDurationMinutes: 300,
      usedPercent: 25, remainingPercent: 75, resetsAt: 2_000_000_000, used: null, limit: null }],
  }];
  vi.mocked(tauriIpcAdapter.invoke)
    .mockResolvedValueOnce(usage(Number.MAX_SAFE_INTEGER))
    .mockResolvedValueOnce(usage(1_999_999_000));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SubscriptionUsageIndicator />));
    await act(async () => host.querySelector<HTMLButtonElement>(".strip-subscription-button")!.click());
    const updated = () => host.querySelector(".subscription-provider > small");
    expect(host.querySelector(".subscription-window")?.textContent).toContain("75%");
    expect(host.querySelector("time")?.dateTime).toBe(new Date(2_000_000_000_000).toISOString());
    expect(updated()).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".subscription-popover button")!.click());
    expect(updated()?.textContent).toBeTruthy();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("초기화 시각이 잘못돼도 잔여량을 표시하고 새로고침으로 시각을 복구한다", async () => {
  const usage = (resetsAt: number) => [{
    provider: "codex", displayName: "Codex", status: "ready", observedAt: null,
    windows: [{ id: "weekly", label: "7d", windowDurationMinutes: 10080,
      usedPercent: 25, remainingPercent: 75, resetsAt, used: null, limit: null }],
  }];
  const valid = 2_000_000_000;
  vi.mocked(tauriIpcAdapter.invoke)
    .mockResolvedValueOnce(usage(Number.MAX_SAFE_INTEGER))
    .mockResolvedValueOnce(usage(valid));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SubscriptionUsageIndicator />));
    await act(async () => host.querySelector<HTMLButtonElement>(".strip-subscription-button")!.click());
    expect(host.querySelector(".subscription-window")?.textContent).toContain("75%");
    expect(host.querySelector("time")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".subscription-popover button")!.click());
    expect(host.querySelector("time")?.dateTime).toBe(new Date(valid * 1000).toISOString());
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
