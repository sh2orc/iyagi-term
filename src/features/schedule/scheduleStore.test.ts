/**
 * 예약 명령 스토어·동기화: refresh 흡수(구 데몬), schedule.fired 이벤트가
 * 목록 갱신 + 토스트 + 알림 센터 항목으로 이어지는지.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent, ScheduleListPage } from "../daemon/client";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import { startScheduleSync, useScheduleStore } from "./scheduleStore";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { t } from "../../i18n";

function command(overrides: Partial<ScheduledCommand> = {}): ScheduledCommand {
  return {
    schedule_id: "sch-1",
    session_id: "sess-1",
    command: "cargo test",
    fire_at_ms: 1_800_000_000_000,
    status: "pending",
    attempts: 0,
    created_at_ms: 1_700_000_000_000,
    fired_at_ms: null,
    reason_code: null,
    ...overrides,
  };
}

/** events.subscribe(+선택 scheduleList)만 있는 최소 클라이언트(시험 주입). */
function stubClient(events: {
  subscribe(listener: (event: DaemonEvent) => void): { dispose(): void };
  scheduleList?: () => Promise<ScheduledCommand[]>;
}) {
  return {
    events: { subscribe: events.subscribe },
    scheduleList: events.scheduleList ?? (() => Promise.resolve([])),
  } as unknown as Parameters<typeof startScheduleSync>[0];
}

function listenerCollector(): {
  client: Parameters<typeof startScheduleSync>[0];
  emit(event: DaemonEvent): void;
  disposed: () => boolean;
} {
  let listener: ((event: DaemonEvent) => void) | null = null;
  let disposed = false;
  const client = stubClient({
    subscribe(l) {
      listener = l;
      return { dispose: () => (disposed = true) };
    },
    scheduleList: () => Promise.resolve([]),
  });
  return {
    client,
    emit: (event) => listener?.(event),
    disposed: () => disposed,
  };
}

function firedEvent(outcome: "fired" | "failed" | "skipped", reason?: string): DaemonEvent {
  return {
    kind: "schedule.fired",
    payload: {
      schedule_id: "sch-1",
      session_id: "sess-1",
      outcome,
      reason_code: reason ?? null,
      command: "cargo test",
      fired_at_ms: 1_800_000_000_000,
    },
  } as DaemonEvent;
}

afterEach(() => {
  useScheduleStore.setState({ items: [], loaded: false, loadError: false, paginationSupported: false, pageCursor: "", nextCursor: null, previousCursors: [], pageLoading: false });
  useNotificationStore.setState({ items: [], panelOpen: false });
  useWorkbenchStore.setState({ toast: null });
  resetTransportFeedForTests();
  vi.restoreAllMocks();
});

describe("useScheduleStore.refresh", () => {
  it("성공하면 목록을 채운다", async () => {
    const items = [command({ schedule_id: "sch-2" })];
    await useScheduleStore.getState().refresh(stubClient({
      subscribe: () => ({ dispose: () => undefined }),
      scheduleList: () => Promise.resolve(items),
    }));
    expect(useScheduleStore.getState().items).toEqual(items);
    expect(useScheduleStore.getState().loaded).toBe(true);
    expect(useScheduleStore.getState().loadError).toBe(false);
  });

  it("동일한 목록은 재사용하고 시도 횟수만 바뀌어도 반영한다", async () => {
    const previous = [command()];
    useScheduleStore.setState({ items: previous });
    let attempts = 0;
    const { refresh } = useScheduleStore.getState();
    const client = { scheduleList: async () => [command({ attempts })] };
    await refresh(client);
    expect(useScheduleStore.getState().items).toBe(previous);
    attempts = 1;
    await refresh(client);
    expect(useScheduleStore.getState().items[0].attempts).toBe(1);
    expect(previous[0].attempts).toBe(0);
  });

  it("조회에 실패하면 기존 예약을 보존하고 오류 상태를 알린다", async () => {
    const previous = [command()];
    useScheduleStore.setState({ items: previous });
    await useScheduleStore.getState().refresh(stubClient({
      subscribe: () => ({ dispose: () => undefined }),
      scheduleList: () => Promise.reject(new Error("INVALID_ARGUMENT")),
    }));
    expect(useScheduleStore.getState().items).toEqual(previous);
    expect(useScheduleStore.getState().loaded).toBe(true);
    expect(useScheduleStore.getState().loadError).toBe(true);
  });

  it("나중 조회가 먼저 끝났다면 늦게 돌아온 예전 결과가 덮어쓰지 않는다", async () => {
    let finishOld!: (items: ScheduledCommand[]) => void;
    const oldClient = stubClient({
      subscribe: () => ({ dispose: () => undefined }),
      scheduleList: () => new Promise(resolve => { finishOld = resolve; }),
    });
    const newer = [command({ schedule_id: "new", status: "cancelled" })];
    const newClient = stubClient({
      subscribe: () => ({ dispose: () => undefined }),
      scheduleList: () => Promise.resolve(newer),
    });
    const oldRequest = useScheduleStore.getState().refresh(oldClient);
    await useScheduleStore.getState().refresh(newClient);
    finishOld([command()]);
    await oldRequest;
    expect(useScheduleStore.getState().items).toEqual(newer);
    expect(useScheduleStore.getState().loadError).toBe(false);
  });
});

describe("예약 페이지 이동", () => {
  it("다음 페이지를 읽는 동안의 주기·이벤트 조회는 이동 뒤 새 페이지에서 한 번만 수행한다", async () => {
    let finishNext!: (page: ScheduleListPage) => void;
    let nextCalls = 0;
    const client = {
      scheduleList: vi.fn(),
      scheduleListPage: vi.fn((params?: { cursor?: string | null }): Promise<ScheduleListPage> => {
        if (params?.cursor !== "next") return Promise.resolve({
          items: [command({ schedule_id: "first" })], nextCursor: "next", paginationSupported: true,
        });
        nextCalls += 1;
        return nextCalls === 1 ? new Promise(resolve => { finishNext = resolve; }) : Promise.resolve({
          items: [command({ schedule_id: "second-updated" })], nextCursor: null, paginationSupported: true,
        });
      }),
    };
    const store = useScheduleStore.getState();
    await store.firstPage(client);
    const moving = store.nextPage(client);
    const poll = store.refresh(client);
    const event = store.refresh(client);
    expect(client.scheduleListPage.mock.calls.map(([params]) => params?.cursor)).toEqual(["", "next"]);

    finishNext({ items: [command({ schedule_id: "second" })], nextCursor: null, paginationSupported: true });
    await Promise.all([moving, poll, event]);
    expect(client.scheduleListPage.mock.calls.map(([params]) => params?.cursor)).toEqual(["", "next", "next"]);
    expect(useScheduleStore.getState()).toMatchObject({
      items: [{ schedule_id: "second-updated" }], pageCursor: "next", previousCursors: [""], pageLoading: false,
    });
  });

  it("대체된 페이지 이동이 늦게 끝나도 대기 중인 조회는 최신 페이지에서 계속된다", async () => {
    let finishOld!: (page: ScheduleListPage) => void;
    const client = {
      scheduleList: vi.fn(),
      scheduleListPage: vi.fn((params?: { cursor?: string | null }): Promise<ScheduleListPage> =>
        params?.cursor === "next" ? new Promise(resolve => { finishOld = resolve; }) : Promise.resolve({
          items: [command({ schedule_id: "first" })], nextCursor: "next", paginationSupported: true,
        })),
    };
    const store = useScheduleStore.getState();
    await store.firstPage(client);
    const oldMove = store.nextPage(client);
    const queued = store.refresh(client);
    await store.firstPage(client);
    await queued;
    expect(client.scheduleListPage.mock.calls.map(([params]) => params?.cursor)).toEqual(["", "next", "", ""]);
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first" }], pageCursor: "" });
    finishOld({ items: [command({ schedule_id: "old" })], nextCursor: null, paginationSupported: true });
    await oldMove;
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first" }], pageCursor: "" });
  });

  it("이동 뒤 조회가 진행 중일 때 새 이동이 시작돼도 그 뒤의 변화는 새 페이지에서 조회한다", async () => {
    let finishNext!: (page: ScheduleListPage) => void;
    let finishOldRefresh!: (page: ScheduleListPage) => void;
    let finishFirst!: (page: ScheduleListPage) => void;
    let firstCalls = 0;
    let nextCalls = 0;
    const page = (id: string, nextCursor: string | null): ScheduleListPage => ({
      items: [command({ schedule_id: id })], nextCursor, paginationSupported: true,
    });
    const client = {
      scheduleList: vi.fn(),
      scheduleListPage: vi.fn((params?: { cursor?: string | null }): Promise<ScheduleListPage> => {
        if (params?.cursor === "next") {
          nextCalls += 1;
          return nextCalls === 1
            ? new Promise(resolve => { finishNext = resolve; })
            : new Promise(resolve => { finishOldRefresh = resolve; });
        }
        firstCalls += 1;
        return firstCalls === 2
          ? new Promise(resolve => { finishFirst = resolve; })
          : Promise.resolve(page(firstCalls === 1 ? "first" : "first-updated", "next"));
      }),
    };
    const store = useScheduleStore.getState();
    await store.firstPage(client);
    const next = store.nextPage(client);
    const oldRefresh = store.refresh(client);
    finishNext(page("second", null));
    await next;
    await Promise.resolve();
    expect(nextCalls).toBe(2);
    const first = store.firstPage(client);
    const newRefresh = store.refresh(client);
    finishFirst(page("first", "next"));
    await Promise.all([first, newRefresh]);
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first-updated" }], pageCursor: "" });
    finishOldRefresh(page("old-second", null));
    await oldRefresh;
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first-updated" }], pageCursor: "" });
  });

  it("끝쪽 예약이 사라지면 비어 있는 페이지를 건너뛰고 가장 가까운 이전 목록을 표시한다", async () => {
    const empty = { items: [], nextCursor: null, paginationSupported: true };
    const remaining = command({ schedule_id: "remaining" });
    const scheduleListPage = vi.fn(async ({ cursor }: { cursor?: string | null } = {}) =>
      cursor === "second" ? { ...empty, items: [remaining] } : empty);
    const client = { scheduleList: vi.fn(), scheduleListPage };
    useScheduleStore.setState({
      items: [command()], pageCursor: "fourth", previousCursors: ["", "second", "third"], paginationSupported: true,
    });
    await useScheduleStore.getState().refresh(client);
    expect(scheduleListPage.mock.calls.map(([params]) => params?.cursor)).toEqual(["fourth", "third", "second"]);
    expect(useScheduleStore.getState()).toMatchObject({
      items: [remaining], pageCursor: "second", previousCursors: [""], nextCursor: null, pageLoading: false,
    });
    await useScheduleStore.getState().previousPage(client);
    expect(useScheduleStore.getState()).toMatchObject({ items: [], pageCursor: "", previousCursors: [] });
  });

  it("빈 페이지에서 돌아가는 중 첫 페이지를 선택하면 늦은 응답이 선택을 덮지 않는다", async () => {
    const empty = { items: [], nextCursor: null, paginationSupported: true };
    let finish!: (page: ScheduleListPage) => void;
    const delayed = new Promise<ScheduleListPage>(resolve => { finish = resolve; });
    const client = {
      scheduleList: vi.fn(),
      scheduleListPage: vi.fn(async ({ cursor }: { cursor?: string | null } = {}) => {
        if (cursor === "third") return empty;
        if (cursor === "second") return delayed;
        return { ...empty, items: [command({ schedule_id: "first" })] };
      }),
    };
    useScheduleStore.setState({ pageCursor: "third", previousCursors: ["", "second"], paginationSupported: true });
    const store = useScheduleStore.getState();
    const pending = store.refresh(client);
    await Promise.resolve();
    expect(client.scheduleListPage).toHaveBeenLastCalledWith({ cursor: "second" });
    await store.firstPage(client);
    finish({ ...empty, items: [command({ schedule_id: "old" })] });
    await pending;
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first" }], pageCursor: "", previousCursors: [] });
  });

  it("다음·이전 페이지를 이동하고 실패한 요청은 현재 항목을 보존한다", async () => {
    const first = command({ schedule_id: "first" });
    const second = command({ schedule_id: "second" });
    const scheduleListPage = vi.fn(async (params?: { cursor?: string | null }): Promise<ScheduleListPage> => {
      if (params?.cursor === "bad") throw new Error("offline");
      return params?.cursor === "next"
        ? { items: [second], nextCursor: "bad", paginationSupported: true }
        : { items: [first], nextCursor: "next", paginationSupported: true };
    });
    const client = { scheduleList: vi.fn(), scheduleListPage };
    const store = useScheduleStore.getState();
    await store.firstPage(client);
    await store.nextPage(client);
    expect(useScheduleStore.getState()).toMatchObject({ items: [second], previousCursors: [""], pageCursor: "next" });
    await store.nextPage(client);
    expect(useScheduleStore.getState()).toMatchObject({ items: [second], pageCursor: "next", loadError: true });
    await store.previousPage(client);
    expect(useScheduleStore.getState()).toMatchObject({ items: [first], previousCursors: [], loadError: false });
  });

  it("이전 페이지 요청의 늦은 응답이 새로 고친 첫 페이지를 덮지 않는다", async () => {
    let finish!: (page: ScheduleListPage) => void;
    const client = {
      scheduleList: vi.fn(),
      scheduleListPage: vi.fn((params?: { cursor?: string | null }) => params?.cursor === "next"
        ? new Promise<ScheduleListPage>(resolve => { finish = resolve; })
        : Promise.resolve({ items: [command({ schedule_id: "first" })], nextCursor: "next", paginationSupported: true })),
    };
    const store = useScheduleStore.getState();
    await store.firstPage(client);
    const pending = store.nextPage(client);
    await store.firstPage(client);
    finish({ items: [command({ schedule_id: "stale" })], nextCursor: null, paginationSupported: true });
    await pending;
    expect(useScheduleStore.getState()).toMatchObject({ items: [{ schedule_id: "first" }], pageCursor: "", previousCursors: [], pageLoading: false });
  });
});

describe("startScheduleSync", () => {
  it("끊김이 관측 사이에 끝나도 세대가 바뀌면 첫 페이지를 다시 읽는다", async () => {
    const list = vi.fn().mockResolvedValue([command({ status: "skipped" })]);
    const client = stubClient({ subscribe: () => ({ dispose: () => undefined }), scheduleList: list });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startScheduleSync(client);
    try {
      await Promise.resolve();
      useScheduleStore.setState({ pageCursor: "old", previousCursors: [""], paginationSupported: true });
      publishTransportStatus({ connected: true, generation: 2 });
      await Promise.resolve();
      expect(list).toHaveBeenCalledTimes(2);
      expect(useScheduleStore.getState()).toMatchObject({ pageCursor: "", previousCursors: [], loadError: false });
      publishTransportStatus({ connected: true, generation: 2 });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("연결이 끊기면 목록을 보존하며 오래되었음을 알리고 재연결 때 다시 읽는다", async () => {
    let finishOld!: (items: ScheduledCommand[]) => void;
    const list = vi.fn()
      .mockImplementationOnce(() => new Promise<ScheduledCommand[]>(resolve => { finishOld = resolve; }))
      .mockResolvedValue([command({ status: "fired" })]);
    const client = stubClient({ subscribe: () => ({ dispose: () => undefined }), scheduleList: list });
    useScheduleStore.setState({ items: [command()], loaded: true });
    publishTransportStatus({ connected: true, generation: 1 });
    const stop = startScheduleSync(client);
    try {
      publishTransportStatus({ connected: false, generation: 1 });
      finishOld([]);
      await Promise.resolve();
      expect(useScheduleStore.getState().loadError).toBe(true);
      expect(useScheduleStore.getState().items).toHaveLength(1);
      publishTransportStatus({ connected: true, generation: 2 });
      await Promise.resolve();
      expect(useScheduleStore.getState().loadError).toBe(false);
      expect(useScheduleStore.getState().items[0].status).toBe("fired");
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("schedule.fired마다 목록을 다시 가져오고 토스트·알림을 흘린다", async () => {
    const harness = listenerCollector();
    const stop = startScheduleSync(harness.client);
    try {
      await Promise.resolve();
      harness.emit(firedEvent("fired"));
      // refresh + flashToast + notification push 모두 이벤트 직후 동기·마이크로태스크로 끝난다.
      await Promise.resolve();
      expect(useWorkbenchStore.getState().toast).toContain("cargo test");
      const item = useNotificationStore.getState().items[0];
      expect(item).toMatchObject({
        id: "schedule:sch-1:fired",
        kind: "schedule",
        title: "cargo test",
        sessionId: "sess-1",
      });
    } finally {
      stop();
    }
    expect(harness.disposed()).toBe(true);
  });

  it.each([
    [undefined, "schedule.toast.failed"],
    ["delivery-unconfirmed", "schedule.toast.unconfirmed"],
  ] as const)("토스트가 사라져도 알림 제목에서 예약 실패와 전송 확인 불가를 구별한다 (%s)", (reason, key) => {
    const harness = listenerCollector();
    const stop = startScheduleSync(harness.client);
    try {
      harness.emit(firedEvent("failed", reason));
      const summary = t(key, { command: "cargo test" });
      expect(useWorkbenchStore.getState().toast).toBe(summary);
      useWorkbenchStore.getState().setToast(null);
      expect(useNotificationStore.getState().items[0].title).toBe(summary);
    } finally {
      stop();
    }
  });

  it("입력 줄에 남은 명령은 중복 이벤트가 와도 토스트와 알림에 한 번씩 경고한다", async () => {
    const harness = listenerCollector();
    const stop = startScheduleSync(harness.client);
    try {
      const event = firedEvent("failed", "left-unsent");
      harness.emit(event);
      harness.emit(event);
      await Promise.resolve();
      const reason = t("automation.reason.left-unsent");
      expect(useNotificationStore.getState().items).toMatchObject([{ detail: reason }]);
      const { toast, toastCount } = useWorkbenchStore.getState();
      expect(toast).toContain("cargo test");
      expect(toast).toContain(reason);
      expect(toastCount).toBe(1);
    } finally {
      stop();
    }
  });

  it("같은 예약·같은 결과는 알림에 두 번 쌓이지 않는다(멱등 키)", async () => {
    const harness = listenerCollector();
    const stop = startScheduleSync(harness.client);
    try {
      await Promise.resolve();
      harness.emit(firedEvent("failed", "write-failed"));
      harness.emit(firedEvent("failed", "write-failed"));
      await Promise.resolve();
      expect(useNotificationStore.getState().items).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("다른 종착점은 각각 알린다", async () => {
    const harness = listenerCollector();
    const stop = startScheduleSync(harness.client);
    try {
      await Promise.resolve();
      harness.emit(firedEvent("skipped", "session-gone"));
      harness.emit(firedEvent("fired"));
      await Promise.resolve();
      const ids = useNotificationStore.getState().items.map((item) => item.id).sort();
      expect(ids).toEqual(["schedule:sch-1:fired", "schedule:sch-1:skipped"]);
    } finally {
      stop();
    }
  });
});
