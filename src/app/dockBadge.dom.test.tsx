import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotificationStore, type NotificationItem } from "../features/notifications/notificationStore";
import { useWorkbenchStore } from "../store/workbenchStore";
import { BADGE_SETTLE_MS, startDockBadgeSync, waitingTerminalCount } from "./dockBadge";

const request = (id: string, sessionId: string | null, extra: Partial<NotificationItem> = {}): NotificationItem => ({
  id, kind: "intervention", interventionKind: "permission", title: id, sessionId, acknowledged: false, ...extra,
} as NotificationItem);

describe("waitingTerminalCount", () => {
  it("탭 배지가 붙은 요청과 자리를 비운 동안 온 요청의 열린 터미널을 한 번씩 센다", () => {
    const items = [
      request("a1", "s1", { awaitingVisit: true }),
      request("a2", "s1", { awaitingVisit: true }),
      request("b", "s2", { awaitingVisit: false }),
      request("c", "s3", { awaitingVisit: true }),
      request("gone", "closed", { awaitingVisit: true }),
      request("nosession", null, { awaitingVisit: true }),
      { ...request("mission", "s4", { awaitingVisit: true }), kind: "mission" } as NotificationItem,
    ];
    const open = new Set(["s1", "s2", "s3", "s4"]);
    expect(waitingTerminalCount(items, open, new Set())).toBe(2);
    expect(waitingTerminalCount(items, open, new Set(["s2"]))).toBe(3);
    expect(waitingTerminalCount([], open, new Set(["s2"]))).toBe(0);
  });
});

describe("startDockBadgeSync", () => {
  const initialPanes = useWorkbenchStore.getState().panes;
  let away = false;
  let setBadge: ReturnType<typeof vi.fn>;
  let stop: () => void;
  // 배지는 바뀐 뒤 조용해질 때 그린다(깜빡임 방지) — 그 시간을 보내고 비동기 호출을 흘린다.
  const flush = () => act(async () => {
    vi.advanceTimersByTime(BADGE_SETTLE_MS);
    await Promise.resolve();
    await Promise.resolve();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useNotificationStore.setState({ items: [] });
    useWorkbenchStore.setState({ panes: {
      l1: { sessionId: "s1" }, l2: { sessionId: "s2" },
    } as unknown as ReturnType<typeof useWorkbenchStore.getState>["panes"] });
    away = false;
    setBadge = vi.fn();
    stop = startDockBadgeSync(setBadge, () => away);
  });

  afterEach(() => {
    stop();
    useNotificationStore.setState({ items: [] });
    useWorkbenchStore.setState({ panes: initialPanes });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("기다리는 터미널 수를 배지로 보이고, 그 탭에 가거나 터미널이 닫히면 줄이며, 0이면 배지를 지운다", async () => {
    useNotificationStore.getState().push(request("p1", "s1", { awaitingVisit: true }));
    await flush();
    useNotificationStore.getState().push(request("p2", "s2", { awaitingVisit: true }));
    await flush();
    expect(setBadge.mock.calls).toEqual([[1], [2]]);
    // 같은 터미널의 두 번째 요청은 숫자를 늘리지 않는다.
    useNotificationStore.getState().push(request("p3", "s2", { awaitingVisit: true }));
    await flush();
    expect(setBadge).toHaveBeenCalledTimes(2);
    useNotificationStore.getState().visitSessions(["s1"]);
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(1);
    useWorkbenchStore.setState({ panes: { l1: { sessionId: "s1" } } as unknown as ReturnType<typeof useWorkbenchStore.getState>["panes"] });
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(undefined);
  });

  it("자리를 비운 동안 보고 있던 탭에 온 요청도 세고, 창으로 돌아오면 지운다", async () => {
    away = true;
    // 보고 있던 탭의 요청은 탭 배지가 곧바로 꺼진다(TabItem이 visitSessions를 부른다).
    useNotificationStore.getState().push(request("q1", "s1", { awaitingVisit: true }));
    useNotificationStore.getState().visitSessions(["s1"]);
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(1);
    // 창에 있는 동안 온 요청은 탭 배지 기준만 따른다 — 돌아오기 전 이벤트는 무시한다.
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(1);
    away = false;
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(undefined);
    useNotificationStore.getState().push(request("q2", "s1", { awaitingVisit: true }));
    useNotificationStore.getState().visitSessions(["s1"]);
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(undefined);
    expect(setBadge).toHaveBeenCalledTimes(2);
  });

  it("보고 있는 탭에 온 요청은 탭 배지가 곧 꺼지므로 Dock 배지를 깜빡이지 않는다", async () => {
    useNotificationStore.getState().push(request("v1", "s1", { awaitingVisit: true }));
    act(() => vi.advanceTimersByTime(BADGE_SETTLE_MS / 2));
    useNotificationStore.getState().visitSessions(["s1"]);
    await flush();
    expect(setBadge).not.toHaveBeenCalled();
  });

  it("일하는 AI pane들의 제목 프레임이 300 ms보다 자주 와도 배지를 그린다 — 예전에는 바뀔 때마다 다시 미뤄 영영 그리지 않았다", async () => {
    useNotificationStore.getState().push(request("busy", "s1", { awaitingVisit: true }));
    // 스피너 프레임 하나하나가 pane 메타를 바꾼다(제목) — 다섯 pane이면 약 200 ms마다.
    for (let frame = 0; frame < 10; frame++) {
      await act(async () => {
        vi.advanceTimersByTime(200);
        useWorkbenchStore.setState((state) => ({ panes: { ...state.panes } }));
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(setBadge.mock.calls).toEqual([[1]]);
  });

  it.each([false, true])("Dock 배지 지우기 실패 후 추가 활동이 없어도 한 번만 재시도한다 (재시도 실패=%s)", async failAgain => {
    useNotificationStore.getState().push(request("p1", "s1", { awaitingVisit: true }));
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS);
    setBadge.mockRejectedValueOnce(new Error("temporarily unavailable"));
    if (failAgain) setBadge.mockRejectedValueOnce(new Error("still unavailable"));
    useNotificationStore.getState().visitSessions(["s1"]);
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS * 5);
    expect(setBadge.mock.calls).toEqual([[1], [undefined], [undefined]]);
  });

  it("Dock 배지 지우기 실패 뒤 새 요청이 오면 이전 지우기를 재시도하지 않는다", async () => {
    useNotificationStore.getState().push(request("p1", "s1", { awaitingVisit: true }));
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS);
    setBadge.mockRejectedValueOnce(new Error("temporarily unavailable"));
    useNotificationStore.getState().visitSessions(["s1"]);
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS);
    useNotificationStore.getState().push(request("p2", "s2", { awaitingVisit: true }));
    await vi.advanceTimersByTimeAsync(BADGE_SETTLE_MS * 3);
    expect(setBadge.mock.calls).toEqual([[1], [undefined], [1]]);
  });

  it("배지를 그리지 못해도(미지원 플랫폼) 앱은 그대로이고, 멈추면 배지를 지운다", async () => {
    setBadge.mockRejectedValue(new Error("unsupported"));
    useNotificationStore.getState().push(request("r1", "s1", { awaitingVisit: true }));
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(1);
    setBadge.mockReset();
    stop();
    await flush();
    expect(setBadge).toHaveBeenLastCalledWith(undefined);
    stop = () => {};
  });
});
