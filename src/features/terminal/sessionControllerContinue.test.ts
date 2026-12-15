/**
 * 끝난 일반 터미널을 이어서 열 때(최근 종료의 터미널 연결·창의 재실행)의 계약:
 * 1) 셸이 마지막으로 알린 경로(OSC 7이 갱신한 pane cwd)에서 연다.
 * 2) 그 경로가 사라졌으면(CWD_UNAVAILABLE) 가까운 상위 경로 → 처음 실행한 경로 →
 *    프로젝트 root → home → 뿌리 순으로 열고 알린다(04-ui §2-4).
 * 3) 경로가 아니라 셸이 뜨지 못하면(SPAWN_FAILED) 같은 경로에서 기본 셸로 바꿔 열어 본다.
 *    에이전트 대화 재개는 경로도 셸도 바꾸지 않고 사유를 남긴다.
 * 4) 보존한 화면에서 잇는 새 PTY는 지금 격자 크기로 시작한다(80×24로 접었다 펴지 않게).
 * 5) 끝난 세션에 붙어 있던 view는 데몬에서 뗀다(출력 펌프·저널 보존이 풀리게).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { AgentResumeInfo } from "../agentSessions/types";
import type { DaemonClient } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";
import { handoffPrompt, handoffSource } from "./handoff";
import { setInputIssue } from "./inputHealth";
import { TerminalRegistry, type TerminalLike } from "./registry";
import type { HostClientManager } from "../bridge/hostClients";

const ROOT = "/work/iyagi";
const HOME = "/home/me";
const LAST_CWD = `${ROOT}/crates/iyagi-termd`;
const LAST_PARENT = `${ROOT}/crates`;

function fakeTerminal(): TerminalLike & { rows: number } {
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
    // 재생한 화면이 그려진 xterm의 지금 격자.
    cols: 132,
    rows: 40,
  };
}

interface Probe {
  client: DaemonClient;
  launches: LaunchRequest[];
  detaches: Array<{ session_id: string; view_id: string }>;
}

function probe(options: {
  missingCwds?: string[];
  failWith?: RpcClientError;
  failFor?: (request: LaunchRequest) => RpcClientError | null;
} = {}): Probe {
  const launches: LaunchRequest[] = [];
  const detaches: Array<{ session_id: string; view_id: string }> = [];
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    agentSessionList: async () => [],
    workloadLaunch: async (request: LaunchRequest) => {
      launches.push(request);
      if (options.failWith) throw options.failWith;
      const failure = options.failFor?.(request);
      if (failure) throw failure;
      if (options.missingCwds?.includes(request.cwd)) {
        throw new RpcClientError("CWD_UNAVAILABLE", "cwd cannot be canonicalized");
      }
      return { session_id: `s-${launches.length}`, workload_id: `w-${launches.length}` };
    },
    // 새 PTY에 붙는 일은 이 계약 밖이다 — 응답 없이 둔다.
    sessionAttach: () => new Promise(() => undefined),
    sessionDetach: async (params: { session_id: string; view_id: string }) => {
      detaches.push(params);
      return { detached: true as const };
    },
  } as unknown as DaemonClient;
  return { client, launches, detaches };
}

function exitedPane(overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId: "leaf-1",
    viewId: "view-1",
    sessionId: "s-old",
    workloadId: "w-old",
    title: "zsh",
    cwd: LAST_CWD,
    phase: "exited",
    error: null,
    usage: null,
    flowBlocked: false,
    ...overrides,
  };
}

function seed(pane: PaneMeta): void {
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "탭 1", root: makeLeaf(pane.leafId, pane.viewId, pane.sessionId) }],
    panes: { [pane.leafId]: pane },
    activeTabId: "tab-1",
    focusedLeafId: pane.leafId,
    // 처음 실행한 경로는 프로젝트 root였다.
    workloads: [{
      workload_id: "w-old", session_id: "s-old", state: "CANCELLED", mode: "shell", priority: 1, title: "zsh",
      cwd: ROOT, program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
      root_exited: true, cancel_requested: false, connection: "attached",
    } as unknown as WorkloadSummary],
    workloadMemory: {},
    queue: [],
    revision: 0,
    modal: null,
    toast: null,
  });
}

function controllerFor(client: DaemonClient, hosts?: HostClientManager, createTerminal: () => TerminalLike = fakeTerminal): SessionController {
  const registry = new TerminalRegistry({
    createTerminal,
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  registry.acquire("view-1");
  return new SessionController({ client, hosts, registry, platform: "darwin", config: { projectRoot: ROOT, home: HOME } });
}

const pane = () => useWorkbenchStore.getState().panes["leaf-1"];

beforeEach(() => {
  useWorkbenchStore.setState({ tabs: [], panes: {}, workloads: [], workloadById: new Map(),
    workloadBySession: new Map(), toast: null, modal: null });
});

describe("최근 종료의 터미널 연결: 끝난 일반 터미널을 그 자리에서 잇기", () => {
  it("셸이 마지막으로 알린 경로에서 지금 화면 크기로 시작하고, 끝난 세션의 view는 데몬에서 뗀다", async () => {
    const { client, launches, detaches } = probe();
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().sessionId).toBe("s-1"));
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({ cwd: LAST_CWD, cols: 132, rows: 40 });
      expect(detaches).toEqual([{ session_id: "s-old", view_id: "view-1" }]);
      expect(pane().viewId).toBe("view-1"); // 보존한 화면 아래에서 잇는다
      expect(useWorkbenchStore.getState().toast).toBeNull();
    } finally { controller.dispose(); }
  });

  it("이전 세션의 출력 흐름 제어 상태는 새 PTY로 잇기 전에 해제한다", async () => {
    const { client } = probe();
    seed(exitedPane({ flowBlocked: true }));
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      expect(pane().phase).toBe("starting");
      expect(pane().flowBlocked).toBe(false);
    } finally { controller.dispose(); }
  });

  it("마지막 경로가 사라졌으면 가장 가까운 상위 경로에서 새 요청으로 열고 알린다", async () => {
    const { client, launches } = probe({ missingCwds: [LAST_CWD] });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().sessionId).toBe("s-2"));
      expect(launches.map(request => request.cwd)).toEqual([LAST_CWD, LAST_PARENT]);
      expect(launches[1].request_id).not.toBe(launches[0].request_id);
      expect(pane().cwd).toBe(LAST_PARENT);
      expect(pane().phase).not.toBe("failed");
      expect(useWorkbenchStore.getState().toast).toBe(
        t("terminal.session.cwdFallback", { from: LAST_CWD, cwd: LAST_PARENT }),
      );
    } finally { controller.dispose(); }
  });

  it("상위 경로도 사라졌으면 더 위로 올라가 처음 실행한 경로(프로젝트 root)에서 연다", async () => {
    const { client, launches } = probe({ missingCwds: [LAST_CWD, LAST_PARENT] });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().sessionId).toBe("s-3"));
      expect(launches.map(request => request.cwd)).toEqual([LAST_CWD, LAST_PARENT, ROOT]);
      expect(pane().cwd).toBe(ROOT);
    } finally { controller.dispose(); }
  });

  it("권한이 없어 거절된 경로는 그 사유로 알린다", async () => {
    const { client } = probe({
      failFor: request => request.cwd === LAST_CWD
        ? new RpcClientError("CWD_UNAVAILABLE", "cwd is not accessible", false, { reason_code: "cwd_permission_denied" })
        : null,
    });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().sessionId).toBe("s-2"));
      expect(useWorkbenchStore.getState().toast).toBe(
        t("terminal.session.cwdFallbackDenied", { from: LAST_CWD, cwd: LAST_PARENT }),
      );
    } finally { controller.dispose(); }
  });

  it("후보 경로가 모두 없으면 home과 뿌리까지 시도한 뒤 무엇을 못 열었는지 남긴다", async () => {
    const everything = [LAST_CWD, LAST_PARENT, ROOT, HOME, "/"];
    const { client, launches } = probe({ missingCwds: everything });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().phase).toBe("failed"));
      expect(launches.map(request => request.cwd)).toEqual(everything);
      expect(pane().error).toContain(t("terminal.session.cwdUnavailable", { cwd: LAST_CWD }));
      expect(pane().error).toContain("CWD_UNAVAILABLE");
    } finally { controller.dispose(); }
  });

  it("경로가 아니라 셸이 뜨지 못하면 같은 경로에서 기본 셸로 바꿔 열어 보고, 다 실패하면 사유를 남긴다", async () => {
    const { client, launches } = probe({ failWith: new RpcClientError("SPAWN_FAILED", "pty spawn failed") });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      await controller.attachWorkloadTerminal("w-old");
      await vi.waitFor(() => expect(pane().phase).toBe("failed"));
      // 다른 경로로는 가지 않는다 — 셸만 /bin/zsh → /bin/sh로 바꾼다.
      expect(launches.map(request => request.cwd)).toEqual([LAST_CWD, LAST_CWD]);
      expect(launches[0].argv).toContain("/bin/zsh");
      expect(launches[1].argv).toContain("/bin/sh");
      expect(pane().error).toContain(t("terminal.session.spawnFailedHint", { program: "/bin/zsh" }));
    } finally { controller.dispose(); }
  });
});

describe("창의 재실행과 대화 재개", () => {
  it("일반 셸 재실행도 사라진 경로면 대체 경로로 열고 끝난 세션의 view를 뗀다", async () => {
    const { client, launches, detaches } = probe({ missingCwds: [LAST_CWD] });
    seed(exitedPane());
    const controller = controllerFor(client);
    try {
      controller.retryPane("leaf-1");
      await vi.waitFor(() => expect(pane().sessionId).toBe("s-2"));
      expect(launches.map(request => request.cwd)).toEqual([LAST_CWD, LAST_PARENT]);
      expect(detaches).toEqual([{ session_id: "s-old", view_id: "view-1" }]);
    } finally { controller.dispose(); }
  });

  it("에이전트 대화 재개는 대화가 그 경로에 묶여 있어 다른 경로에서 열지 않는다", async () => {
    const { client, launches } = probe({ missingCwds: [ROOT] });
    const resume: AgentResumeInfo = {
      recordId: "rec-1", agent: "claude", agentSessionId: "agent-session-0001",
      cwd: ROOT, title: "iyagi", program: "/opt/bin/claude",
    };
    seed(exitedPane({ resume }));
    const controller = controllerFor(client);
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      expect(launches).toHaveLength(1);
      expect(launches[0].cwd).toBe(ROOT);
      expect(pane().phase).toBe("failed");
      expect(pane().error).toContain(t("terminal.resume.cwdUnavailable", { cwd: ROOT }));
    } finally { controller.dispose(); }
  });

  it("경로를 잃은 대화의 ‘새 셸’은 그 대화 경로의 가까운 상위 경로에서 연다", async () => {
    const { client, launches } = probe({ missingCwds: [ROOT, LAST_CWD] });
    const resume: AgentResumeInfo = {
      recordId: "rec-1", agent: "claude", agentSessionId: "agent-session-0001",
      cwd: ROOT, title: "iyagi", program: "/opt/bin/claude",
    };
    seed(exitedPane({ resume, cwd: null }));
    const controller = controllerFor(client);
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      expect(pane().phase).toBe("failed");
      controller.retryPane("leaf-1", { newShell: true });
      await vi.waitFor(() => expect(pane().sessionId).not.toBeNull());
      // 재개 1번(ROOT, 실패) 뒤 새 셸: ROOT(없음) → home. /work는 뿌리 바로 아래라 건너뛴다.
      expect(launches.map(request => request.cwd)).toEqual([ROOT, ROOT, HOME]);
      expect(launches[1].argv).toContain("/bin/zsh");
    } finally { controller.dispose(); }
  });
});

describe("handoff to a different coding CLI", () => {
  it("attaches a remote handoff on its source host before workload events arrive", async () => {
    const { client: local, launches: localLaunches } = probe();
    const { client: remote, launches: remoteLaunches } = probe();
    const localAttach = vi.fn(() => new Promise<never>(() => undefined));
    const remoteAttach = vi.fn(() => new Promise<never>(() => undefined));
    local.sessionAttach = localAttach;
    remote.sessionAttach = remoteAttach;
    const hosts = { get: (hostId: string) => {
      if (hostId !== "remote") throw new Error(`unexpected host ${hostId}`);
      return remote;
    } } as unknown as HostClientManager;
    const meta = exitedPane({ hostId: "remote", phase: "live", agent: { agent: "claude", pid: 42, detected_at_ms: 1, session_status: "idle" } });
    seed(meta);
    const controller = controllerFor(local, hosts);
    try {
      const source = handoffSource(meta)!;
      const context = { source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "1", last_seq: "8",
        recent: "finish the task", reader_argv: ["/bin/iyagi-termd", "handoff-history"] };
      const target = { kind: "codex", program: "/tools/codex", interpreter: null, provider: "codex", quota: "available",
        selection: { model: "example", effort: "high" } } as const;
      await controller.launchHandoff(source, target, context, "remote-handoff");
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
      expect(remoteLaunches).toHaveLength(1);
      expect(localLaunches).toHaveLength(0);
      const destination = Object.values(useWorkbenchStore.getState().panes).find(item => item.sessionId === "s-1");
      expect(destination).toMatchObject({ hostId: "remote", workloadId: "w-1" });
      expect(remoteAttach).toHaveBeenCalledWith(expect.objectContaining({ session_id: "s-1" }));
      expect(localAttach).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it.each(["kimi", "opencode"] as const)("preserves %s model settings for manual switches and daemon reservations", async kind => {
    const { client, launches } = probe();
    const meta = exitedPane({ phase: "live", agent: { agent: "claude", pid: 42, detected_at_ms: 1, session_status: "idle" } });
    seed(meta);
    const controller = controllerFor(client);
    try {
      const context = { source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "6", last_seq: "8", summary_available: true,
        recent: "private journal excerpt", reader_argv: ["/bin/iyagi-termd", "handoff-history"] };
      const source = handoffSource(meta)!;
      client.sessionHandoff = vi.fn().mockResolvedValue(context);
      client.handoffRules = vi.fn().mockResolvedValue([]);
      const target = { kind, program: "/tools/" + kind, interpreter: null, provider: kind, quota: "available",
        selection: { model: "provider/example", effort: "high" } } as const;
      await controller.reserveHandoff(source, target, "reserved-id", kind === "kimi");
      await controller.reserveHandoff(source, target, "automation-id", false, "rule-id");
      await controller.launchHandoff(source, target, context, "manual-id");
      const action = vi.mocked(client.handoffRules).mock.calls[0][0];
      if (action.action !== "arm") throw Error("missing reservation");
      const launch = launches[0];
      const reservedArgv = kind === "kimi" ? [...launch.argv, "--prompt"] : launch.argv.slice(0, -1);
      expect(action.request).toEqual({ ...launch, request_id: "reserved-id", argv: reservedArgv });
      expect(vi.mocked(client.handoffRules).mock.lastCall?.[0]).toMatchObject({
        action: "arm_automation", rule_id: "rule-id", source_id: source.sessionId,
        request: { request_id: "automation-id", argv: reservedArgv },
      });
      expect(action.after_seq).toBe("5");
      expect(action.summary_language).toMatch(/^(ko|en)$/);
      expect(vi.mocked(client.sessionHandoff).mock.calls.every(args => args[2] === undefined)).toBe(true);
      expect(action.resume_on_exit).toBe(kind === "kimi");
      expect(action.prompt_header).toContain("{last_seq}");
      expect(action.prompt_header).toContain("{reader_argv}");
      expect(JSON.stringify(action)).not.toContain(context.recent);
      if (kind === "kimi") expect(launch.argv).toEqual(["--model", "provider/example"]);
      else expect(launch.argv.at(-1)).toContain(context.recent);
      expect(launch.env_overrides).toEqual(kind === "kimi" ? { KIMI_MODEL_THINKING_EFFORT: "high" } : {});
    } finally { controller.dispose(); }
  });

  const kimiScenarios = ["ready", "early agent", "typed", "pasted", "replaced", "timeout", "trust", "unknown"] as const;
  it.each(kimiScenarios)("delivers the task only to the new, untouched Kimi editor (%s)", async scenario => {
    const { client, launches } = probe();
    const meta = exitedPane({ phase: "live", agent: { agent: "claude", pid: 42, detected_at_ms: 1 } });
    seed(meta);
    useWorkbenchStore.setState({ page: "terminal" });
    const agent = { agent: "kimi", pid: 101, detected_at_ms: 2 };
    if (scenario === "early agent") {
      const state = useWorkbenchStore.getState();
      state.upsertWorkload({ ...state.workloads[0], workload_id: "w-1", session_id: "s-1",
        program: "/tools/kimi", state: "RUNNING", root_exited: false, agent });
    }
    const lines = ["╭────────╮", "│ >      │", "╰────────╯", "Trust this workspace?", "> Yes"];
    let cursorY = 4;
    const events: { onUserInput?: () => void; onData?: (data: string) => void } = {};
    const input: string[] = [];
    client.sessionAttach = async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 });
    client.sessionInput = async ({ input_id, session_id, data_b64 }) => {
      const bytes = base64ToBytes(data_b64);
      input.push(session_id + " " + new TextDecoder().decode(bytes));
      if (scenario === "unknown") throw new RpcClientError("INPUT_OUTCOME_UNKNOWN", "lost reply", false);
      return { input_id, accepted_bytes: bytes.length };
    };
    const controller = controllerFor(client, undefined, () => ({
      ...fakeTerminal(), modes: { bracketedPasteMode: true },
      onData: callback => { events.onData = callback; return { dispose: () => undefined }; },
      _core: { coreService: { onUserInput: (callback: () => void) => {
        events.onUserInput = callback;
        return { dispose: () => undefined };
      } } },
      buffer: { active: { type: "normal", baseY: 0, viewportY: 0, get cursorY() { return cursorY; },
        getLine: y => ({ isWrapped: false, translateToString: () => lines[y] ?? "" }) } },
    }));
    vi.useFakeTimers();
    try {
      const context = { source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "1", last_seq: "8",
        recent: "finish the task\n이전 기록", brief: "summary", reader_argv: ["/bin/iyagi-termd", "handoff-history"] };
      const launch = (requestId: string) => controller.launchHandoff(handoffSource(meta)!, {
        kind: "kimi", provider: "kimi", program: "/tools/kimi", interpreter: null, quota: "unknown",
        selection: { model: "", effort: "" },
      }, context, requestId);
      if (scenario === "ready") {
        const first = launch("manual-id");
        await expect(launch("second-click")).rejects.toThrow(t("handoff.inFlight"));
        await first;
        expect(launches).toHaveLength(1);
      } else await launch("manual-id");
      expect(launches[0]).toMatchObject({ program: "/tools/kimi", cwd: LAST_CWD, argv: [] });
      const store = useWorkbenchStore.getState();
      const dest = Object.values(store.panes).find(p => p.sessionId === "s-1")!;
      if (scenario !== "early agent") store.paneAgent(dest.leafId, agent);
      await vi.advanceTimersByTimeAsync(600);
      expect(useWorkbenchStore.getState().panes[dest.leafId].phase).toBe("live");
      expect(input).toEqual([]);
      if (scenario === "trust") {
        events.onUserInput!();
        events.onData!("\r");
        await vi.advanceTimersByTimeAsync(300);
        const retry = controller.kimiHandoffRetries.getState().get(dest.viewId)!;
        if (!retry.send) throw new Error("Expected a retry after trust input");
        await retry.send(); // Still on the trust screen.
        expect(controller.kimiHandoffRetries.getState().get(dest.viewId)).toBe(retry);
        lines.splice(3);
        cursorY = 1;
        await vi.advanceTimersByTimeAsync(600);
        expect(input).toEqual(["s-1 \r"]);
        const sending = retry.send();
        await retry.send(); // Second click during the readiness check.
        await vi.advanceTimersByTimeAsync(300);
        await sending;
        await retry.send(); // A stale control cannot submit again.
        expect(input).toEqual(["s-1 \r", "s-1 \x1b[200~" + handoffPrompt(context) + "\x1b[201~\r"]);
        expect(launches).toHaveLength(1);
        return;
      }
      if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(input).toEqual([]);
        expect(controller.kimiHandoffRetries.getState().get(dest.viewId)).toMatchObject({
          sessionId: dest.sessionId, workloadId: dest.workloadId,
        });
        controller.dismissKimiHandoff(dest.viewId);
        expect(controller.kimiHandoffRetries.getState().has(dest.viewId)).toBe(false);
        return;
      }
      lines.splice(3);
      cursorY = 1;
      await vi.advanceTimersByTimeAsync(150);
      expect(input).toEqual([]);
      if (scenario === "typed") {
        events.onUserInput!();
        events.onData!("x");
      }
      if (scenario === "early agent") events.onData!("\x1b[?1;2c"); // terminal reply, not user input
      if (scenario === "pasted") controller.pasteText("my draft", dest.leafId);
      if (scenario === "replaced") store.paneSessionAssigned(dest.leafId, "s-other", "w-other");
      await vi.advanceTimersByTimeAsync(1200);
      const task = "s-1 \x1b[200~" + handoffPrompt(context) + "\x1b[201~\r";
      const expected = {
        ready: [task], "early agent": ["s-1 \x1b[?1;2c", task],
        typed: ["s-1 x"], pasted: ["s-1 \x1b[200~my draft\x1b[201~"], replaced: [], unknown: [task],
      };
      expect(input).toEqual(expected[scenario]);
      if (scenario === "unknown") {
        const notice = controller.kimiHandoffRetries.getState().get(dest.viewId);
        expect(notice).toMatchObject({ sessionId: dest.sessionId, workloadId: dest.workloadId });
        expect(notice?.send).toBeUndefined();
      }
      if (scenario === "replaced") {
        expect(controller.kimiHandoffRetries.getState().has(dest.viewId)).toBe(false);
      }
      if (scenario === "typed") {
        const retry = controller.kimiHandoffRetries.getState().get(dest.viewId)!;
        if (!retry.send) throw new Error("Expected a retry after typing");
        const pending = retry.send();
        events.onUserInput!();
        events.onData!("y");
        await vi.advanceTimersByTimeAsync(300);
        await pending;
        expect(input).toEqual(["s-1 x", "s-1 y"]);
        expect(controller.kimiHandoffRetries.getState().get(dest.viewId)).toBe(retry);

        const resumed = retry.send();
        await vi.advanceTimersByTimeAsync(300);
        await resumed;
        expect(input).toEqual(["s-1 x", "s-1 y", task]);
        expect(controller.kimiHandoffRetries.getState().has(dest.viewId)).toBe(false);
      }
    } finally {
      controller.dispose();
      if (scenario === "unknown") setInputIssue("s-1", null);
      vi.useRealTimers();
    }
  });

  it("hands off to Claude Code on the routed provider and stops when the routing changed meanwhile", async () => {
    const meta = exitedPane({ phase: "live", agent: { agent: "codex", pid: 42, detected_at_ms: 1, session_status: "idle" } });
    const reserve = async (claudeProvider: "anthropic" | "zai-coding-plan" | "minimax-m-plan", provider: "claude" | "zai" | "minimax", model = "") => {
      const { client } = probe();
      seed(meta);
      usePreferences.setState({ claudeProvider });
      const controller = controllerFor(client);
      try {
        client.sessionHandoff = vi.fn().mockResolvedValue({ source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "6", last_seq: "8",
          recent: "", reader_argv: [] });
        client.handoffRules = vi.fn().mockResolvedValue([]);
        await controller.reserveHandoff(handoffSource(meta)!, { kind: "claude", program: "/tools/claude", interpreter: null,
          provider, quota: "available", selection: { model, effort: "" } }, "reserved-id", false);
        const action = vi.mocked(client.handoffRules).mock.calls[0][0];
        if (action.action !== "arm") throw Error("missing reservation");
        return action.request.claude_provider;
      } finally { controller.dispose(); }
    };
    try {
      useWorkbenchStore.setState({ claudeProviderRouting: true, claudeMinimaxRouting: true });
      expect(await reserve("anthropic", "claude")).toBeUndefined();
      expect(await reserve("zai-coding-plan", "zai", "glm-5.4")).toEqual({ kind: "zai_coding_plan", main_model: "glm-5.4" });
      expect(await reserve("minimax-m-plan", "minimax")).toEqual({ kind: "minimax_m_plan", main_model: "MiniMax-M4[1m]" });
      expect(await reserve("minimax-m-plan", "minimax", "MiniMax-M3.1-Flash")).toEqual({ kind: "minimax_m_plan", main_model: "MiniMax-M3.1-Flash" });
      // The quota that was checked belongs to another account.
      for (const [routed, checked] of [["minimax-m-plan", "claude"], ["minimax-m-plan", "zai"], ["zai-coding-plan", "minimax"], ["anthropic", "minimax"]] as const) {
        await expect(reserve(routed, checked)).rejects.toThrow();
      }
      useWorkbenchStore.setState({ claudeMinimaxRouting: false });
      await expect(reserve("minimax-m-plan", "minimax")).rejects.toThrow();
    } finally {
      usePreferences.setState({ claudeProvider: "anthropic" });
      useWorkbenchStore.setState({ claudeProviderRouting: false, claudeMinimaxRouting: false });
    }
  });
  it("opens the selected AI beside the source and closes the original pane", async () => {
    const { client, launches, detaches } = probe();
    const meta = exitedPane({ phase: "live", agent: { agent: "claude", pid: 42, detected_at_ms: 1, session_status: "idle" } });
    seed(meta);
    const controller = controllerFor(client);
    try {
      const context = { source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "1", last_seq: "8", summary_available: true,
        recent: "work in progress: finish README.md", reader_argv: ["/bin/iyagi-termd", "handoff-history"] };
      const source = handoffSource(meta)!;
      client.sessionHandoff = vi.fn().mockResolvedValue(context);
      const target = { kind: "codex", program: "/tools/codex", interpreter: null, provider: "codex", quota: "available",
        selection: { model: "example", effort: "high" } } as const;
      expect(await controller.readHandoff(source)).toEqual(context);
      expect(vi.mocked(client.sessionHandoff).mock.calls[0][2]).toBeUndefined();
      const brief = "Completed work\nUpdated the CLI\n\nNext steps\nFinish README.md";
      vi.mocked(client.sessionHandoff).mockResolvedValueOnce({ ...context, brief });
      const confirmed = await controller.readHandoff(source, context);
      expect(vi.mocked(client.sessionHandoff).mock.calls[1][2]).toEqual({
        first_seq: "1", last_seq: "8", source_pid: 42, cwd: LAST_CWD, language: expect.stringMatching(/^(ko|en)$/),
      });
      await controller.launchHandoff(source, target, confirmed, "handoff-id");
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({ program: target.program, cwd: LAST_CWD, profile_id: "iyagi-handoff-codex" });
      expect(launches[0].argv).toEqual(expect.arrayContaining(["--model", "example", 'model_reasoning_effort="high"']));
      expect(launches[0].argv.at(-1)).toContain(context.recent);
      expect(launches[0].argv.at(-1)).toContain(brief);
      const tabs = useWorkbenchStore.getState().tabs;
      expect(tabs).toHaveLength(1);
      expect(tabs[0].kind === "terminal" ? tabs[0].root?.kind : null).toBe("leaf");
      expect(Object.values(useWorkbenchStore.getState().panes)).toHaveLength(1);
      expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ sessionId: "s-1", workloadId: "w-1" });
      expect(pane()).toBeUndefined();
      expect(detaches).toEqual([{ session_id: source.sessionId, view_id: source.viewId }]);
      seed({ ...meta, agent: { ...meta.agent!, session_status: "busy" } });
      await expect(controller.launchHandoff(source, target, context, "busy")).rejects.toThrow();
      seed({ ...meta, agent: { ...meta.agent!, pid: 43 } });
      await expect(controller.readHandoff(source)).rejects.toThrow();
      expect(launches).toHaveLength(1);
    } finally { controller.dispose(); }
  });

  it("keeps the source pane when the handoff launch is rejected", async () => {
    const { client, detaches } = probe({ failWith: new RpcClientError("INVALID_STATE", "launch rejected") });
    const meta = exitedPane({ phase: "live", agent: { agent: "claude", pid: 42, detected_at_ms: 1, session_status: "idle" } });
    seed(meta);
    const controller = controllerFor(client);
    try {
      const source = handoffSource(meta)!;
      const context = { source_pid: 42, children: [], cwd: LAST_CWD, first_seq: "1", last_seq: "8", recent: "finish the task", reader_argv: [] };
      const target = { kind: "codex", program: "/tools/codex", interpreter: null, provider: "codex", quota: "available",
        selection: { model: "example", effort: "high" } } as const;
      await expect(controller.launchHandoff(source, target, context, "handoff-id")).rejects.toThrow("launch rejected");
      expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
      expect(pane()).toMatchObject({ sessionId: source.sessionId, viewId: source.viewId });
      expect(detaches).toEqual([]);
    } finally { controller.dispose(); }
  });
});
