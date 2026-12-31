import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { AttachParams } from "../../generated/AttachParams";
import type { DaemonClient, DaemonEvent, DaemonEventListener } from "../daemon/client";
import { lastTransportStatus, publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { MockDaemonClient } from "../daemon/mockClient";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import { RpcClientError } from "../daemon/client";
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

describe("SessionController transport recovery", () => {
  afterEach(() => vi.useRealTimers());

  it("연결이 끊겼다 돌아와도 복구가 시작되기 전에는 pane을 미리 replaying으로 끄지 않는다", async () => {
    vi.useFakeTimers();
    const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    let healthy = true;
    let generation = 0;
    let releaseReconnect: (() => void) | undefined;
    const reconnectTransport = vi.fn(() => new Promise<void>((resolve) => {
      releaseReconnect = () => {
        healthy = true;
        generation += 1;
        resolve();
      };
    }));
    let attachCount = 0;
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      systemSnapshot: async () => ({
        ...baseSnapshot,
        workloads: [
          { workload_id: "workload-1", session_id: "session-1", state: "RUNNING", last_error_code: null, title: "shell", cwd: "/tmp" },
          { workload_id: "workload-2", session_id: "session-2", state: "RUNNING", last_error_code: null, title: "shell", cwd: "/tmp" },
        ],
      }),
      interventionList: async () => [],
      // 빈 저널(last_seq 0) — attach가 끝나면 곧바로 live가 된다.
      sessionAttach: async () => {
        attachCount += 1;
        return { epoch: `epoch-${attachCount}`, replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 };
      },
      sessionResize: async () => ({ cols: 80, rows: 24 }),
      sessionAck: () => undefined,
      sessionFocus: async () => ({ focused_session_ids: [] }),
      transportStatus: async () => ({ controlAlive: healthy, dataAlive: healthy, generation }),
      reconnectTransport,
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({
      createTerminal: () => terminalLike(),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
    });
    const pane = (leafId: string, viewId: string, sessionId: string, workloadId: string) => ({
      leafId,
      viewId,
      sessionId,
      workloadId,
      title: "shell",
      cwd: "/tmp",
      phase: "replaying" as const,
      error: null,
      usage: null,
      flowBlocked: false,
    });
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "tab1", root: { kind: "leaf", id: "leaf-1", view_id: "view-1", session_id: "session-1" } },
        { kind: "terminal", id: "tab-2", title: "tab2", root: { kind: "leaf", id: "leaf-2", view_id: "view-2", session_id: "session-2" } },
      ],
      activeTabId: "tab-1",
      focusedLeafId: "leaf-1",
      panes: {
        "leaf-1": pane("leaf-1", "view-1", "session-1", "workload-1"),
        "leaf-2": pane("leaf-2", "view-2", "session-2", "workload-2"),
      },
      revision: 0,
    });
    const controller = new SessionController({ client, registry, platform: "darwin" });

    try {
      controller.start();
      await flush(4);
      expect(attachCount).toBe(2);
      expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("live");
      expect(useWorkbenchStore.getState().panes["leaf-2"].phase).toBe("live");

      // 첫 와치독 턴: 건전한 generation 기준을 세운다.
      await vi.advanceTimersByTimeAsync(2000);
      healthy = false;
      await vi.advanceTimersByTimeAsync(2000);

      // 재접속이 대기 중이다 — 아직 복구가 시작되지 않았으므로 어떤 pane도
      // 미리 "replaying"으로 꺼지지 않는다(한 번에 전부 깜빡이는 회귀 방지).
      expect(reconnectTransport).toHaveBeenCalledTimes(1);
      expect(attachCount).toBe(2);
      expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("live");
      expect(useWorkbenchStore.getState().panes["leaf-2"].phase).toBe("live");

      // 재접속이 끝나면 pane마다 다시 붙어 live로 돌아간다.
      releaseReconnect!();
      await flush(32);
      expect(attachCount).toBe(4);
      expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("live");
      expect(useWorkbenchStore.getState().panes["leaf-2"].phase).toBe("live");
    } finally {
      controller.dispose();
    }
  });

  it.each(["claude", "codex", "opencode"].flatMap(agent =>
    ["pipe", "restart", "exit", "replace", "close", "disposed"].map(cause => ({ agent, cause }))
  ))("$agent recovery: $cause", async ({ agent, cause }) => {
    const restarted = cause === "restart";
    const delayed = ["replace", "close", "disposed"].includes(cause);
    vi.useFakeTimers();
    const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    const listeners = new Set<DaemonEventListener>();
    let attachCount = 0;
    let generation = 0;
    let healthy = true;
    const reconnectTransport = vi.fn(async () => {
      healthy = true;
      generation += 1;
    });
    const record = {
      id: "record-1", workload_id: "workload-1", pty_session_id: "session-1",
      agent, agent_session_id: "known-session-1", cwd: "/tmp", program: `/opt/bin/${agent}`, active: false,
    } as AgentSessionRecord;
    let resolveList: ((records: AgentSessionRecord[]) => void) | undefined;
    const agentSessionList = vi.fn(() => delayed
      ? new Promise<AgentSessionRecord[]>(resolve => { resolveList = resolve; })
      : Promise.resolve([record]));
    const workloadLaunch = vi.fn();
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
        workloads: [{
          workload_id: "workload-1",
          session_id: "session-1",
          state: restarted && generation ? "INTERRUPTED" : "RUNNING",
          last_error_code: restarted && generation ? "DAEMON_RESTART" : null,
          title: "shell",
          cwd: "/tmp",
        }],
      }),
      interventionList: async () => [],
      agentSessionList,
      workloadLaunch,
      sessionAttach: async (_params: AttachParams) => {
        attachCount += 1;
        const epoch = `epoch-${attachCount}`;
        queueMicrotask(() => {
          const event = {
            kind: "session.output",
            payload: {
              session_id: "session-1",
              epoch,
              seq: "1",
              kind: "output",
              data_b64: "",
              raw_len: 0,
            },
          } as DaemonEvent;
          for (const listener of listeners) listener(event);
        });
        return { epoch, replay_from_seq: "1", last_seq: "1", cols: 80, rows: 24 };
      },
      sessionResize: async () => ({ cols: 80, rows: 24 }),
      sessionAck: () => undefined,
      sessionFocus: async () => ({ focused_session_ids: [] }),
      transportStatus: async () => ({ controlAlive: healthy, dataAlive: healthy, generation }),
      reconnectTransport,
    } as unknown as DaemonClient;
    const reset = vi.fn();
    const terminal: TerminalLike = {
      open: () => undefined,
      write: (_data, callback) => callback?.(),
      resize: () => undefined,
      reset,
      dispose: () => undefined,
      onData: () => ({ dispose: () => undefined }),
      hasSelection: () => false,
      getSelection: () => "",
      attachCustomKeyEventHandler: () => undefined,
      loadAddon: () => undefined,
      element: null,
    };
    const registry = new TerminalRegistry({
      createTerminal: () => terminal,
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
    });
    useWorkbenchStore.setState({
      tabs: [{
        kind: "terminal",
        id: "tab-1",
        title: "tab",
        root: { kind: "leaf", id: "leaf-1", view_id: "view-1", session_id: "session-1" },
      }],
      activeTabId: "tab-1",
      focusedLeafId: "leaf-1",
      panes: {
        "leaf-1": {
          leafId: "leaf-1",
          viewId: "view-1",
          sessionId: "session-1",
          workloadId: "workload-1",
          title: "shell",
          cwd: "/tmp",
          phase: "replaying",
          error: null,
          usage: null,
          flowBlocked: false,
        },
      },
      revision: 0,
    });
    const controller = new SessionController({ client, registry, platform: "darwin" });

    controller.start();
    await flush(4);
    expect(attachCount).toBe(1);
    expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("live");

    if (cause === "exit" || delayed) {
      controller.handleEvent({ kind: "session.exited", payload: {
        session_id: "session-1", exit_code: 137, reason: "process_exit", descendants_remaining: false,
      } } as DaemonEvent);
      expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("exited");
      if (cause === "replace") {
        useWorkbenchStore.setState(s => ({ panes: { ...s.panes, "leaf-1": {
          ...s.panes["leaf-1"], viewId: "new-view", sessionId: "new-session", workloadId: "new-workload", phase: "live",
        } } }));
      }
      if (cause === "close") useWorkbenchStore.getState().applyClose("leaf-1");
      if (cause === "disposed") controller.dispose();
      if (delayed) {
        expect(resolveList).toBeDefined();
        resolveList!([record]);
      }
      await flush();
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      if (delayed) expect(pane?.resume ?? null).toBeNull();
      else expect(pane.resume?.agentSessionId).toBe("known-session-1");
      expect(agentSessionList).toHaveBeenCalledWith({ workload_id: "workload-1", pty_session_id: "session-1", limit: 1 });
      expect(workloadLaunch).not.toHaveBeenCalled();
      controller.dispose();
      return;
    }

    // First watchdog pass establishes the healthy generation baseline.
    await vi.advanceTimersByTimeAsync(2000);
    healthy = false;
    await vi.advanceTimersByTimeAsync(2000);
    await flush();

    expect(reconnectTransport).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(restarted ? 0 : 1);
    expect(attachCount).toBe(restarted ? 1 : 2);
    expect(useWorkbenchStore.getState().revision).toBe(1);
    expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe(restarted ? "exited" : "live");
    if (restarted) {
      expect(useWorkbenchStore.getState().panes["leaf-1"].error).toBeTruthy();
      expect(useWorkbenchStore.getState().workloads[0].state).toBe("INTERRUPTED");
      expect(useWorkbenchStore.getState().panes["leaf-1"].resume?.agentSessionId).toBe("known-session-1");
      expect(workloadLaunch).not.toHaveBeenCalled();
      healthy = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(attachCount).toBe(1);
      expect(reset).not.toHaveBeenCalled();
    }
    controller.dispose();
  });

  /**
   * 일반 셸 창들(에이전트 기록 없음)이 붙은 채 연결이 끊기는 harness. `restarted`이면 재접속한
   * 데몬이 그 작업들을 DAEMON_RESTART로 끝났다고 알리고, attach는 끝난 세션의 저널을 재생한다.
   */
  async function shellRestartHarness(options: {
    sessions: string[];
    restarted: boolean;
    exitedWhileDisconnected?: boolean;
    agentRecord?: AgentSessionRecord;
    reconnectFails?: Error;
    /** 재접속 뒤 처음 이만큼의 스냅샷·attach는 시간 초과로 실패한다. */
    snapshotTimeouts?: number;
    attachTimeouts?: number;
  }) {
    vi.useFakeTimers();
    const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    const listeners = new Set<DaemonEventListener>();
    let generation = 0;
    let healthy = true;
    const reconnectTransport = vi.fn(async () => {
      if (options.reconnectFails) throw options.reconnectFails;
      healthy = true;
      generation += 1;
    });
    const ended = () => (options.restarted || options.exitedWhileDisconnected) && generation > 0;
    const transportStatus = vi.fn<NonNullable<DaemonClient["transportStatus"]>>(async () => ({
      controlAlive: healthy, dataAlive: healthy, generation, daemonOutdated: false,
    }));
    const agentSessionList = vi.fn(async () => options.agentRecord ? [options.agentRecord] : []);
    let attachCount = 0;
    let snapshotTimeouts = 0;
    let attachTimeouts = 0;
    const timedOut = () => new RpcClientError("BUSY", "rpc timed out", true);
    const client = {
      events: {
        subscribe(listener: DaemonEventListener) {
          listeners.add(listener);
          return { dispose: () => listeners.delete(listener) };
        },
      },
      systemSnapshot: async () => {
        if (generation > 0 && snapshotTimeouts < (options.snapshotTimeouts ?? 0)) {
          snapshotTimeouts += 1;
          throw timedOut();
        }
        return {
          ...baseSnapshot,
          revision: generation ? 1 : 100,
          workloads: options.sessions.map((sessionId) => ({
            workload_id: `w-${sessionId}`, session_id: sessionId,
            state: options.exitedWhileDisconnected && generation ? "FAILED" : ended() ? "INTERRUPTED" : "RUNNING",
            last_error_code: options.restarted && ended() ? "DAEMON_RESTART" : null,
            title: "shell", cwd: "/tmp",
          })),
        };
      },
      interventionList: async () => [],
      agentSessionList,
      sessionDetach: async () => ({}),
      sessionAttach: async (params: AttachParams) => {
        if (generation > 0 && attachTimeouts < (options.attachTimeouts ?? 0)) {
          attachTimeouts += 1;
          throw timedOut();
        }
        attachCount += 1;
        const epoch = `epoch-${attachCount}`;
        queueMicrotask(() => {
          for (const listener of listeners) listener({ kind: "session.output", payload: {
            session_id: params.session_id, epoch, seq: "1", kind: "output", data_b64: "", raw_len: 0,
          } } as DaemonEvent);
        });
        return { epoch, replay_from_seq: "1", last_seq: "1", cols: 80, rows: 24, exited: ended() };
      },
      sessionResize: async () => ({ cols: 80, rows: 24 }),
      sessionAck: () => undefined,
      sessionFocus: async () => ({ focused_session_ids: [] }),
      transportStatus,
      reconnectTransport,
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({
      createTerminal: () => terminalLike(),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
    });
    const leaves = options.sessions.map((sessionId) => `leaf-${sessionId}`);
    useWorkbenchStore.setState({
      tabs: options.sessions.map((sessionId) => ({
        kind: "terminal" as const, id: `tab-${sessionId}`, title: "tab",
        root: { kind: "leaf" as const, id: `leaf-${sessionId}`, view_id: `view-${sessionId}`, session_id: sessionId },
      })),
      activeTabId: `tab-${options.sessions[0]}`,
      focusedLeafId: leaves[0],
      panes: Object.fromEntries(options.sessions.map((sessionId) => [`leaf-${sessionId}`, {
        leafId: `leaf-${sessionId}`, viewId: `view-${sessionId}`, sessionId, workloadId: `w-${sessionId}`,
        title: "shell", cwd: "/tmp", phase: "replaying" as const, error: null, usage: null, flowBlocked: false,
      }])),
      revision: 0,
    });
    const controller = new SessionController({ client, registry, platform: "darwin" });
    controller.start();
    await flush(4);
    /** 와치독이 건전한 기준을 세운 뒤 연결이 끊긴 것을 보게 한다. */
    const dropTransport = async () => {
      await vi.advanceTimersByTimeAsync(2000);
      healthy = false;
      await vi.advanceTimersByTimeAsync(2000);
      await flush(32);
    };
    return { controller, client, dropTransport, reconnectTransport, agentSessionList, transportStatus };
  }

  it("연결 단절 중 끝난 AI 터미널도 재접속 뒤 같은 pane에서 대화를 이어서 열 수 있다", async () => {
    const { controller, dropTransport, agentSessionList } = await shellRestartHarness({
      sessions: ["s-1"],
      restarted: false,
      exitedWhileDisconnected: true,
      agentRecord: {
        id: "record-1", workload_id: "w-s-1", pty_session_id: "s-1",
        agent: "claude", agent_session_id: "conversation-1", cwd: "/tmp", active: false,
      } as AgentSessionRecord,
    });
    try {
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("live");
      await dropTransport();
      await flush();
      const pane = useWorkbenchStore.getState().panes["leaf-s-1"];
      expect(pane.phase).toBe("exited");
      expect(agentSessionList).toHaveBeenCalledWith({ workload_id: "w-s-1", pty_session_id: "s-1", limit: 1 });
      expect(pane.resume?.agentSessionId).toBe("conversation-1");
    } finally {
      controller.dispose();
    }
  });

  it("데몬 재시작으로 끝난 일반 셸 창은 저널을 다시 재생한 뒤에도 재시작 사유를 남긴다", async () => {
    const { controller, dropTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: true });
    try {
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("live");
      await dropTransport();
      const pane = useWorkbenchStore.getState().panes["leaf-s-1"];
      expect(pane.phase).toBe("exited");
      expect(pane.error).toBe(t("terminal.session.daemonRestarted"));
    } finally {
      controller.dispose();
    }
  });

  it("데몬 재시작 후 이전 저널 연결 실패가 같은 자리에 다시 연 셸을 덮지 않는다", async () => {
    const { controller, client, dropTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: true });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    let rejectOld!: (error: Error) => void;
    const attach = vi.spyOn(client, "sessionAttach")
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ epoch: "new", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 });
    const launch = vi.fn<DaemonClient["workloadLaunch"]>(async request => ({
      session_id: "s-new", workload_id: "w-new", state: "RUNNING",
      effective_policy: request.policy, missing_capabilities: [],
    }));
    client.workloadLaunch = launch;
    try {
      await dropTransport();
      expect(pane().phase).toBe("exited");
      expect(attach).toHaveBeenCalledTimes(1);
      controller.retryPane("leaf-s-1", { newShell: true });
      controller.retryPane("leaf-s-1", { newShell: true });
      await flush(32);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledTimes(2);
      expect(pane()).toMatchObject({ sessionId: "s-new", phase: "live" });
      rejectOld(new Error("old journal unavailable"));
      await flush(32);
      expect(pane()).toMatchObject({ sessionId: "s-new", phase: "live", error: null });
      await vi.advanceTimersByTimeAsync(1000);
      expect(attach).toHaveBeenCalledTimes(2);
    } finally {
      controller.dispose();
    }
  });

  it("연결 상태 조회만 실패했다 돌아오면 같은 세션을 다시 붙이지 않고 정상 표시를 복원한다", async () => {
    const { controller, client, reconnectTransport, transportStatus } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    try {
      const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
      await vi.advanceTimersByTimeAsync(2000);
      expect(pane().phase).toBe("live");
      const attach = vi.spyOn(client, "sessionAttach");
      transportStatus.mockRejectedValueOnce(new Error("status timeout"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(pane().phase).toBe("detached");
      // 다음 점검 시점에 첫 입력은 응답 대기 중이고 두 번째 입력은 큐에 남아 있다.
      await vi.advanceTimersByTimeAsync(1900);
      let acknowledge!: () => void;
      const pending = new Promise<void>(resolve => { acknowledge = resolve; });
      const sent: string[] = [];
      client.sessionInput = async params => {
        const text = atob(params.data_b64);
        sent.push(text);
        await pending;
        return { input_id: params.input_id, accepted_bytes: text.length };
      };
      controller.pasteText("a", "leaf-s-1");
      await vi.advanceTimersByTimeAsync(40);
      controller.pasteText("b", "leaf-s-1");
      await vi.advanceTimersByTimeAsync(60);
      expect(sent).toEqual(["a"]);
      acknowledge();
      await vi.advanceTimersByTimeAsync(50);
      expect(sent).toEqual(["a", "b"]);
      expect(pane()).toMatchObject({ phase: "live", error: null, sessionId: "s-1", viewId: "view-s-1" });
      expect(reconnectTransport).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("상태 조회가 연속 실패해도 연결 실패와 구분해 알리고 다음 정상 조회에서 안내를 걷는다", async () => {
    const { controller, reconnectTransport, transportStatus } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      await vi.advanceTimersByTimeAsync(2000);
      for (let i = 0; i < 6; i++) {
        transportStatus.mockRejectedValueOnce(new Error("status timeout"));
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(pane()).toMatchObject({ phase: "failed", error: `${t("terminal.session.statusCheckFailed")}: status timeout` });
      await vi.advanceTimersByTimeAsync(2000);
      expect(pane()).toMatchObject({ phase: "live", error: null, sessionId: "s-1" });
      expect(reconnectTransport).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("상태 조회만 연속 실패한 뒤 수동 재시도하면 기존 창을 유지하고 즉시 다시 조회한다", async () => {
    const { controller, client, transportStatus, reconnectTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      await vi.advanceTimersByTimeAsync(2000);
      const viewId = pane().viewId;
      const attach = vi.spyOn(client, "sessionAttach");
      for (let i = 0; i < 6; i++) {
        transportStatus.mockRejectedValueOnce(new Error("status timeout"));
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(pane().phase).toBe("failed");
      transportStatus.mockClear();
      controller.retryPane("leaf-s-1");
      await flush(32);
      expect(pane()).toMatchObject({ phase: "live", error: null, sessionId: "s-1", viewId });
      expect(transportStatus).toHaveBeenCalledOnce();
      expect(reconnectTransport).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it("종료된 제어기의 늦은 재접속 응답이 현재 연결 상태를 덮지 않는다", async () => {
    const { controller, transportStatus } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    const status = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
    let finish!: () => void;
    try {
      await vi.advanceTimersByTimeAsync(2000);
      transportStatus
        .mockResolvedValueOnce({ ...status, controlAlive: false, dataAlive: false, generation: 0 })
        .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(status); }));
      await vi.advanceTimersByTimeAsync(2000);
      controller.dispose();
      const current = { connected: false, generation: 2 };
      publishTransportStatus(current);
      finish();
      await flush(4);
      expect(lastTransportStatus()).toEqual(current);
    } finally {
      controller.dispose();
      resetTransportFeedForTests();
    }
  });

  it.each([
    ["controlAlive", false], ["dataAlive", false],
    ["controlAlive", "false"], ["dataAlive", 1],
  ] as const)("재접속 직후 %s가 %j이면 초안을 차단하고 같은 세션을 한 번만 복구한다", async (channel, value) => {
    const { controller, client, transportStatus, reconnectTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    try {
      const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
      await vi.advanceTimersByTimeAsync(2000);
      expect(pane().phase).toBe("live");
      const attach = vi.spyOn(client, "sessionAttach");
      const status = { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
      transportStatus
        .mockResolvedValueOnce({ ...status, generation: 0, [channel]: value })
        .mockResolvedValueOnce({ ...status, [channel]: value });
      await vi.advanceTimersByTimeAsync(2000);
      client.summaryDraftSend = vi.fn<NonNullable<DaemonClient["summaryDraftSend"]>>(async ({ input_id }) => ({
        input_id, accepted_bytes: 4, queued: false,
      }));
      await expect(controller.sendDraft("leaf-s-1", "pwd", () => true, "1")).rejects.toThrow(t("summary.sendNotReady"));
      expect(client.summaryDraftSend).not.toHaveBeenCalled();
      expect(reconnectTransport).toHaveBeenCalledTimes(1);
      expect(pane().phase).toBe("replaying");
      expect(attach).not.toHaveBeenCalled();
      expect(lastTransportStatus()?.connected).toBe(false);

      // 두 채널이 같은 세대에서 정상화되어도 보류한 복구를 마쳐야 한다.
      await vi.advanceTimersByTimeAsync(2000);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(reconnectTransport).toHaveBeenCalledTimes(1);
      expect(pane()).toMatchObject({ phase: "live", sessionId: "s-1", viewId: "view-s-1", error: null });
      await controller.sendDraft("leaf-s-1", "pwd", () => true, "1");
      expect(client.summaryDraftSend).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
    }
  });

  it("재접속 뒤 스냅샷이 시간 초과해도 창은 실패로 굳지 않고 다음 점검에서 다시 복구한다", async () => {
    const { controller, dropTransport } = await shellRestartHarness({
      sessions: ["s-1", "s-2"], restarted: false, snapshotTimeouts: 1,
    });
    try {
      await dropTransport();
      // 연결은 돌아왔지만 복구가 끝까지 가지 못했다 — 빨간 오버레이가 아니라 재생 중이다.
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("replaying");
      expect(useWorkbenchStore.getState().panes["leaf-s-2"].phase).toBe("replaying");
      // 연결이 살아 보여도(세대 그대로) 다음 점검이 복구를 다시 한다.
      await vi.advanceTimersByTimeAsync(4000);
      await flush(32);
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("live");
      expect(useWorkbenchStore.getState().panes["leaf-s-2"].phase).toBe("live");
    } finally {
      controller.dispose();
    }
  });

  it("복구 중 attach의 출력 채널이 준비되지 않으면 같은 창에 자동으로 다시 붙는다", async () => {
    const { controller, client, dropTransport } = await shellRestartHarness({
      sessions: ["s-1"], restarted: false,
    });
    try {
      const attach = vi.spyOn(client, "sessionAttach").mockRejectedValueOnce({
        code: "INVALID_STATE", message: "data connection is not open", retryable: false,
      });
      await dropTransport();
      const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
      expect(pane().phase).toBe("replaying");
      expect(attach).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      await flush(32);
      expect(attach).toHaveBeenCalledTimes(2);
      expect(attach.mock.calls[1][0]).toMatchObject({ session_id: "s-1", view_id: "view-s-1" });
      expect(pane().phase).toBe("live");
    } finally {
      controller.dispose();
    }
  });

  it("복구 중 attach가 시간 초과하면 실패 오버레이 없이 스스로 다시 붙는다", async () => {
    const { controller, dropTransport } = await shellRestartHarness({
      sessions: ["s-1", "s-2"], restarted: false, attachTimeouts: 3,
    });
    try {
      await dropTransport();
      const phases = () => ["leaf-s-1", "leaf-s-2"].map((leaf) => useWorkbenchStore.getState().panes[leaf].phase);
      expect(phases()).toEqual(["replaying", "replaying"]);
      // 1초·2초 backoff로 다시 붙는 동안 한 번도 실패로 보이지 않는다.
      for (let step = 0; step < 8; step += 1) {
        await vi.advanceTimersByTimeAsync(500);
        await flush(32);
        expect(phases()).not.toContain("failed");
      }
      expect(phases()).toEqual(["live", "live"]);
    } finally {
      controller.dispose();
    }
  });

  it("상태 조회 실패 뒤 실제 단절이 확인되면 같은 창에 재연결 진행을 표시하고 복구한다", async () => {
    const options = { sessions: ["s-1"], restarted: false, reconnectFails: new Error("offline") as Error | undefined };
    const { controller, transportStatus, dropTransport, reconnectTransport } = await shellRestartHarness(options);
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      await vi.advanceTimersByTimeAsync(2000);
      const viewId = pane().viewId;
      transportStatus.mockRejectedValueOnce(new Error("status timeout"));
      await dropTransport();
      expect(reconnectTransport).toHaveBeenCalledOnce();
      expect(pane()).toMatchObject({ phase: "replaying", recoveringTransport: true, error: null, viewId });

      options.reconnectFails = undefined;
      await vi.advanceTimersByTimeAsync(2000);
      expect(reconnectTransport).toHaveBeenCalledTimes(2);
      expect(pane()).toMatchObject({ phase: "live", recoveringTransport: false, error: null, viewId, sessionId: "s-1" });
    } finally {
      controller.dispose();
    }
  });

  it("상태 조회가 연속 실패한 뒤 실제 재접속이 시작되면 응답을 기다리는 동안 이전 오류를 걷는다", async () => {
    const { controller, transportStatus, reconnectTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    let finish!: () => void;
    try {
      await vi.advanceTimersByTimeAsync(2000);
      for (let i = 0; i < 6; i++) {
        transportStatus.mockRejectedValueOnce(new Error("status timeout"));
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(pane()).toMatchObject({ phase: "failed", error: `${t("terminal.session.statusCheckFailed")}: status timeout` });

      transportStatus.mockResolvedValueOnce({ controlAlive: true, dataAlive: false, generation: 0, daemonOutdated: false });
      reconnectTransport.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(2000);
      expect(reconnectTransport).toHaveBeenCalledOnce();
      expect(pane()).toMatchObject({ phase: "replaying", recoveringTransport: true, error: null });

      finish();
      await flush(32);
      expect(pane()).toMatchObject({ phase: "live", recoveringTransport: false, error: null });
    } finally {
      controller.dispose();
    }
  });

  it("로컬 재접속 연속 실패 후 수동 재시도는 대기 없이 같은 창의 연결을 복구한다", async () => {
    const options = { sessions: ["s-1"], restarted: false, reconnectFails: new Error("offline") as Error | undefined };
    const { controller, dropTransport, reconnectTransport, client } = await shellRestartHarness(options);
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      const viewId = pane().viewId;
      await dropTransport();
      for (let i = 0; i < 40 && pane().phase !== "failed"; i++) {
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(reconnectTransport).toHaveBeenCalledTimes(6);
      expect(pane()).toMatchObject({ phase: "failed", error: `${t("terminal.session.attachFailed")}: offline` });
      const snapshot = vi.spyOn(client, "systemSnapshot");
      controller.retryPane("leaf-s-1");
      await flush(32);
      expect(reconnectTransport).toHaveBeenCalledTimes(7);
      expect(snapshot).not.toHaveBeenCalled();
      expect(pane().phase).toBe("failed");

      options.reconnectFails = undefined;
      controller.retryPane("leaf-s-1");
      await flush(32);
      expect(reconnectTransport).toHaveBeenCalledTimes(8);
      expect(snapshot).toHaveBeenCalledOnce();
      expect(pane()).toMatchObject({ phase: "live", error: null, viewId, sessionId: "s-1" });
    } finally {
      controller.dispose();
    }
  });

  it("재접속이 오래 실패해 실패로 보이는 창에는 연결 복구 중임을 남기고, 다시 붙으면 지운다", async () => {
    const options = { sessions: ["s-1", "s-2"], restarted: false, reconnectFails: new Error("offline") as Error | undefined };
    const { controller, dropTransport } = await shellRestartHarness(options);
    const panes = () => useWorkbenchStore.getState().panes;
    try {
      await dropTransport();
      // 조용히 다시 시도하는 동안에는 화면 복원 단계의 "다시 연결 중"이다.
      expect(panes()["leaf-s-1"]).toMatchObject({ phase: "replaying", recoveringTransport: true });
      for (let i = 0; i < 40 && panes()["leaf-s-1"].phase !== "failed"; i++) {
        await vi.advanceTimersByTimeAsync(2000);
      }
      // 실패로 보여도 끊긴 것은 연결이다 — 세션이 끝난 실패(탭의 "끝난 터미널", 자동 입력 대상 제외)와 구분된다.
      for (const session of options.sessions) {
        expect(panes()[`leaf-${session}`]).toMatchObject({ phase: "failed", recoveringTransport: true, sessionId: session });
      }
      options.reconnectFails = undefined;
      controller.retryPane("leaf-s-1");
      await flush(32);
      for (const session of options.sessions) {
        expect(panes()[`leaf-${session}`]).toMatchObject({ phase: "live", error: null, recoveringTransport: false, sessionId: session });
      }
    } finally {
      controller.dispose();
    }
  });

  it("연결은 돌아왔는데 다시 붙기만 계속 시간 초과하면 실패로 보여도 다시 붙는 중임을 남기고, 붙으면 지운다", async () => {
    // 여덟 번까지는 조용히(1·2·4·8·15·15·15·15초), 아홉 번째 실패부터 사유를 보이되 15초마다 계속 붙는다.
    const { controller, dropTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false, attachTimeouts: 9 });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      // 창이 붙은 지 10초가 지난 평소 상태에서 시작한다.
      await vi.advanceTimersByTimeAsync(12_000);
      await dropTransport();
      expect(pane().phase).toBe("replaying");
      for (let second = 0; second < 100 && pane().phase !== "failed"; second++) await vi.advanceTimersByTimeAsync(1000);
      // 연결은 살아 있다 — 끊긴 것은 이 창의 다시 붙기뿐이고, 세션이 끝났다는 답은 온 적이 없다.
      expect(lastTransportStatus()).toMatchObject({ connected: true });
      expect(pane()).toMatchObject({ phase: "failed", recoveringTransport: true, sessionId: "s-1" });
      expect(pane().error).toContain("rpc timed out");
      await vi.advanceTimersByTimeAsync(15_000);
      await flush(32);
      expect(pane()).toMatchObject({ phase: "live", error: null, recoveringTransport: false, sessionId: "s-1" });
    } finally {
      controller.dispose();
    }
  });

  it("다시 붙기를 되풀이하다 세션이 없다는 답을 받으면 다시 붙는 중 표시 없이 실패로 끝난다", async () => {
    const { controller, client, dropTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false, attachTimeouts: 9 });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      await vi.advanceTimersByTimeAsync(12_000);
      await dropTransport();
      for (let second = 0; second < 100 && pane().phase !== "failed"; second++) await vi.advanceTimersByTimeAsync(1000);
      expect(pane()).toMatchObject({ phase: "failed", recoveringTransport: true });
      const attach = vi.spyOn(client, "sessionAttach").mockRejectedValue(new RpcClientError("INVALID_ARGUMENT", "unknown session", false));
      await vi.advanceTimersByTimeAsync(15_000);
      await flush(32);
      expect(attach).toHaveBeenCalledOnce();
      expect(pane()).toMatchObject({ phase: "failed", recoveringTransport: false });
      expect(pane().error).toContain("unknown session");
      // 끝난 실패는 스스로 다시 붙지 않는다.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attach).toHaveBeenCalledOnce();
    } finally {
      controller.dispose();
    }
  });

  it("붙은 지 10초가 안 된 창의 다시 붙기가 지연돼도 재시도 예약을 지우지 않고 끝내 다시 붙는다", async () => {
    // 복구 직후와 1·2·4초 뒤 네 번 시간 초과하고 다섯 번째(8초 뒤)에 붙는다. 창이 처음 붙은 지 10초째,
    // "정상으로 10초를 버텼다"는 타이머가 그 사이에 만료된다 — 복구 중인 창의 다음 재시도를 지우면 창이 굳는다.
    const { controller, client, dropTransport } = await shellRestartHarness({ sessions: ["s-1"], restarted: false, attachTimeouts: 4 });
    const pane = () => useWorkbenchStore.getState().panes["leaf-s-1"];
    try {
      expect(pane().phase).toBe("live");
      const attach = vi.spyOn(client, "sessionAttach");
      await dropTransport(); // 4초째: 연결은 돌아왔고 첫 다시 붙기가 시간 초과했다.
      expect(pane().phase).toBe("replaying");
      expect(attach).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8_000); // 12초째: 5·7·11초의 재시도가 모두 시간 초과했다.
      expect(attach).toHaveBeenCalledTimes(4);
      expect(pane().phase).toBe("replaying");
      await vi.advanceTimersByTimeAsync(8_000); // 20초째: 19초의 재시도가 붙었다.
      await flush(32);
      expect(attach).toHaveBeenCalledTimes(5);
      expect(pane()).toMatchObject({ phase: "live", error: null, sessionId: "s-1" });

      // 정상으로 10초를 버틴 뒤에는 예전처럼 횟수를 지운다 — 다음 지연은 다시 1초 뒤에 붙는다(지우지 않았다면 15초 뒤).
      await vi.advanceTimersByTimeAsync(11_000);
      attach.mockRejectedValueOnce(new RpcClientError("BUSY", "rpc timed out", true));
      await dropTransport();
      await vi.advanceTimersByTimeAsync(1_000);
      await flush(32);
      expect(attach).toHaveBeenCalledTimes(7);
      expect(pane().phase).toBe("live");
    } finally {
      controller.dispose();
    }
  });

  it("재접속이 실패해도 이미 끝난 창의 종료 오버레이는 실패로 덮지 않는다", async () => {
    const { controller, dropTransport, reconnectTransport } = await shellRestartHarness({
      sessions: ["s-1", "s-2"],
      restarted: false,
      reconnectFails: new Error("daemon endpoint was not reachable within the timeout"),
    });
    try {
      controller.handleEvent({ kind: "session.exited", payload: {
        session_id: "s-2", exit_code: 137, reason: "process_exit", descendants_remaining: false,
      } } as DaemonEvent);
      await flush();
      expect(useWorkbenchStore.getState().panes["leaf-s-2"].phase).toBe("exited");
      await dropTransport();
      expect(reconnectTransport).toHaveBeenCalled();
      // 잠깐의 재접속 실패는 실패 오버레이가 아니다 — 계속 다시 시도한다.
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("replaying");
      expect(useWorkbenchStore.getState().panes["leaf-s-2"].phase).toBe("exited");
      // 한동안(잇단 backoff) 계속 실패하면 그때 사유를 보인다. 끝난 창은 그대로다.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await flush(32);
      expect(useWorkbenchStore.getState().panes["leaf-s-1"].phase).toBe("failed");
      expect(useWorkbenchStore.getState().panes["leaf-s-2"].phase).toBe("exited");
    } finally {
      controller.dispose();
    }
  });
});

describe("SessionController gateway policy", () => {
  afterEach(() => {
    vi.useRealTimers();
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
  });

  /** 호출 순서를 기록하는 최소 클라이언트. gatewaySetPolicy 동작만 바꿔 끼운다. */
  async function policyHarness(setPolicy: (params: unknown) => Promise<unknown>) {
    const baseSnapshot = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    const calls: string[] = [];
    const policies: unknown[] = [];
    let generation = 0;
    const client = {
      events: { subscribe: () => ({ dispose: () => undefined }) },
      systemSnapshot: async () => {
        calls.push("snapshot");
        return { ...baseSnapshot, workloads: [] };
      },
      interventionList: async () => [],
      sessionFocus: async () => ({ focused_session_ids: [] }),
      gatewaySetPolicy: (params: unknown) => {
        calls.push("policy");
        policies.push(params);
        return setPolicy(params);
      },
      transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation }),
      reconnectTransport: async () => undefined,
    } as unknown as DaemonClient;
    const registry = new TerminalRegistry({
      createTerminal: () => terminalLike(),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
    });
    useWorkbenchStore.setState({ tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, revision: 0 });
    const controller = new SessionController({ client, registry, platform: "darwin" });
    return { controller, calls, policies, restartDaemon: () => { generation += 1; } };
  }

  it("붙을 때 저장된 정책 전체를 복원보다 먼저 적용하고, 데몬 재시작 뒤 다시 적용한다", async () => {
    vi.useFakeTimers();
    usePreferences.setState({ gatewayObservability: true, gatewayBlocked: true, gatewayPoolStrategy: "fill_first" });
    const { controller, calls, policies, restartDaemon } = await policyHarness(async (params) => params);
    try {
      controller.start();
      await controller.restoreWorkspace();
      expect(calls).toEqual(["policy", "snapshot"]);
      expect(policies[0]).toEqual({ enabled: true, blocked: true, pool_strategy: "fill_first" });

      // 첫 와치독 턴은 generation 기준만 세운다 — 정책을 다시 보내지 않는다.
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls.filter((call) => call === "policy")).toHaveLength(1);

      // 데몬 재시작(generation 변경) → 정책이 기본값으로 돌아갔으니 다시 적용.
      restartDaemon();
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls.filter((call) => call === "policy")).toHaveLength(2);
      expect(policies[1]).toEqual({ enabled: true, blocked: true, pool_strategy: "fill_first" });
    } finally {
      controller.dispose();
    }
  });

  it("구 데몬이 METHOD_NOT_FOUND로 거절해도 복원은 그대로 진행한다", async () => {
    const { controller, calls } = await policyHarness(async () => {
      throw new RpcClientError("METHOD_NOT_FOUND" as never, "gateway.set_policy");
    });
    try {
      controller.start();
      await expect(controller.restoreWorkspace()).resolves.toBeUndefined();
      expect(calls).toEqual(["policy", "snapshot"]);
    } finally {
      controller.dispose();
    }
  });
});
