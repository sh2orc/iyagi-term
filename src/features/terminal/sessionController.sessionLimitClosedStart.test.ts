/**
 * 시작 중인 창을 닫아도 시작 요청은 취소되지 않는다 — 응답이 오면 방금 생긴 세션을 끝내거나(닫기),
 * 창 없이 남긴다(창만 닫기). 그때까지 데몬에서는 그 시작이 자리를 쥐고 있으므로, 세션 상한 사전 검사도
 * 그 호스트의 자리로 센다. 세지 않으면 닫자마자 연 터미널이 검사를 통과해 데몬이 SESSION_LIMIT로 거절한다.
 * 세션을 끝내는 요청이 실패하면 세션은 데몬에 남는다 — 실제로 끝났다는 통지가 올 때까지 자리로 센다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";

const LIMIT = 32;
const REMOTE = "host-b";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
    options: { fontSize: 13 },
  };
}

/** `live`개가 이미 살아 있는 이 컴퓨터. 가짜 데몬은 실제처럼 살아 있는 세션 + 시작 중인 실행으로 상한을 센다. */
function setup(live: number) {
  const launches: LaunchRequest[] = [];
  const refused: LaunchRequest[] = [];
  const cancels: string[] = [];
  const starting: Array<(fail?: RpcClientError) => void> = [];
  let sessions = live;
  let cancelFailures = 0;
  let beforeCancelFails: (() => void) | undefined;
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    agentSessionList: async () => [],
    workloadLaunch: (request: LaunchRequest) => {
      launches.push(request);
      if (sessions + starting.length >= LIMIT) {
        refused.push(request);
        return Promise.reject(new RpcClientError("SESSION_LIMIT", `session limit ${LIMIT} reached`));
      }
      const n = launches.length;
      return new Promise((resolve, reject) => starting.push((fail) => {
        if (fail) return reject(fail);
        sessions += 1;
        resolve({ session_id: `s-${n}`, workload_id: `w-${n}` });
      }));
    },
    workloadCancel: async ({ workload_id }: { workload_id: string }) => {
      cancels.push(workload_id);
      if (cancelFailures > 0) {
        cancelFailures -= 1;
        beforeCancelFails?.();
        throw new RpcClientError("BUSY", "rpc deadline exceeded", true, { reason_code: "rpc_deadline" });
      }
      sessions -= 1;
      return { state: "STOPPING" };
    },
    sessionAttach: () => new Promise(() => undefined),
  } as unknown as DaemonClient;
  const controller = new SessionController({
    client,
    registry: new TerminalRegistry({
      createTerminal: () => fakeTerminal(),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
    }),
    platform: "darwin",
    config: { projectRoot: "/Users/me/src/iyagi", home: "/Users/me" },
  });
  const internal = controller as unknown as { liveSessions: Set<string>; sessionHosts: Map<string, string> };
  for (let i = 0; i < live; i += 1) internal.liveSessions.add(`live-${i}`);
  /** 가장 먼저 보낸 시작 요청에 데몬이 답한다(실패를 주면 거절). */
  const finish = (fail?: RpcClientError) => starting.shift()!(fail);
  /** 다음 종료 요청 `count`번은 응답 없이 실패한다 — 세션은 데몬에 남는다. `before`는 실패 직전 데몬에서 일어난 일이다. */
  const failCancels = (count: number, before?: () => void) => { cancelFailures = count; beforeCancelFails = before; };
  /** 세션이 끝났다는 통지. `alone`이면 종료 요청 없이 스스로 끝나 데몬의 자리도 여기서 빈다. */
  const sessionExited = (sessionId: string, alone = false) => {
    if (alone) sessions -= 1;
    controller.handleEvent({ kind: "session.exited", payload: {
      session_id: sessionId, exit_code: 0, reason: "process_exit", descendants_remaining: false,
    } } as DaemonEvent);
  };
  return { controller, internal, launches, refused, cancels, finish, failCancels, sessionExited, daemonFreed: () => { sessions -= 1; } };
}

const panes = (): PaneMeta[] => Object.values(useWorkbenchStore.getState().panes);
const toast = (): string | null => useWorkbenchStore.getState().toast;
const limitToast = t("terminal.session.limit", { count: LIMIT });
/** 다른 호스트의 상한은 그 호스트 이름을 앞에 붙인다 — 등록된 이름이 없으면 id의 앞 8자. */
const remoteLimitToast = `${REMOTE.slice(0, 8)} · ${limitToast}`;
/** 겹친 시작 요청이 모두 나가고 거절이 창에 적힐 시간. */
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

/** 터미널 하나를 열고, 시작 요청이 나간 뒤 응답 전에 그 창을 닫는다. */
async function openThenClose(stack: ReturnType<typeof setup>, terminate: boolean): Promise<void> {
  expect(stack.controller.newTerminal()).toBe(true);
  await vi.waitFor(() => expect(stack.launches).toHaveLength(1));
  await stack.controller.closePane(panes()[0].leafId, terminate);
  expect(panes()).toHaveLength(0);
}

beforeEach(() => {
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], toast: null, modal: null });
});

it("keeps the seat of a closed pane until its start has answered and the new session has ended", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, launches, refused, cancels, finish } = stack;
  try {
    await openThenClose(stack, true);
    const reopened = controller.newTerminal();
    await settle();
    expect({
      reopened,
      launches: launches.length,
      refusedByDaemon: refused.length,
      failedPanes: panes().filter(pane => pane.phase === "failed").length,
    }).toEqual({ reopened: false, launches: 1, refusedByDaemon: 0, failedPanes: 0 });
    expect(toast()).toBe(limitToast);
    // 응답이 오면 방금 생긴 세션을 끝내고 자리를 돌려준다.
    finish();
    await vi.waitFor(() => expect(cancels).toEqual(["w-1"]));
    await vi.waitFor(() => expect(controller.newTerminal()).toBe(true));
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("keeps the seat of a pane closed without ending its start, before and after the session exists", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, internal, launches, refused, cancels, finish } = stack;
  try {
    await openThenClose(stack, false);
    expect(controller.newTerminal()).toBe(false);
    expect(toast()).toBe(limitToast);
    finish();
    await vi.waitFor(() => expect(internal.liveSessions.has("s-1")).toBe(true));
    expect(controller.newTerminal()).toBe(false);
    await settle();
    expect({ launches: launches.length, refusedByDaemon: refused.length, cancels: cancels.length, panes: panes().length })
      .toEqual({ launches: 1, refusedByDaemon: 0, cancels: 0, panes: 0 });
  } finally { controller.dispose(); }
});

it("counts a start that was closed and kept only once after it has started", async () => {
  const stack = setup(LIMIT - 3);
  const { controller, internal, launches, refused, finish } = stack;
  try {
    await openThenClose(stack, false);
    finish();
    await vi.waitFor(() => expect(internal.liveSessions.has("s-1")).toBe(true));
    // 30개가 살아 있다 — 두 자리가 남았다.
    expect([controller.newTerminal(), controller.newTerminal(), controller.newTerminal()]).toEqual([true, true, false]);
    await vi.waitFor(() => expect(launches).toHaveLength(3));
    await settle();
    expect(launches).toHaveLength(3);
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("gives the seat back when the start of a closed pane fails", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, launches, refused, cancels, finish } = stack;
  try {
    await openThenClose(stack, true);
    expect(controller.newTerminal()).toBe(false);
    finish(new RpcClientError("JOURNAL_LIMIT", "journal open failed"));
    await vi.waitFor(() => expect(controller.newTerminal()).toBe(true));
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(refused).toHaveLength(0);
    expect(cancels).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("counts the start of a closed pane only against its own host", async () => {
  const stack = setup(0);
  const { controller, internal } = stack;
  for (let i = 0; i < LIMIT - 1; i += 1) {
    internal.liveSessions.add(`remote-${i}`);
    internal.sessionHosts.set(`remote-${i}`, REMOTE);
  }
  try {
    // 이 컴퓨터에서 닫은 시작 1개는 다른 호스트(31개)의 마지막 자리를 차지하지 않는다.
    await openThenClose(stack, true);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(true);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(false);
    expect(toast()).toBe(remoteLimitToast);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: "local" })).toBe(true);
  } finally { controller.dispose(); }
});

/** 열고 닫은 창의 시작에 응답이 오고, 방금 생긴 세션(s-1)을 끝내는 요청이 실패한다. */
async function closedStartThatCannotBeEnded(stack: ReturnType<typeof setup>, before?: () => void): Promise<void> {
  stack.failCancels(1, before);
  await openThenClose(stack, true);
  stack.finish();
  await vi.waitFor(() => expect(stack.cancels).toEqual(["w-1"]));
  await settle();
}

it("keeps the seat of a session that could not be ended, through a retry, until the session has exited", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, launches, refused, cancels, sessionExited } = stack;
  try {
    await closedStartThatCannotBeEnded(stack);
    const reopened = controller.newTerminal();
    await settle();
    expect({
      reopened,
      launches: launches.length,
      refusedByDaemon: refused.length,
      failedPanes: panes().filter(pane => pane.phase === "failed").length,
    }).toEqual({ reopened: false, launches: 1, refusedByDaemon: 0, failedPanes: 0 });
    expect(toast()).toBe(limitToast);
    // 다시 끝낸다(작업 목록). 데몬이 받아들여도 세션이 끝났다는 통지 전에는 자리를 쥔다.
    await controller.cancelWorkload("w-1");
    expect(cancels).toEqual(["w-1", "w-1"]);
    expect(controller.newTerminal()).toBe(false);
    sessionExited("s-1");
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("counts a session that could not be ended once, and frees its seat when it ends by itself", async () => {
  const stack = setup(LIMIT - 2);
  const { controller, launches, refused, sessionExited } = stack;
  try {
    await closedStartThatCannotBeEnded(stack);
    // 30개 + 남은 세션 1개 — 한 자리가 남았다.
    expect([controller.newTerminal(), controller.newTerminal()]).toEqual([true, false]);
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    sessionExited("s-1", true);
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(3));
    await settle();
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("does not keep a seat for a session that had already ended when the end request failed", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, launches, refused } = stack;
  try {
    // 종료 요청의 응답만 유실됐다 — 데몬은 작업을 끝냈고 그 상태가 먼저 도착했다.
    await closedStartThatCannotBeEnded(stack, () => {
      stack.daemonFreed();
      useWorkbenchStore.setState({ workloads: [{ workload_id: "w-1", session_id: "s-1", state: "CANCELLED" }] as never });
    });
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("frees the seat when the exit notice arrives before the end request fails and the workload state has not changed yet", async () => {
  const stack = setup(LIMIT - 1);
  const { controller, internal, launches, refused } = stack;
  try {
    // 데몬은 종료 요청을 처리해 세션을 끝냈고 그 통지가 먼저 도착했다 — 응답만 실패로 돌아온다. 작업 상태는 아직 그대로다.
    await closedStartThatCannotBeEnded(stack, () => stack.sessionExited("s-1", true));
    expect(useWorkbenchStore.getState().workloads).toHaveLength(0);
    expect({ reopened: controller.newTerminal(), toast: toast() === limitToast ? "limit" : "other", stillCounted: internal.liveSessions.has("s-1") })
      .toEqual({ reopened: true, toast: "other", stillCounted: false });
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("counts a session that could not be ended only against its own host", async () => {
  const stack = setup(0);
  const { controller, internal } = stack;
  for (let i = 0; i < LIMIT - 1; i += 1) {
    internal.liveSessions.add(`remote-${i}`);
    internal.sessionHosts.set(`remote-${i}`, REMOTE);
  }
  try {
    await closedStartThatCannotBeEnded(stack);
    useWorkbenchStore.getState().setToast(null);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(true);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(false);
    expect(toast()).toBe(remoteLimitToast);
  } finally { controller.dispose(); }
});
