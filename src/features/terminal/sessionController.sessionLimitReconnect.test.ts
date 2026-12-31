/**
 * 창 없는 세션(창만 닫기로 남긴 세션)은 종료 통지(session.exited)로만 세션 상한 집계에서 빠진다.
 * 연결이 끊긴 동안 끝나면 그 통지는 오지 않는다 — 재연결 뒤 다시 읽은 데몬 상태가 끝났다고 알려 준 세션은 집계에서 뺀다.
 * 목록에 없다는 것만으로는 빼지 않는다(방금 시작한 세션이 아직 목록에 없을 수 있다).
 */

import { afterEach, expect, it, vi } from "vitest";
import type { AttachParams } from "../../generated/AttachParams";
import type { DaemonClient, DaemonEvent, DaemonEventListener } from "../daemon/client";
import type { HostClientManager } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { isFinishedWorkload } from "../../store/workloadState";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

const LIMIT = 32;
type After = "RUNNING" | "FAILED" | "INTERRUPTED" | "absent";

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

/**
 * 창이 붙은 s-1과, 창만 닫아 창 없이 살아 있는 s-2, 그리고 나머지 30개로 이 컴퓨터의 상한을 채운다.
 * `after`는 재연결한 데몬이 알려 주는 두 세션의 상태다(연결이 끊긴 동안의 종료 통지는 오지 않는다).
 */
async function harness(after: { paned: After; paneless: After }) {
  vi.useFakeTimers();
  const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
  const listeners = new Set<DaemonEventListener>();
  let generation = 0;
  let healthy = true;
  let attachCount = 0;
  const stateOf = (sessionId: string): After => generation === 0 ? "RUNNING" : sessionId === "s-1" ? after.paned : after.paneless;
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
      workloads: ["s-1", "s-2"].filter(sessionId => stateOf(sessionId) !== "absent").map((sessionId) => ({
        workload_id: `w-${sessionId}`, session_id: sessionId, state: stateOf(sessionId),
        last_error_code: stateOf(sessionId) === "INTERRUPTED" ? "DAEMON_RESTART" : null,
        title: "shell", cwd: "/tmp",
      })),
    }),
    interventionList: async () => [],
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
      return { epoch, replay_from_seq: "1", last_seq: "1", cols: 80, rows: 24, exited: stateOf(params.session_id) !== "RUNNING" };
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
  useWorkbenchStore.setState({
    tabs: ["s-1", "s-2"].map((sessionId) => ({
      kind: "terminal" as const, id: `tab-${sessionId}`, title: "tab",
      root: { kind: "leaf" as const, id: `leaf-${sessionId}`, view_id: `view-${sessionId}`, session_id: sessionId },
    })),
    activeTabId: "tab-s-1",
    focusedLeafId: "leaf-s-1",
    panes: Object.fromEntries(["s-1", "s-2"].map((sessionId) => [`leaf-${sessionId}`, {
      leafId: `leaf-${sessionId}`, viewId: `view-${sessionId}`, sessionId, workloadId: `w-${sessionId}`,
      title: "shell", cwd: "/tmp", phase: "replaying" as const, error: null, usage: null, flowBlocked: false,
    }])),
    workloads: [],
    revision: 0,
    toast: null,
    modal: null,
  });
  const controller = new SessionController({ client, registry, platform: "darwin" });
  const internal = controller as unknown as { liveSessions: Set<string> };
  controller.start();
  await flush(4);
  // 창만 닫기 — s-2는 창 없이 계속 산다.
  await controller.closePane("leaf-s-2", false);
  await flush(4);
  for (let i = 0; i < LIMIT - 2; i += 1) internal.liveSessions.add(`live-${i}`);
  /** 초점 창 옆에 새 터미널 자리를 만든다(시작 요청은 보내지 않는다). */
  const open = () => controller.splitFocused("row", undefined, { deferLaunch: true });
  /** 와치독이 건전한 기준을 세운 뒤 연결이 끊긴 것을 보고 다시 붙는다. */
  const reconnect = async () => {
    await vi.advanceTimersByTimeAsync(2000);
    healthy = false;
    await vi.advanceTimersByTimeAsync(2000);
    await flush(32);
  };
  return { controller, internal, open, reconnect, generation: () => generation };
}

const limitToast = t("terminal.session.limit", { count: LIMIT });
/** 재연결 뒤: 창 없는 세션이 아직 집계에 있는가, 새 터미널이 열리는가, 상한 토스트가 떴는가. */
function outcome(stack: Awaited<ReturnType<typeof harness>>) {
  useWorkbenchStore.getState().setToast(null);
  const opened = stack.open();
  return { counted: stack.internal.liveSessions.has("s-2"), opened, limitToast: useWorkbenchStore.getState().toast === limitToast };
}

afterEach(() => vi.useRealTimers());

it.each([
  ["끝난 세션", { paned: "RUNNING", paneless: "FAILED" }],
  ["데몬이 다시 시작해 끊긴 세션", { paned: "INTERRUPTED", paneless: "INTERRUPTED" }],
] as const)("재연결한 데몬이 %s이라고 알린 창 없는 세션은 자리를 돌려준다", async (_name, after) => {
  const stack = await harness(after);
  try {
    // 끊기기 전: s-1 + s-2 + 30개로 상한이다.
    expect(stack.internal.liveSessions.has("s-2")).toBe(true);
    expect(outcome(stack)).toEqual({ counted: true, opened: false, limitToast: true });
    await stack.reconnect();
    expect(stack.generation()).toBe(1);
    expect(outcome(stack)).toEqual({ counted: false, opened: true, limitToast: false });
  } finally { stack.controller.dispose(); }
});

it.each([
  ["아직 실행 중인 세션", { paned: "RUNNING", paneless: "RUNNING" }],
  ["목록에 없는 세션", { paned: "RUNNING", paneless: "absent" }],
] as const)("재연결한 데몬의 %s은 자리를 그대로 쥔다", async (_name, after) => {
  const stack = await harness(after);
  try {
    await stack.reconnect();
    expect(stack.generation()).toBe(1);
    expect(outcome(stack)).toEqual({ counted: true, opened: false, limitToast: true });
  } finally { stack.controller.dispose(); }
});

// ------------------------------------------------------------- 원격 호스트
// 원격 호스트는 재연결(recoverRemoteHost)과 실패한 창의 수동 재시도(retryFailedPane)에서 그 호스트의 상태를 다시 읽는다.

const REMOTE = "remote";
/** 다른 호스트의 상한 안내는 등록된 호스트 이름을 앞에 붙인다. */
const remoteLimitToast = `Server · ${limitToast}`;
const registered = () => [{ host_id: REMOTE, name: "Server" }];

/**
 * 원격 호스트에 창이 붙은 세션 하나와, 창만 닫아 창 없이 살아 있는 세션 하나, 나머지 30개로 그 호스트의 상한을 채운다.
 * 원격 데몬의 통지는 이 화면에 전달되지 않는다 — 연결이 끊긴 동안과 같다.
 */
async function remoteHarness() {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts = { hosts: registered, hostIds: () => ["local", REMOTE], has: () => true, get: () => remote } as unknown as HostClientManager;
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [], revision: 0, toast: null, modal: null });
  const registry = new TerminalRegistry({
    createTerminal: () => terminalLike(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
  });
  const controller = new SessionController({ client: local, hosts, registry, platform: "darwin" });
  const internal = controller as unknown as {
    eventSub: { dispose(): void } | null;
    liveSessions: Set<string>;
    sessionHosts: Map<string, string>;
    recoverRemoteHost(hostId: string, client: DaemonClient): Promise<void>;
  };
  const shell = { program: "/bin/sh", argv: [], label: "remote" };
  expect(controller.newTerminal(shell, REMOTE)).toBe(true);
  expect(controller.newTerminal(shell, REMOTE)).toBe(true);
  const panes = () => Object.values(useWorkbenchStore.getState().panes);
  await vi.waitFor(() => expect(panes().map(pane => typeof pane.sessionId)).toEqual(["string", "string"]));
  const kept = panes().find(pane => pane.leafId === useWorkbenchStore.getState().focusedLeafId)!;
  const closed = panes().find(pane => pane.leafId !== kept.leafId)!;
  // 창만 닫기 — 그 세션은 원격 호스트에서 창 없이 계속 산다.
  await controller.closePane(closed.leafId, false);
  for (let i = 0; i < LIMIT - 2; i += 1) {
    internal.liveSessions.add(`remote-${i}`);
    internal.sessionHosts.set(`remote-${i}`, REMOTE);
  }
  internal.eventSub = { dispose: () => undefined };
  const paneless = closed.sessionId!;
  /** 연결이 끊긴 동안 창 없는 세션이 원격 호스트에서 끝난다(통지는 오지 않는다). */
  const endPanelessOnHost = async () => {
    await remote.workloadCancel({ request_id: "end-while-disconnected", workload_id: closed.workloadId! });
    await vi.waitFor(async () => {
      const workload = (await remote.systemSnapshot()).workloads.find(w => w.session_id === paneless);
      expect(workload && isFinishedWorkload(workload.state)).toBe(true);
    });
  };
  const outcome = () => {
    useWorkbenchStore.getState().setToast(null);
    const opened = controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE });
    return { counted: internal.liveSessions.has(paneless), opened, limitToast: useWorkbenchStore.getState().toast === remoteLimitToast };
  };
  const dispose = () => { controller.dispose(); remote.dispose(); local.dispose(); };
  return { controller, internal, remote, kept, endPanelessOnHost, outcome, dispose };
}

it("원격 호스트에 다시 연결하면 그 호스트에서 끝난 창 없는 세션의 자리를 돌려준다", async () => {
  const stack = await remoteHarness();
  try {
    expect(stack.outcome()).toEqual({ counted: true, opened: false, limitToast: true });
    await stack.endPanelessOnHost();
    await stack.internal.recoverRemoteHost(REMOTE, stack.remote);
    expect(stack.outcome()).toEqual({ counted: false, opened: true, limitToast: false });
  } finally { stack.dispose(); }
});

it("원격 호스트에 다시 연결해도 아직 실행 중인 창 없는 세션은 자리를 그대로 쥔다", async () => {
  const stack = await remoteHarness();
  try {
    await stack.internal.recoverRemoteHost(REMOTE, stack.remote);
    expect(stack.outcome()).toEqual({ counted: true, opened: false, limitToast: true });
  } finally { stack.dispose(); }
});

it("원격 호스트의 실패한 창을 다시 시도할 때 읽은 상태로도 끝난 창 없는 세션의 자리를 돌려준다", async () => {
  const stack = await remoteHarness();
  try {
    await stack.endPanelessOnHost();
    useWorkbenchStore.getState().panePhase(stack.kept.leafId, "failed", "offline");
    const read = vi.spyOn(stack.remote, "systemSnapshot");
    stack.controller.retryPane(stack.kept.leafId);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await read.mock.results[0].value;
    await flush(4);
    expect(stack.outcome()).toEqual({ counted: false, opened: true, limitToast: false });
  } finally { stack.dispose(); }
});

// ---------------------------------------------- 연결 감시 타이머(창 없는 원격 호스트)
// 감시는 2초마다 원격 호스트의 연결을 점검하고, 끊겼다 돌아오면 그 호스트의 상태를 다시 읽는다.
// 창이 하나도 없어도 창만 닫아 남긴 세션이 있는 호스트는 점검한다 — 건너뛰면 끊긴 동안 끝난 세션의 자리가 남는다.

const WATCH_MS = 2000;

/**
 * 시작한 컨트롤러와 원격 호스트 하나. 원격 데몬의 통지는 연결돼 있는 동안에만 전달된다.
 * `openThenDetach`는 원격 터미널을 열고 창만 닫아, 그 호스트에 창 없이 세션만 남긴다.
 */
async function watchedRemote() {
  vi.useFakeTimers();
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
  let connected = true;
  let generation = 0;
  const transportStatus = vi.fn(async () => ({ controlAlive: connected, dataAlive: connected, generation, daemonOutdated: false }));
  const reconnectTransport = vi.fn(async () => { connected = true; generation += 1; });
  Object.assign(remote, { transportStatus, reconnectTransport });
  const hosts = {
    hosts: registered,
    hostIds: () => ["local", REMOTE],
    has: () => true,
    get: () => remote,
    subscribeEvents: (listener: (event: DaemonEvent, hostId: string) => void) => {
      const sub = remote.events.subscribe((event) => { if (connected) listener(event, REMOTE); });
      return () => sub.dispose();
    },
  } as unknown as HostClientManager;
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [], revision: 0, toast: null, modal: null });
  const registry = new TerminalRegistry({
    createTerminal: () => terminalLike(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
  });
  const controller = new SessionController({ client: local, hosts, registry, platform: "darwin" });
  const internal = controller as unknown as { liveSessions: Set<string>; sessionHosts: Map<string, string> };
  controller.start();
  const tick = async (times = 1) => { await vi.advanceTimersByTimeAsync(WATCH_MS * times); await flush(4); };
  const openThenDetach = async () => {
    expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "remote" }, REMOTE)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    const [pane] = Object.values(useWorkbenchStore.getState().panes);
    expect(typeof pane.sessionId).toBe("string");
    await controller.closePane(pane.leafId, false);
    expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(0);
    expect(internal.liveSessions.has(pane.sessionId!)).toBe(true);
    return { sessionId: pane.sessionId!, workloadId: pane.workloadId! };
  };
  /** 연결이 끊긴 동안 그 세션이 원격 호스트에서 끝난다 — 통지는 전달되지 않는다. */
  const endWhileDisconnected = async (workloadId: string, sessionId: string) => {
    connected = false;
    await remote.workloadCancel({ request_id: "end-while-disconnected", workload_id: workloadId });
    await vi.advanceTimersByTimeAsync(1000);
    const workload = (await remote.systemSnapshot()).workloads.find(w => w.session_id === sessionId);
    expect(workload && isFinishedWorkload(workload.state)).toBe(true);
    expect(internal.liveSessions.has(sessionId)).toBe(true);
  };
  const dispose = () => { controller.dispose(); remote.dispose(); local.dispose(); };
  return { controller, internal, transportStatus, reconnectTransport, tick, openThenDetach, endWhileDisconnected, dispose };
}

it("연결 감시는 창 없이 세션만 남은 원격 호스트도 점검해, 끊긴 동안 끝난 세션의 자리를 돌려준다", async () => {
  const stack = await watchedRemote();
  try {
    const { sessionId, workloadId } = await stack.openThenDetach();
    // 그 호스트의 상한을 채운다: 남긴 세션 1개 + 31개.
    for (let i = 0; i < LIMIT - 1; i += 1) {
      stack.internal.liveSessions.add(`remote-${i}`);
      stack.internal.sessionHosts.set(`remote-${i}`, REMOTE);
    }
    const outcome = () => {
      useWorkbenchStore.getState().setToast(null);
      const opened = stack.controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE });
      return { counted: stack.internal.liveSessions.has(sessionId), opened, limitToast: useWorkbenchStore.getState().toast === remoteLimitToast };
    };
    expect(outcome()).toEqual({ counted: true, opened: false, limitToast: true });
    await stack.tick();
    await stack.endWhileDisconnected(workloadId, sessionId);
    await stack.tick(2);
    expect({ reconnects: stack.reconnectTransport.mock.calls.length, ...outcome() })
      .toEqual({ reconnects: 1, counted: false, opened: true, limitToast: false });
  } finally { stack.dispose(); }
});

it("연결 감시는 창도 세션도 없는 원격 호스트는 점검하지 않고, 남은 세션이 끝나면 점검을 멈춘다", async () => {
  const stack = await watchedRemote();
  try {
    await stack.tick(2);
    expect(stack.transportStatus).not.toHaveBeenCalled();
    const { sessionId, workloadId } = await stack.openThenDetach();
    await stack.tick();
    expect(stack.transportStatus).toHaveBeenCalled();
    await stack.endWhileDisconnected(workloadId, sessionId);
    await stack.tick(2);
    expect(stack.internal.liveSessions.has(sessionId)).toBe(false);
    const checks = stack.transportStatus.mock.calls.length;
    await stack.tick(3);
    expect(stack.transportStatus.mock.calls.length).toBe(checks);
  } finally { stack.dispose(); }
});
