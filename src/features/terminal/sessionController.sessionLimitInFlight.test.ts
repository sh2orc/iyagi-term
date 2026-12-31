/**
 * 세션 상한 사전 검사는 살아 있는 세션과 함께, 같은 호스트에서 아직 시작 중인 터미널도 센다.
 * 세지 않으면 자리가 하나 남았을 때 잇달아 연 터미널이 모두 검사를 통과해 시작 요청을 보내고,
 * 데몬이 초과분을 SESSION_LIMIT로 거절해 실패한 창만 남는다(데몬은 시작 중인 실행도 센다 — state.rs `reserve_launch_slot`).
 */

import { beforeEach, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { DaemonClient } from "../daemon/client";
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
  const starting: Array<(fail?: RpcClientError) => void> = [];
  let sessions = live;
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
  const internal = controller as unknown as { liveSessions: Set<string> };
  for (let i = 0; i < live; i += 1) internal.liveSessions.add(`live-${i}`);
  /** 가장 먼저 보낸 시작 요청에 데몬이 답한다(실패를 주면 거절). */
  const finish = (fail?: RpcClientError) => starting.shift()!(fail);
  return { controller, launches, refused, finish };
}

const panes = (): PaneMeta[] => Object.values(useWorkbenchStore.getState().panes);
const toast = (): string | null => useWorkbenchStore.getState().toast;
const limitToast = t("terminal.session.limit", { count: LIMIT });
/** 겹친 시작 요청이 모두 나가고 거절이 창에 적힐 시간. */
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

beforeEach(() => {
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], toast: null, modal: null });
});

it("sends one launch when three terminals are opened in a row with one seat left", async () => {
  const { controller, launches, refused } = setup(LIMIT - 1);
  try {
    const opened = [controller.newTerminal(), controller.newTerminal(), controller.newTerminal()];
    await vi.waitFor(() => expect(launches.length).toBeGreaterThanOrEqual(1));
    await settle();
    expect({
      opened,
      panes: panes().length,
      launches: launches.length,
      refusedByDaemon: refused.length,
      failedPanes: panes().filter(pane => pane.phase === "failed").length,
    }).toEqual({ opened: [true, false, false], panes: 1, launches: 1, refusedByDaemon: 0, failedPanes: 0 });
    expect(toast()).toBe(limitToast);
  } finally { controller.dispose(); }
});

it("gives the seat back when the start in flight fails", async () => {
  const { controller, launches, finish } = setup(LIMIT - 1);
  try {
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(controller.newTerminal()).toBe(false);
    // 바꿔 열지 않는 실패 — 창은 실패로 남고 자리는 비어 있다.
    finish(new RpcClientError("JOURNAL_LIMIT", "journal open failed"));
    await vi.waitFor(() => expect(panes()[0].phase).toBe("failed"));
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(2));
  } finally { controller.dispose(); }
});

it("counts a terminal once after it has started", async () => {
  const { controller, launches, refused, finish } = setup(LIMIT - 3);
  try {
    expect(controller.newTerminal()).toBe(true);
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    finish();
    await vi.waitFor(() => expect(panes()[0].sessionId).toBe("s-1"));
    // 30개가 살아 있다 — 두 자리가 남았고, 둘이 시작 중이면 셋째는 보내지 않는다.
    expect([controller.newTerminal(), controller.newTerminal(), controller.newTerminal()]).toEqual([true, true, false]);
    expect(toast()).toBe(limitToast);
    await vi.waitFor(() => expect(launches).toHaveLength(3));
    finish();
    finish();
    await vi.waitFor(() => expect(panes().filter(pane => pane.sessionId).length).toBe(3));
    expect(controller.newTerminal()).toBe(false);
    await settle();
    expect(launches).toHaveLength(3);
    expect(refused).toHaveLength(0);
  } finally { controller.dispose(); }
});

it("counts a start in flight only against its own host", () => {
  const { controller } = setup(LIMIT - 1);
  useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "tab", title: "Terminal", root: null }], activeTabId: "tab" });
  try {
    // 다른 호스트에서 시작 중인 터미널은 이 컴퓨터의 자리를 차지하지 않는다.
    expect(controller.createFirstPane("tab", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(true);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: "local" })).toBe(true);
    // 이제 이 컴퓨터는 31개 + 시작 중 1개다. 다른 호스트는 시작 중 1개뿐이라 더 열 수 있다.
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: "local" })).toBe(false);
    expect(toast()).toBe(limitToast);
    expect(controller.splitFocused("row", undefined, { deferLaunch: true, hostId: REMOTE })).toBe(true);
    expect(panes()).toHaveLength(3);
  } finally { controller.dispose(); }
});
