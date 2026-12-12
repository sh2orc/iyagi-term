import { expect, it, vi } from "vitest";
import { ACTIVITY_IDLE_MS, clearTerminalActivity, markTerminalActivity, useTerminalActivity } from "./activity";

it("expires each terminal's activity even if the wall clock moves backward", () => {
  vi.useFakeTimers();
  const initialWallTime = Date.now();
  let monotonicTime = 0;
  let wallOffset = 0;
  vi.stubGlobal("performance", { now: () => monotonicTime });
  const wallClock = vi.spyOn(Date, "now").mockImplementation(() => initialWallTime + monotonicTime + wallOffset);
  try {
    markTerminalActivity("clock-a");
    markTerminalActivity("clock-b");
    monotonicTime = 1_000;
    vi.advanceTimersByTime(1_000);
    wallOffset -= 60 * 60_000;
    markTerminalActivity("clock-b");

    monotonicTime = ACTIVITY_IDLE_MS;
    vi.advanceTimersByTime(ACTIVITY_IDLE_MS - 1_000);
    expect(useTerminalActivity.getState().sessions.has("clock-a")).toBe(false);
    expect(useTerminalActivity.getState().sessions.has("clock-b")).toBe(true);
    monotonicTime = ACTIVITY_IDLE_MS + 1_000;
    vi.advanceTimersByTime(1_000);
    expect(useTerminalActivity.getState().sessions.has("clock-b")).toBe(false);
  } finally {
    clearTerminalActivity("clock-a");
    clearTerminalActivity("clock-b");
    wallClock.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
