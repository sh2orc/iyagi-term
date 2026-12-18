/**
 * 알림센터 스토어 시험(W1-5): 멱등 dedup·유계·읽음 처리·게이트 규칙.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  interventionKindKey,
  isAwaitingAnswer,
  maybeDesktopNotify,
  oldestAwaitingSession,
  selectUnreadCount,
  useNotificationStore,
} from "./notificationStore";

import type { NotificationItem } from "./notificationStore";

function item(id: string, patch: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id,
    kind: "intervention" as const,
    title: `알림 ${id}`,
    detail: null,
    at: "2026-09-08T00:00:00.000Z",
    sessionId: null,
    acknowledged: false,
    ...patch,
  };
}

describe("notificationStore — 유계·멱등·읽음", () => {
  beforeEach(() => {
    useNotificationStore.getState().clear();
  });

  it("같은 id는 두 번 쌓이지 않는다(hook 재시도 멱등)", () => {
    expect(useNotificationStore.getState().push(item("r-1"))).toBe(true);
    expect(useNotificationStore.getState().push(item("r-1"))).toBe(false);
    expect(useNotificationStore.getState().items).toHaveLength(1);
  });

  it("최신이 앞이고 100개로 유계된다", () => {
    for (let i = 0; i < 120; i++) useNotificationStore.getState().push(item(`r-${i}`));
    const items = useNotificationStore.getState().items;
    expect(items).toHaveLength(100);
    expect(items[0].id).toBe("r-119");
  });

  it.each(["permission", "question"])("목록이 차도 아직 방문하지 않은 %s 요청으로 이동할 수 있다", (interventionKind) => {
    const store = useNotificationStore.getState();
    store.push(item("request", { sessionId: "s", interventionKind, awaitingVisit: true }));
    store.acknowledgeAll();
    for (let i = 0; i < 100; i++) store.push(item(String(i), { kind: "schedule" }));
    const { items } = useNotificationStore.getState();
    expect(items).toHaveLength(100);
    expect(items[0].id).toBe("99");
    expect(items[98].id).toBe("1");
    expect(oldestAwaitingSession(items, () => true)).toBe("s");
    store.visitSessions(["s"]);
    store.push(item("next"));
    expect(useNotificationStore.getState().items.some(entry => entry.id === "request")).toBe(false);
  });

  it("터미널을 방문한 뒤에도 답변 대기 상태는 실제 답변이 올 때까지 유지한다", () => {
    const store = useNotificationStore.getState();
    store.push(item("auth", { sessionId: "s", interventionKind: "auth", awaitingVisit: true, awaitingAnswer: true }));
    store.visitSessions(["s"]);
    for (let i = 0; i < 100; i++) store.push(item(String(i)));
    expect(isAwaitingAnswer("s")).toBe(true);
    store.answered("s");
    store.push(item("next"));
    expect(useNotificationStore.getState().items.some(entry => entry.id === "auth")).toBe(false);
  });

  it("모두 답변 대기 중이면 가장 오래된 요청을 비우고 최신 100개만 남긴다", () => {
    const store = useNotificationStore.getState();
    for (let i = 0; i <= 100; i++) store.push(item(String(i), { sessionId: String(i), awaitingAnswer: true }));
    const { items } = useNotificationStore.getState();
    expect(items).toHaveLength(100);
    expect(items[0].id).toBe("100");
    expect(items[99].id).toBe("1");
  });

  it("읽음 처리와 미읽음 카운트", () => {
    useNotificationStore.getState().push(item("a"));
    useNotificationStore.getState().push(item("b"));
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(2);
    useNotificationStore.getState().acknowledge("a");
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(1);
    useNotificationStore.getState().acknowledgeAll();
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0);
  });

  it("벨을 열어 읽어도 탭 배지(awaitingVisit)는 남고, 그 세션의 탭에 와야 꺼진다", () => {
    const store = useNotificationStore.getState();
    store.push(item("a", { sessionId: "s-1", awaitingVisit: true }));
    store.push(item("b", { sessionId: "s-2", awaitingVisit: true }));
    store.setPanelOpen(true);
    store.setPanelOpen(false);
    const after = (id: string) => useNotificationStore.getState().items.find((entry) => entry.id === id);
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0);
    expect([after("a")?.awaitingVisit, after("b")?.awaitingVisit]).toEqual([true, true]);

    const before = useNotificationStore.getState().items;
    store.visitSessions(["s-9", undefined]);
    expect(useNotificationStore.getState().items).toBe(before); // 바뀐 것이 없으면 다시 그리지 않는다
    store.visitSessions(["s-1", undefined]);
    expect([after("a")?.awaitingVisit, after("b")?.awaitingVisit]).toEqual([false, true]);
  });

  it("확인이 필요한 다음 터미널은 와 보지 않은 요청 가운데 가장 오래된 것 — 닫힌 터미널·다른 종류는 건너뛴다", () => {
    const items = [ // 최신이 앞
      item("newest", { sessionId: "s-new", awaitingVisit: true }),
      item("visited", { sessionId: "s-visited", awaitingVisit: false }),
      item("other-kind", { kind: "automation", sessionId: "s-auto", awaitingVisit: true }),
      item("closed", { sessionId: "s-closed", awaitingVisit: true }),
      item("oldest", { sessionId: "s-old", awaitingVisit: true }),
      item("no-session", { sessionId: null, awaitingVisit: true }),
    ];
    const open = (id: string) => id !== "s-closed";
    expect(oldestAwaitingSession(items, open)).toBe("s-old");
    expect(oldestAwaitingSession(items.filter((entry) => entry.id !== "oldest"), open)).toBe("s-new");
    expect(oldestAwaitingSession(items.slice(1, 3), open)).toBeNull();
  });
});

describe("개입 종류 라벨 키", () => {
  it("enum 값이 그대로 키로 매핑된다", () => {
    expect(interventionKindKey("permission")).toBe("notifications.kind.permission");
    expect(interventionKindKey("question")).toBe("notifications.kind.question");
    expect(interventionKindKey("stop")).toBe("notifications.kind.stop");
    expect(interventionKindKey("whatever")).toBe("notifications.kind.notification");
  });
});

describe("maybeDesktopNotify — 비포커스+권한 게이트(§2.1)", () => {
  it.each(["throw", "reject"])("잠금 요청 실패(%s) 시 표시 실패는 재시도하고 성공한 ID만 중복을 막는다", async mode => {
    const request = vi.fn(() => {
      const error = new Error("locks unavailable");
      if (mode === "throw") throw error;
      return Promise.reject(error);
    });
    let saved: string | null = null;
    const show = vi.fn().mockImplementationOnce(() => { throw new Error("display failed"); });
    const doc = { hidden: true };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", { locks: { request } });
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", {
      getItem: () => saved,
      setItem: (_key: string, value: string) => { saved = value; },
    });
    vi.stubGlobal("Notification", Object.assign(show, { permission: "granted" }));
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    try {
      maybeDesktopNotify("title", "body", "event-1");
      await settle();
      expect(show).toHaveBeenCalledOnce();
      expect(saved).toBeNull();

      maybeDesktopNotify("title", "body", "event-1");
      maybeDesktopNotify("title", "body", "event-1");
      await settle();
      expect(show).toHaveBeenCalledTimes(2);
      expect(show).toHaveBeenLastCalledWith("title", { body: "body", silent: true, tag: "event-1" });
      expect(saved).toBe(JSON.stringify(["event-1"]));

      maybeDesktopNotify("title", "body", "event-2");
      doc.hidden = false;
      await settle();
      expect(show).toHaveBeenCalledTimes(2);
      expect(saved).toBe(JSON.stringify(["event-1"]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("저장소가 차단되고 잠금이 동시에 거절돼도 같은 ID는 성공할 때까지만 시도한다", async () => {
    const pending: Array<() => void> = [];
    const request = () => new Promise<void>((_, reject) => {
      pending.push(() => reject(new Error("locks unavailable")));
    });
    const show = vi.fn().mockImplementationOnce(() => { throw new Error("display failed"); });
    vi.stubGlobal("document", { hidden: true });
    vi.stubGlobal("navigator", { locks: { request } });
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", undefined);
    vi.stubGlobal("Notification", Object.assign(show, { permission: "granted" }));
    try {
      for (let i = 0; i < 5; i++) maybeDesktopNotify("title", "body", "concurrent");
      expect(pending).toHaveLength(5);
      pending.splice(0).forEach(reject => reject());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(show).toHaveBeenCalledTimes(2); // 첫 실패와 다음 성공

      maybeDesktopNotify("title", "body", "concurrent");
      maybeDesktopNotify("title", "body", "other");
      pending.splice(0).forEach(reject => reject());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(show).toHaveBeenCalledTimes(3);
      expect(show).toHaveBeenLastCalledWith("title", { body: "body", silent: true, tag: "other" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("권한이 없으면 조용히 건너뛴다", () => {
    const ctor = vi.fn();
    (globalThis as { Notification?: unknown }).Notification = Object.assign(ctor, {
      permission: "denied",
    }) as never;
    expect(() => maybeDesktopNotify("t", "b")).not.toThrow();
    expect(ctor).not.toHaveBeenCalled();
  });

  it("창이 보이면(visible) 데스크톱 알림을 치지 않는다", () => {
    const ctor = vi.fn();
    (globalThis as { Notification?: unknown }).Notification = Object.assign(ctor, {
      permission: "granted",
    }) as never;
    vi.stubGlobal("document", { hidden: false });
    maybeDesktopNotify("t", "b");
    expect(ctor).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("알림 패널 열림 — 벨과 메뉴 막대가 함께 쓴다(04-ui §3-2)", () => {
  beforeEach(() => {
    useNotificationStore.getState().clear();
    useNotificationStore.setState({ panelOpen: false });
  });

  it("열면 모두 읽음 처리하고, 닫아도 항목은 그대로다", () => {
    useNotificationStore.getState().push(item("a"));
    useNotificationStore.getState().setPanelOpen(true);
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0);
    useNotificationStore.getState().setPanelOpen(false);
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(useNotificationStore.getState().items).toHaveLength(1);
  });

  it("열 때만 데스크톱 알림 권한을 묻는다(이미 열려 있으면 다시 묻지 않는다)", () => {
    const requestPermission = vi.fn(async () => "granted");
    (globalThis as { Notification?: unknown }).Notification = Object.assign(vi.fn(), {
      permission: "default",
      requestPermission,
    }) as never;
    useNotificationStore.getState().setPanelOpen(true);
    useNotificationStore.getState().setPanelOpen(true);
    expect(requestPermission).toHaveBeenCalledOnce();
    useNotificationStore.getState().setPanelOpen(false);
    expect(requestPermission).toHaveBeenCalledOnce();
    delete (globalThis as { Notification?: unknown }).Notification;
  });
});
