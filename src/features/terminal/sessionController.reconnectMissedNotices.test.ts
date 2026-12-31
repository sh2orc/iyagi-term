/**
 * 데몬은 개입 알림(다른 터미널이 보낸 전달, 저장 실패·디스크 부족, CLI 훅의 승인 요청)을 받은 순간 한 번만 통지한다
 * (다시 보내지 않는다). 그때 앱과 데몬의 연결이 끊겨 있으면 통지는 오지 않고, 목록(intervention.list)은 앱을 시작할
 * 때만 읽었다 — 다시 붙어도 알림 센터와 그 터미널의 탭에 나타나지 않았다(앱을 다시 켜면 읽은 이력으로만 돌아온다).
 * 다시 붙으면 끊긴 사이의 알림만 목록에서 찾아 방금 온 통지처럼 알린다. 이미 받은 알림, 앱을 켜기 전의 알림, 에이전트
 * 상태로 이미 알린 기다림은 다시 올리지 않는다.
 */

import { afterEach, expect, it, vi } from "vitest";
import type { AttachParams } from "../../generated/AttachParams";
import type { InterventionNotice } from "../../generated/InterventionNotice";
import type { DaemonClient, DaemonEvent, DaemonEventListener } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { useNotificationStore } from "../notifications/notificationStore";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

async function flush(times = 1): Promise<void> {
  for (let i = 0; i < 8 * times; i++) await Promise.resolve();
}

function terminalLike(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => callback?.(),
    resize: () => undefined,
    reset: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

/** 터미널 둘(s-1은 보고 있는 탭, s-2는 뒤 탭)이 살아 있는 앱. `earlier`는 앱을 켜기 1분 전에 데몬이 받아 둔 알림이다. */
async function harness(earlier: string[] = []) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-29T03:00:00.000Z"));
  const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
  const listeners = new Set<DaemonEventListener>();
  const recorded: InterventionNotice[] = earlier.map((reportId) => ({
    report_id: reportId, kind: "permission", title: reportId, source: "claude-code-hook",
    pty_session_id: "s-2", reported_at: new Date(Date.now() - 60_000).toISOString(),
  } as InterventionNotice));
  let generation = 0;
  let healthy = true;
  let attachCount = 0;
  let listReads = 0;
  let listFails = false;
  const client = {
    events: {
      subscribe(listener: DaemonEventListener) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    systemSnapshot: async () => ({
      ...baseSnapshot,
      revision: generation ? 1 : 100,
      workloads: ["s-1", "s-2"].map((sessionId) => ({
        workload_id: `w-${sessionId}`, session_id: sessionId, state: "RUNNING", last_error_code: null, title: "claude", cwd: "/tmp",
      })),
    }),
    interventionList: async () => {
      listReads += 1;
      if (listFails) throw new Error("daemon connection closed");
      return [...recorded];
    },
    agentSessionList: async () => [],
    sessionDetach: async () => ({}),
    sessionAttach: async (params: AttachParams) => {
      attachCount += 1;
      const epoch = `epoch-${attachCount}`;
      queueMicrotask(() => {
        for (const listener of listeners) listener({ kind: "session.output", payload: {
          session_id: params.session_id, epoch, seq: "1", kind: "output", data_b64: "", raw_len: 0,
        } } as DaemonEvent);
      });
      return { epoch, replay_from_seq: "1", last_seq: "1", cols: 80, rows: 24, exited: false };
    },
    sessionResize: async () => ({ cols: 80, rows: 24 }),
    sessionAck: () => undefined,
    sessionFocus: async () => ({ focused_session_ids: [] }),
    transportStatus: async () => ({ controlAlive: healthy, dataAlive: healthy, generation, daemonOutdated: false }),
    reconnectTransport: async () => { healthy = true; generation += 1; },
  } as unknown as DaemonClient;
  const registry = new TerminalRegistry({
    createTerminal: () => terminalLike(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
  });
  useNotificationStore.setState({ items: [], history: null });
  useWorkbenchStore.setState({
    tabs: ["s-1", "s-2"].map((sessionId) => ({
      kind: "terminal" as const, id: `tab-${sessionId}`, title: "tab",
      root: { kind: "leaf" as const, id: `leaf-${sessionId}`, view_id: `view-${sessionId}`, session_id: sessionId },
    })),
    activeTabId: "tab-s-1",
    focusedLeafId: "leaf-s-1",
    panes: Object.fromEntries(["s-1", "s-2"].map((sessionId) => [`leaf-${sessionId}`, {
      leafId: `leaf-${sessionId}`, viewId: `view-${sessionId}`, sessionId, workloadId: `w-${sessionId}`,
      title: "claude", cwd: "/tmp", phase: "replaying" as const, error: null, usage: null, flowBlocked: false,
    }])),
    workloads: [],
    revision: 0,
    toast: null,
    modal: null,
  });
  const controller = new SessionController({ client, registry, platform: "darwin" });
  controller.start();
  await flush(8);
  /** 데몬이 지금 알림을 받는다 — 목록에 남고, 연결이 살아 있으면(`delivered`) 통지도 온다. `type`을 주면 데몬이 스스로 낸 알림이다. */
  const report = (reportId: string, sessionId: string | null, delivered: boolean, type?: string): InterventionNotice => {
    const notice = {
      report_id: reportId, kind: type ? "notification" : "permission", title: `Bash 실행 승인 (${reportId})`,
      source: type ? "iyagi-termd" : "claude-code-hook", notification_type: type ?? null,
      pty_session_id: sessionId, reported_at: new Date().toISOString(),
    } as InterventionNotice;
    recorded.push(notice);
    if (delivered) for (const listener of listeners) listener({ kind: "intervention.reported", payload: notice } as DaemonEvent);
    return notice;
  };
  /** 와치독이 건전한 연결을 한 번 본 뒤(`justBefore`는 그 직후, 아직 붙어 있을 때) 끊기고, `during`이 끝난 다음 점검에서 다시 붙는다. */
  const dropAndReconnect = async (during: () => void, justBefore?: () => void) => {
    await vi.advanceTimersByTimeAsync(2000);
    justBefore?.();
    healthy = false;
    // 끊긴 채로 조금 지난다 — 다음 점검 전이라 앱은 아직 모른다.
    await vi.advanceTimersByTimeAsync(700);
    during();
    await vi.advanceTimersByTimeAsync(2000);
    await flush(32);
  };
  /** 알림 센터의 개입 알림: id, 어느 터미널, 탭 배지(확인 필요), 읽음 여부. */
  const notices = () => useNotificationStore.getState().items.filter(item => item.kind === "intervention")
    .map(item => ({ id: item.id, sessionId: item.sessionId, badge: item.awaitingVisit === true, read: item.acknowledged }));
  return {
    controller, report, dropAndReconnect, notices,
    generation: () => generation, listReads: () => listReads, failList: () => { listFails = true; },
  };
}

afterEach(() => vi.useRealTimers());

it("연결이 살아 있을 때의 승인 요청은 뒤 탭 터미널에 확인 필요 배지를 띄운다(기준)", async () => {
  const stack = await harness();
  try {
    stack.report("r-live", "s-2", true);
    expect(stack.notices()).toEqual([{ id: "r-live", sessionId: "s-2", badge: true, read: false }]);
  } finally { stack.controller.dispose(); }
});

it("연결이 끊긴 사이의 승인 요청은 다시 붙으면 그 터미널의 확인 필요로 올라온다", async () => {
  const stack = await harness();
  try {
    await stack.dropAndReconnect(() => { stack.report("r-gap", "s-2", false); });
    expect(stack.generation()).toBe(1);
    expect(stack.notices()).toEqual([{ id: "r-gap", sessionId: "s-2", badge: true, read: false }]);
  } finally { stack.controller.dispose(); }
});

it("다시 붙어도 이미 받은 알림은 한 번만 있고, 받고 나서 지운 알림은 돌아오지 않는다", async () => {
  const stack = await harness();
  try {
    stack.report("r-kept", "s-2", true);
    await stack.dropAndReconnect(
      () => {
        stack.report("r-gap", "s-1", false);
        // 끊기기 바로 전에 받은 알림을 끊긴 동안 지웠다.
        useNotificationStore.getState().remove("r-cleared");
      },
      () => { stack.report("r-cleared", "s-2", true); },
    );
    expect(stack.notices().map(item => item.id).sort()).toEqual(["r-gap", "r-kept"]);
    // 한 번 더 끊겼다 붙어도 같은 알림을 다시 올리지 않는다(읽고 지운 뒤에도).
    useNotificationStore.getState().remove("r-gap");
    await stack.dropAndReconnect(() => undefined);
    expect(stack.generation()).toBe(2);
    expect(stack.notices().map(item => item.id)).toEqual(["r-kept"]);
  } finally { stack.controller.dispose(); }
});

it("다시 붙은 뒤 알림 목록을 읽지 못해도 터미널 복구는 끝난다", async () => {
  const stack = await harness();
  try {
    stack.failList();
    await stack.dropAndReconnect(() => { stack.report("r-gap", "s-2", false); });
    expect(stack.generation()).toBe(1);
    expect(stack.notices()).toEqual([]);
    expect(Object.values(useWorkbenchStore.getState().panes).map(pane => pane.phase)).toEqual(["live", "live"]);
  } finally { stack.controller.dispose(); }
});

it("앱을 켜기 전의 알림은 이력으로만 있고, 지운 뒤 다시 붙어도 새 알림으로 돌아오지 않는다", async () => {
  const stack = await harness(["r-old"]);
  try {
    // 시작할 때 읽은 이력: 읽은 것으로, 탭 배지 없이.
    expect(stack.notices()).toEqual([{ id: "r-old", sessionId: "s-2", badge: false, read: true }]);
    useNotificationStore.getState().clear();
    await stack.dropAndReconnect(() => { stack.report("r-gap", "s-2", false); });
    expect(stack.notices()).toEqual([{ id: "r-gap", sessionId: "s-2", badge: true, read: false }]);
  } finally { stack.controller.dispose(); }
});

it("데몬이 스스로 낸 알림(디스크 부족, 다른 터미널의 전달)도 끊긴 사이의 것이 올라온다", async () => {
  const stack = await harness();
  try {
    await stack.dropAndReconnect(() => {
      stack.report("r-disk", null, false, "disk_low");
      stack.report("r-link", "s-2", false, "terminal_link");
    });
    // 오래된 것부터 알려 새 알림이 위에 온다. 터미널에 이어지지 않는 알림에는 탭 배지가 없다.
    expect(stack.notices()).toEqual([
      { id: "r-link", sessionId: "s-2", badge: true, read: false },
      { id: "r-disk", sessionId: null, badge: false, read: false },
    ]);
  } finally { stack.controller.dispose(); }
});

it("에이전트 상태로 이미 알린 기다림에는 끊긴 사이의 승인 요청을 더 쌓지 않는다(통지로 받을 때와 같다)", async () => {
  const stack = await harness();
  try {
    await stack.dropAndReconnect(() => {
      stack.report("r-gap", "s-2", false);
      // 다시 붙으며 읽은 에이전트 상태가 먼저 알린 "질문 대기"(noticeAgentWaiting이 올리는 모양).
      useNotificationStore.getState().push({
        id: "waiting:s-2:1", kind: "intervention", interventionKind: "question", title: "Claude · claude", detail: null,
        at: new Date().toISOString(), hostId: "local", sessionId: "s-2", acknowledged: false, awaitingVisit: true, awaitingAnswer: true,
      });
    });
    expect(stack.notices().map(item => item.id)).toEqual(["waiting:s-2:1"]);
    // 그 기다림이 끝난 뒤 한 번 더 끊겼다 붙어도, 이미 거른 요청을 뒤늦게 올리지 않는다.
    useNotificationStore.getState().answered("s-2");
    await stack.dropAndReconnect(() => undefined);
    expect(stack.generation()).toBe(2);
    expect(stack.notices().map(item => item.id)).toEqual(["waiting:s-2:1"]);
  } finally { stack.controller.dispose(); }
});
