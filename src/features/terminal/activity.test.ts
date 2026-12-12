import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_IDLE_MS,
  activitySessionKey,
  clearTerminalActivity,
  markTerminalActivity,
  recordSessionOutput,
  sessionLastOutputAt,
  sessionOutputRevision,
  setVisibleOutputSessions,
  useTerminalActivity,
} from "./activity";
import { isAutomationDraftStale } from "../automation/draftFreshness";

describe("terminal activity", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }));
  afterEach(() => {
    const activity = useTerminalActivity.getState();
    for (const id of new Set([...activity.sessions, ...activity.unread])) clearTerminalActivity(id);
    setVisibleOutputSessions([]);
    vi.useRealTimers();
  });
  it("goes idle after three seconds and renews only for new activity", () => {
    expect(useTerminalActivity.getState().sessions.size).toBe(0);
    markTerminalActivity("a");
    vi.advanceTimersByTime(2000);
    const snapshot = useTerminalActivity.getState();
    markTerminalActivity("a");
    expect(useTerminalActivity.getState()).toBe(snapshot);
    vi.advanceTimersByTime(2000);
    expect(useTerminalActivity.getState().sessions.has("a")).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(useTerminalActivity.getState().sessions.has("a")).toBe(false);
  });
  it("clears exited sessions immediately without affecting other tabs", () => {
    markTerminalActivity("a"); markTerminalActivity("b");
    clearTerminalActivity("a");
    expect([...useTerminalActivity.getState().sessions]).toEqual(["b"]);
    vi.advanceTimersByTime(ACTIVITY_IDLE_MS);
    expect(useTerminalActivity.getState().sessions.size).toBe(0);
  });
});

describe("마지막 출력 시각(경과 배지용)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }));
  afterEach(() => {
    const activity = useTerminalActivity.getState();
    for (const id of new Set([...activity.sessions, ...activity.unread])) clearTerminalActivity(id);
    setVisibleOutputSessions([]);
    vi.useRealTimers();
  });

  it("isolates output and cleanup for the same session ID on different hosts", () => {
    recordSessionOutput("shared", "local");
    const localRevision = sessionOutputRevision("shared", "local");
    const draftCreatedAt = Date.now();
    vi.advanceTimersByTime(1);
    recordSessionOutput("shared", "remote");
    expect(isAutomationDraftStale("shared", draftCreatedAt, undefined, "remote")).toBe(true);
    expect(isAutomationDraftStale("shared", draftCreatedAt, undefined, "local")).toBe(false);
    expect(sessionOutputRevision("shared", "local")).toBe(localRevision);
    expect(sessionOutputRevision("shared", "remote")).not.toBe(localRevision);
    expect(sessionLastOutputAt("shared", "remote")).toBeGreaterThan(sessionLastOutputAt("shared", "local")!);
    setVisibleOutputSessions([activitySessionKey("remote", "shared")]);
    expect(useTerminalActivity.getState().unread.has("shared")).toBe(true);
    expect(useTerminalActivity.getState().unread.has(activitySessionKey("remote", "shared"))).toBe(false);
    clearTerminalActivity(activitySessionKey("remote", "shared"));
    expect(sessionOutputRevision("shared", "local")).toBe(localRevision);
    expect(sessionOutputRevision("shared", "remote")).toBe(0);
  });

  it("keeps host and session boundaries distinct when IDs contain colons", () => {
    const localKey = activitySessionKey("local", "remote:shared");
    const remoteKey = activitySessionKey("remote", "shared");
    const firstRemoteKey = activitySessionKey("alpha:beta", "session");
    const secondRemoteKey = activitySessionKey("alpha", "beta:session");
    expect(localKey).not.toBe(remoteKey);
    expect(firstRemoteKey).not.toBe(secondRemoteKey);
    const escapedLocalKey = activitySessionKey("local", remoteKey);
    expect(escapedLocalKey).not.toBe(remoteKey);
    recordSessionOutput("remote:shared", "local");
    const localRevision = sessionOutputRevision("remote:shared", "local");
    recordSessionOutput("shared", "remote");
    recordSessionOutput(remoteKey, "local");
    const escapedLocalRevision = sessionOutputRevision(remoteKey, "local");
    markTerminalActivity(remoteKey);
    markTerminalActivity(escapedLocalKey);
    expect(sessionOutputRevision("remote:shared", "local")).toBe(localRevision);
    setVisibleOutputSessions([remoteKey]);
    expect(useTerminalActivity.getState().unread.has(localKey)).toBe(true);
    expect(useTerminalActivity.getState().unread.has(remoteKey)).toBe(false);
    clearTerminalActivity(remoteKey);
    expect(sessionOutputRevision("remote:shared", "local")).toBe(localRevision);
    expect(sessionOutputRevision(remoteKey, "local")).toBe(escapedLocalRevision);
    expect(useTerminalActivity.getState().sessions.has(escapedLocalKey)).toBe(true);
  });

  it("idle 전환으로 지워지지 않고 세션 종료 때 지워진다", () => {
    recordSessionOutput("a");
    const at = sessionLastOutputAt("a");
    expect(at).not.toBeNull();
    vi.advanceTimersByTime(ACTIVITY_IDLE_MS * 10);
    // 3초 idle 창은 활동 점만 끈다 — 경과 배지의 시각은 남는다.
    expect(sessionLastOutputAt("a")).toBe(at);
    clearTerminalActivity("a");
    expect(sessionLastOutputAt("a")).toBeNull();
  });

  it("활동 점이 3초 idle로 꺼져도 마지막 출력 시각은 남는다", () => {
    markTerminalActivity("a");
    recordSessionOutput("a");
    const at = sessionLastOutputAt("a");
    vi.advanceTimersByTime(ACTIVITY_IDLE_MS + 1);
    // 활동 점(3초 창)만 꺼진다 — 경과 배지의 시각은 세션이 끝날 때까지 남아야 한다.
    expect(useTerminalActivity.getState().sessions.has("a")).toBe(false);
    expect(sessionLastOutputAt("a")).toBe(at);
    clearTerminalActivity("a");
    expect(sessionLastOutputAt("a")).toBeNull();
  });

  it("출력이 다시 오면 시각을 갱신한다", () => {
    recordSessionOutput("a");
    const first = sessionLastOutputAt("a");
    vi.advanceTimersByTime(1000);
    recordSessionOutput("a");
    expect(sessionLastOutputAt("a")!).toBeGreaterThan(first!);
  });

  it("기록 없는 세션은 null — 배지를 띄우지 않는 근거", () => {
    expect(sessionLastOutputAt("unknown")).toBeNull();
  });

  it("보이는 세션도 닫으면 출력과 revision을 정리하고 재연결 때 이전 revision을 재사용하지 않는다", () => {
    setVisibleOutputSessions(["a"]);
    markTerminalActivity("a");
    recordSessionOutput("a");
    const first = sessionOutputRevision("a");
    expect(first).toBeGreaterThan(0);
    expect(useTerminalActivity.getState().unread.has("a")).toBe(false);
    clearTerminalActivity("a");
    expect(sessionLastOutputAt("a")).toBeNull();
    expect(sessionOutputRevision("a")).toBe(0);
    expect(useTerminalActivity.getState().sessions.has("a")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    recordSessionOutput("a");
    expect(sessionOutputRevision("a")).toBeGreaterThan(first);
    clearTerminalActivity("a");
  });
});


describe("미확인 출력", () => {
  afterEach(() => {
    clearTerminalActivity("a");
    setVisibleOutputSessions([]);
  });

  it("보이는 세션은 바로 읽고, 숨은 세션만 한 번 미확인으로 바꾼다", () => {
    recordSessionOutput("a");
    expect(useTerminalActivity.getState().unread.has("a")).toBe(true);
    const unread = useTerminalActivity.getState();
    recordSessionOutput("a");
    expect(useTerminalActivity.getState()).toBe(unread);

    setVisibleOutputSessions(["a"]);
    expect(useTerminalActivity.getState().unread.has("a")).toBe(false);
    recordSessionOutput("a");
    expect(useTerminalActivity.getState().unread.has("a")).toBe(false);

    setVisibleOutputSessions([]);
    recordSessionOutput("a");
    expect(useTerminalActivity.getState().unread.has("a")).toBe(true);
  });
});
