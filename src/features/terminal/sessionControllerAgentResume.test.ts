/**
 * AI 에이전트 세션 이어서 열기(04-ui.md §5).
 *
 * 네 가지 계약을 고정한다:
 * 1) 복원 — PTY가 사라진 저장 pane에 "지금 돌고 있지 않은" 기록이 있으면
 *    닫지 않고 그 자리에서 대화를 이어서 연다. 이어서 열 pane이 여럿이면 시작 줄
 *    (P2-5)이 앞 실행을 기다리지 않되 1.5초 간격·동시 3개·기동 확인(에이전트 감지,
 *    상한 12초)을 지키며 띄우고, 복원도 그 실행을 기다리지 않는다. 같은 대화는 한
 *    번만 띄운다. 일반 터미널은 저널을 재생하고 다시 실행하지 않는다.
 * 2) 재개 — 기록된 cwd에서 claude/codex의 재개 인자로 셸 워크로드를 만든다
 *    (자율 실행 설정 on/off 모두). 인자로 쓸 수 없는 세션 id나 자리를 못
 *    만든 경우에는 조용히 끝나지 않는다.
 * 3) 배지 — 같은 값의 감지 결과로는 pane을 다시 쓰지 않는다.
 * 4) 목록 seam — mock이 데몬과 같은 순서·중복 제거를 한다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { HostSample } from "../../generated/HostSample";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { Metric } from "../../generated/Metric";
import type { DaemonClient, DaemonEvent } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { usePreferences } from "../../store/preferences";
import { SANDBOX_FLAGS } from "../workloads/autonomy";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { MAX_PANES_PER_TAB, makeLeaf } from "./splitTree";
import { paneLimitText } from "../monitor/statusStrings";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import type { AgentResumeInfo } from "../agentSessions/types";
import { agentSessionActions } from "../agentSessions/actions";
import { t } from "../../i18n";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import type { HostClientManager } from "../bridge/hostClients";

// 시작 대기열의 경과 시간도 타이머와 함께 진행한다.
function useStartTimers() {
  return vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"],
  });
}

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
  } satisfies TerminalLike;
}

function fakeDom(): { className: string; parentElement: null; remove: () => void } {
  return { className: "", parentElement: null, remove: () => undefined };
}

function registry(): TerminalRegistry {
  return new TerminalRegistry({ createTerminal: () => fakeTerminal(), createDom: fakeDom });
}

function record(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
  return {
    id: "rec-1",
    workload_id: "w-old",
    pty_session_id: "s-old",
    agent: "claude",
    agent_session_id: "agent-session-0001",
    cwd: "/work/iyagi",
    title: "iyagi",
    program: "C:/tools/claude.exe",
    source: "registry",
    first_seen_at: "2026-09-12T00:00:00Z",
    last_seen_at: "2026-09-12T01:00:00Z",
    ended_at: "2026-09-12T01:05:00Z",
    end_reason: "workload_exited",
    active: false,
    ...overrides,
  };
}

function savedPane(overrides: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId: "leaf-1",
    viewId: "view-1",
    sessionId: "s-old",
    workloadId: "w-old",
    title: "zsh",
    cwd: "/work/iyagi",
    phase: "replaying",
    error: null,
    usage: null,
    flowBlocked: false,
    ...overrides,
  };
}

function seedWorkspace(...panes: PaneMeta[]): void {
  useWorkbenchStore.setState({
    tabs: [
      {
        kind: "terminal",
        id: "tab-1",
        title: "탭 1",
        root: panes.reduce<ReturnType<typeof makeLeaf> | null>(
          (acc, pane) =>
            acc === null
              ? makeLeaf(pane.leafId, pane.viewId, pane.sessionId)
              : ({
                  kind: "split",
                  id: `split-${pane.leafId}`,
                  axis: "row",
                  ratio: 0.5,
                  first: acc,
                  second: makeLeaf(pane.leafId, pane.viewId, pane.sessionId),
                } as ReturnType<typeof makeLeaf>),
          null,
        ),
      },
    ],
    panes: Object.fromEntries(panes.map((pane) => [pane.leafId, pane])),
    activeTabId: "tab-1",
    focusedLeafId: panes[0]?.leafId ?? null,
    workloads: [],
    queue: [],
    revision: 0,
    modal: null,
    toast: null,
  });
}

function resetWorkspace(): void {
  useWorkbenchStore.setState({
    tabs: [],
    panes: {},
    activeTabId: null,
    focusedLeafId: null,
    workloads: [],
    queue: [],
    revision: 0,
    modal: null,
    toast: null,
  });
}

beforeEach(() => {
  resetWorkspace();
  usePreferences.setState({ claudeFullAutonomy: true, codexFullAutonomy: true });
});

/** 실행 요청을 기록만 하고 끝내지 않는다 — 요청이 모두 나가기 전에 앞 요청이 끝나지 않게. */
function holdLaunches(client: MockDaemonClient): LaunchRequest[] {
  const launches: LaunchRequest[] = [];
  vi.spyOn(client, "workloadLaunch").mockImplementation((request: LaunchRequest) => {
    launches.push(request);
    return new Promise(() => undefined);
  });
  return launches;
}

/** 실행 요청을 기록하고 결과를 잡아 둔다 — release(n)로 하나씩 풀면 그때 비로소 끝난다. */
function heldLaunches(client: MockDaemonClient): { launches: LaunchRequest[]; release: (n: number) => void } {
  const launches: LaunchRequest[] = [];
  const releases: Array<() => void> = [];
  const original = client.workloadLaunch.bind(client);
  vi.spyOn(client, "workloadLaunch").mockImplementation((request: LaunchRequest) => {
    launches.push(request);
    const outcome = original(request);
    return new Promise((resolve) => {
      releases.push(() => { void outcome.then(resolve); });
    });
  });
  return { launches, release: (n) => releases[n]?.() };
}

/** 압력 문자열만 바꾼 최소 호스트 샘플(ResourceStrip 시험의 sample()을 줄였다). */
function hostSample(pressure: "NORMAL" | "WARNING" | "CRITICAL"): HostSample {
  const metric = <T,>(value: T): Metric<T> => ({ value, source: "test", quality: "measured", reason: null });
  return {
    monotonic_ms: 1000,
    logical_cpu_count: 10,
    cpu_cores_used: metric(1),
    physical_total_bytes: metric("1000"),
    physical_available_bytes: metric("500"),
    swap_used_bytes: metric("0"),
    pressure,
    cpu_pressure: "NORMAL",
    disks: [],
    interfaces: [],
  };
}

const commandLine = (request: LaunchRequest): string => [request.program, ...request.argv].join(" ");

describe("복원: 기록이 있으면 그 자리에서 이어서 열고, 없으면 출력을 재생한다", () => {
  it("돌고 있지 않은 기록이 일치하면 같은 pane에서 그 대화를 바로 이어서 연다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([record()]);
    const launches = holdLaunches(client);
    seedWorkspace(savedPane());

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      // 최근 종료에서 원래 작업을 '연결'해도 새 pane·새 대화 없이 이 pane으로 온다.
      useWorkbenchStore.setState({ workloads: [{ workload_id: "w-old", session_id: "s-old", state: "INTERRUPTED" } as never] });
      await controller.attachWorkloadTerminal("w-old");
      expect(launches).toHaveLength(1);
      expect(Object.keys(useWorkbenchStore.getState().panes)).toEqual(["leaf-1"]);

      expect(launches[0].cwd).toBe("/work/iyagi");
      expect(commandLine(launches[0])).toContain("C:/tools/claude.exe");
      expect(commandLine(launches[0])).toContain("agent-session-0001");
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      expect(pane.phase).toBe("starting");
      expect(pane.viewId).not.toBe("view-1"); // 예전 뷰는 버린다
      expect(pane.resume).toEqual({
        recordId: "rec-1",
        agent: "claude",
        agentSessionId: "agent-session-0001",
        cwd: "/work/iyagi",
        title: "iyagi",
        program: "C:/tools/claude.exe",
      } satisfies AgentResumeInfo);
    } finally { controller.dispose(); }
  });

  it("이어서 열 pane이 여럿이면 앞 실행을 기다리지 않되 1.5초 간격으로 띄운다", async () => {
    useStartTimers();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([
      record(),
      record({
        id: "rec-2", workload_id: "w-old2", pty_session_id: "s-old2",
        agent: "codex", agent_session_id: "agent-session-0002", cwd: "/work/web", program: "/opt/bin/codex",
      }),
    ]);
    const launches = holdLaunches(client);
    seedWorkspace(
      savedPane(),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: "s-old2", workloadId: "w-old2", cwd: "/work/web" }),
    );

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      // 실행 요청이 하나도 끝나지 않았는데 복원은 끝난다 — 복원이 실행을 기다리지 않는다.
      await controller.restoreWorkspace();
      await vi.advanceTimersByTimeAsync(0);
      expect(launches).toHaveLength(1);
      // 둘째는 차례를 기다리는 동안 그 이유를 보인다.
      expect(useWorkbenchStore.getState().panes["leaf-2"].pendingStart).toBe("turn");
      await vi.advanceTimersByTimeAsync(1000);
      expect(launches).toHaveLength(1);
      // 첫 요청이 끝나지 않은 채로 간격이 지나면 둘째도 나간다 — 앞 실행을 기다리지 않는다.
      await vi.advanceTimersByTimeAsync(600);
      expect(launches).toHaveLength(2);
      expect(launches.map(l => l.cwd).sort()).toEqual(["/work/iyagi", "/work/web"]);
      expect(commandLine(launches.find(l => l.cwd === "/work/web")!)).toContain("agent-session-0002");
      const panes = useWorkbenchStore.getState().panes;
      expect([panes["leaf-1"].phase, panes["leaf-2"].phase]).toEqual(["starting", "starting"]);
      expect(panes["leaf-2"].pendingStart ?? null).toBeNull();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("자동 재개는 한 번에 3개까지만 띄우고, 실행이 돌아와도 에이전트가 기동을 알리기(또는 12초) 전에는 다음을 띄우지 않는다", async () => {
    useStartTimers();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([1, 2, 3, 4, 5].map((n) => record({
      id: `rec-${n}`, workload_id: `w-old${n}`, pty_session_id: `s-old${n}`,
      agent_session_id: `agent-session-000${n}`, cwd: `/work/p${n}`,
    })));
    const { launches, release } = heldLaunches(client);
    seedWorkspace(...[1, 2, 3, 4, 5].map((n) => savedPane({
      leafId: `leaf-${n}`, viewId: `view-${n}`, sessionId: `s-old${n}`, workloadId: `w-old${n}`, cwd: `/work/p${n}`,
    })));

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      controller.start();
      await controller.restoreWorkspace();
      await vi.advanceTimersByTimeAsync(3100);
      expect(launches).toHaveLength(3);
      // 간격이 더 지나도 4·5번째는 대기 중이다(슬롯 셋을 다 쥐고 있다).
      await vi.advanceTimersByTimeAsync(3000);
      expect(launches).toHaveLength(3);
      // 첫 실행이 돌아와 pane이 붙어도 에이전트가 기동을 알리기 전에는 슬롯을 쥔다 —
      // Node 로딩·대화 기록 읽기는 그 뒤에 온다.
      release(0);
      await vi.advanceTimersByTimeAsync(500);
      const first = useWorkbenchStore.getState().panes["leaf-1"];
      expect(first.workloadId).not.toBeNull();
      expect(launches).toHaveLength(3);
      // 에이전트 감지(workload.changed)가 오면 슬롯을 놓고 다음이 뜬다.
      client.reportAgent(first.workloadId!, { agent: "claude", pid: 11, detected_at_ms: 1 });
      await vi.advanceTimersByTimeAsync(300);
      expect(launches).toHaveLength(4);
      // 나머지 둘은 알림이 없어도 상한(시작 뒤 12초)에서 놓인다 — 둘째(1.5초에 시작)가
      // 13.5초에 놓이면 다섯째가 뜬다.
      await vi.advanceTimersByTimeAsync(13_400 - 6_900);
      expect(launches).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(400);
      expect(launches).toHaveLength(5);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("메모리 압력이 CRITICAL이면 자동 재개를 미루고 풀리면 띄운다", async () => {
    useStartTimers();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    // 복원이 적용하는 시스템 스냅샷의 host 압력을 CRITICAL로 만든다 — mock은
    // 항상 NORMAL을 주므로 여기서 바꿔친다.
    const originalSnapshot = client.systemSnapshot.bind(client);
    vi.spyOn(client, "systemSnapshot").mockImplementation(async () => {
      const snapshot = await originalSnapshot();
      return { ...snapshot, host: { ...snapshot.host, pressure: "CRITICAL" as const } };
    });
    try {
      client.seedAgentSessions([record()]);
      seedWorkspace(savedPane());

      const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
      try {
        await controller.restoreWorkspace();
        await vi.advanceTimersByTimeAsync(2000);
        expect(launches).toHaveLength(0);
        useWorkbenchStore.setState({ host: hostSample("NORMAL") });
        await vi.advanceTimersByTimeAsync(600);
        expect(launches.length).toBeGreaterThanOrEqual(1);
      } finally { controller.dispose(); }
    } finally {
      useWorkbenchStore.setState({ host: null });
      vi.useRealTimers();
    }
  });

  describe("빌드·시험이 도는 동안", () => {
    /** 다른 터미널에서 도는 빌드(데몬의 `heavy_task`) — 없애려면 null. */
    const build = (task: string | null, hostId = "local") =>
      ({ workload_id: "w-build", session_id: "s-build", mode: "shell", state: "RUNNING", title: "zsh", heavy_task: task, hostId }) as never;

    function setup() {
      const client = new MockDaemonClient({ resourceIntervalMs: 0 });
      client.seedAgentSessions([record()]);
      const launches = holdLaunches(client);
      const snapshot = client.systemSnapshot.bind(client);
      vi.spyOn(client, "systemSnapshot").mockImplementation(async () => ({ ...(await snapshot()), workloads: [build("cargo")] }));
      seedWorkspace(
        savedPane(),
        savedPane({
          leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited",
          resume: info({ agentSessionId: "agent-session-0002" }),
        }),
      );
      return { launches, controller: new SessionController({ client, registry: registry(), platform: "darwin" }) };
    }
    const pending = (leafId: string) => useWorkbenchStore.getState().panes[leafId].pendingStart ?? null;

    beforeEach(() => useStartTimers());
    afterEach(() => vi.useRealTimers());

    it("앱 복원은 이유를 보이며 기다리고, 빌드가 끝났다는 알림에 곧 시작한다", async () => {
      const { controller, launches } = setup();
      try {
        await controller.restoreWorkspace();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(launches).toHaveLength(0);
        expect([pending("leaf-1"), pending("leaf-2")]).toEqual(["heavy", "heavy"]);
        // 빌드가 도는 터미널에는 아무 요청도 보내지 않는다 — 기다리는 쪽은 에이전트뿐이다.
        expect(useWorkbenchStore.getState().workloads).toMatchObject([{ workload_id: "w-build", state: "RUNNING" }]);

        useWorkbenchStore.getState().upsertWorkload(build(null));
        await vi.advanceTimersByTimeAsync(300);
        expect(launches).toHaveLength(1);
      } finally { controller.dispose(); }
    });

    it("사용자가 누른 '이어서 열기'·'모두 이어서 열기'는 늦추지 않는다", async () => {
      const { controller, launches } = setup();
      useWorkbenchStore.setState((s) => ({
        workloads: [build("cargo")],
        panes: { ...s.panes, "leaf-1": { ...s.panes["leaf-1"], sessionId: null, workloadId: null, phase: "exited", resume: info() } },
      }));
      try {
        controller.resumeAllAwaitingAgents();
        await vi.advanceTimersByTimeAsync(0);
        expect(launches).toHaveLength(1);
        expect(pending("leaf-2")).toBe("turn");
        await vi.advanceTimersByTimeAsync(1600);
        expect(launches).toHaveLength(2);
        void controller.resumeAgentSession(info({ agentSessionId: "agent-session-0003" }), { newPane: true });
        await vi.advanceTimersByTimeAsync(1600);
        expect(launches).toHaveLength(3);
      } finally { controller.dispose(); }
    });

    it("다른 호스트의 빌드는 이 컴퓨터의 시작을 늦추지 않는다", async () => {
      const { controller, launches } = setup();
      try {
        await controller.restoreWorkspace();
        expect(pending("leaf-1")).toBe("heavy");
        useWorkbenchStore.setState({ workloads: [build("cargo", "build-box")] });
        await vi.advanceTimersByTimeAsync(300);
        expect(launches).toHaveLength(1);
      } finally { controller.dispose(); }
    });
  });

  it("같은 대화를 가리키는 pane이 둘이면 한 번만 띄우고 나머지는 버튼으로 남긴다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    const resume = info();
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume }),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited", resume }),
    );

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      await new Promise((done) => setTimeout(done, 0));

      expect(launches).toHaveLength(1);
      const panes = useWorkbenchStore.getState().panes;
      expect(panes["leaf-1"].phase).toBe("starting");
      expect(panes["leaf-2"].phase).toBe("exited");
      expect(panes["leaf-2"].resume?.agentSessionId).toBe("agent-session-0001");
    } finally { controller.dispose(); }
  });

  it("복원 직후 사용자가 '새 셸'을 고른 pane은 자동으로 이어서 열지 않는다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    seedWorkspace(savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info({ program: null }) }));
    // 자동 재개가 실행 파일을 찾는 사이(await) pane이 다른 view로 바뀐다.
    let release: (() => void) | undefined;
    const controller = new SessionController({
      client,
      registry: registry(),
      platform: "darwin",
      resolveAgentCommand: () => new Promise<{ program: string; argv: string[] }>((done) => { release = () => done({ program: "C:/tools/claude.exe", argv: [] }); }),
    });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      useWorkbenchStore.setState(s => ({
        panes: { ...s.panes, "leaf-1": { ...s.panes["leaf-1"], viewId: "view-new-shell", phase: "starting" } },
      }));
      release!();
      await new Promise((done) => setTimeout(done, 0));

      expect(launches).toHaveLength(0);
    } finally { controller.dispose(); }
  });

  it("PTY session id로도 기록을 찾는다(workload id가 달라졌을 때)", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([record({ workload_id: "w-other", pty_session_id: "s-old" })]);
    seedWorkspace(savedPane());

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    await controller.restoreWorkspace();

    expect(useWorkbenchStore.getState().panes["leaf-1"].resume?.recordId).toBe("rec-1");
    controller.dispose();
  });

  it.each([
    ["kimi", "session_aaaabbbb-0000-4000-8111-222233334444", "lock_file"],
    ["mcode", "mvs_12345678123456781234567812345678", "registry"],
  ] as const)("%s는 같은 폴더의 다른 기록이 더 최신이어도 종료된 PTY의 대화만 재개한다", async (agent, id, source) => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([
      record({ agent, source, program: null, agent_session_id: id }),
      record({
        id: "rec-2", workload_id: "w-other", pty_session_id: "s-other",
        agent, source, program: null, agent_session_id: "wrong", last_seen_at: "2026-09-13T00:00:00Z",
      }),
    ]);
    const launches = holdLaunches(client);
    seedWorkspace(savedPane({ cwd: "/elsewhere" }));
    const controller = new SessionController({
      client, registry: registry(), platform: "darwin",
      resolveAgentCommand: async kind => ({ program: `/tools/${kind}`, argv: [] }),
    });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(launches[0].cwd).toBe("/work/iyagi");
      expect(commandLine(launches[0])).toContain(`/tools/${agent} --session ${id}`);
      expect(useWorkbenchStore.getState().panes["leaf-1"].resume?.agentSessionId).toBe(id);
    } finally { controller.dispose(); }
  });

  it.each([
    ["기록이 없으면", [] as AgentSessionRecord[]],
    ["그 세션이 아직 살아 있으면", [record({ active: true })]],
    ["재개 인자가 없는 에이전트면", [record({ agent: "unknown-agent" })]],
    ["다른 워크로드의 기록이면", [record({ workload_id: "w-zzz", pty_session_id: "s-zzz" })]],
  ])("%s 원래 터미널의 출력 복원을 시도한다", async (_name, records) => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions(records);
    seedWorkspace(savedPane());

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    await controller.restoreWorkspace();

    expect(useWorkbenchStore.getState().panes["leaf-1"].sessionId).toBe("s-old");
    expect(useWorkbenchStore.getState().panes["leaf-1"].resume ?? null).toBeNull();
    controller.dispose();
  });

  it("agent_session.list가 없는 구 데몬에서도 출력 복원을 시도한다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    (client as unknown as { agentSessionList: () => Promise<never> }).agentSessionList = () =>
      Promise.reject(new Error("METHOD_NOT_FOUND"));
    seedWorkspace(savedPane());

    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    await controller.restoreWorkspace();

    expect(useWorkbenchStore.getState().panes["leaf-1"].sessionId).toBe("s-old");
    controller.dispose();
  });
});

interface LaunchProbe {
  client: DaemonClient;
  launches: LaunchRequest[];
}

function launchProbe(): LaunchProbe {
  const launches: LaunchRequest[] = [];
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    workloadLaunch: async (request: LaunchRequest) => {
      launches.push(request);
      return { session_id: `s-${launches.length}`, workload_id: `w-${launches.length}` };
    },
    sessionAttach: async () => {
      throw new Error("attach not needed in this test");
    },
  } as unknown as DaemonClient;
  return { client, launches };
}

function info(overrides: Partial<AgentResumeInfo> = {}): AgentResumeInfo {
  return {
    recordId: "rec-1",
    agent: "claude",
    agentSessionId: "agent-session-0001",
    cwd: "/work/iyagi",
    title: "iyagi",
    program: "C:/tools/claude.exe",
    ...overrides,
  };
}

// 에이전트 시작 줄(P2-5)을 거치는 수동 경로: 계속 버튼·세션 목록·압력.
describe("이어서 열기 시작 줄(수동 경로)", () => {
  const second = (): AgentResumeInfo =>
    info({ recordId: "rec-2", agentSessionId: "agent-session-0002", cwd: "/work/web", title: "web" });

  it("resumes the same conversation id independently on two hosts", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const localLaunches = holdLaunches(local);
    const remoteLaunches = holdLaunches(remote);
    const hosts = { get: (hostId: string) => {
      if (hostId !== "remote") throw new Error(`unexpected host ${hostId}`);
      return remote;
    } } as unknown as HostClientManager;
    seedWorkspace(
      savedPane({ leafId: "local", viewId: "view-local", hostId: "local", sessionId: null, workloadId: null, phase: "exited", resume: info() }),
      savedPane({ leafId: "remote", viewId: "view-remote", hostId: "remote", sessionId: null, workloadId: null, phase: "exited", resume: info() }),
    );
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      controller.resumeAllAwaitingAgents();
      await vi.waitFor(() => expect(localLaunches).toHaveLength(1));
      expect(controller.isStartPending("remote")).toBe(true);
      controller.startPendingNow("remote");
      await vi.waitFor(() => expect(remoteLaunches).toHaveLength(1));
      expect(commandLine(localLaunches[0])).toContain("agent-session-0001");
      expect(commandLine(remoteLaunches[0])).toContain("agent-session-0001");
    } finally {
      controller.dispose();
      local.dispose();
      remote.dispose();
    }
  });

  it("does not let a running local conversation suppress the remote one", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remoteLaunches = holdLaunches(remote);
    const hosts = { get: () => remote } as unknown as HostClientManager;
    seedWorkspace(savedPane({ leafId: "remote", viewId: "view-remote", hostId: "remote", sessionId: null, workloadId: null, phase: "exited", resume: info() }));
    useWorkbenchStore.setState({ workloads: [{
      workload_id: "local-work", session_id: "local-session", hostId: "local", state: "RUNNING",
      agent: { agent: "claude", pid: 7, session_id: "agent-session-0001" },
    } as unknown as WorkloadSummary] });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      controller.resumeAllAwaitingAgents();
      await vi.waitFor(() => expect(remoteLaunches).toHaveLength(1));
      expect(commandLine(remoteLaunches[0])).toContain("agent-session-0001");
    } finally {
      controller.dispose();
      local.dispose();
      remote.dispose();
    }
  });

  it("treats an older pane without a host id as local even when a remote pane is focused", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    seedWorkspace(
      savedPane({ leafId: "local", viewId: "view-local", sessionId: null, workloadId: null, phase: "exited", resume: info() }),
      savedPane({ leafId: "remote", viewId: "view-remote", hostId: "remote", sessionId: null, workloadId: null, phase: "starting", resume: info() }),
    );
    useWorkbenchStore.setState({ focusedLeafId: "remote" });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      void controller.resumeAgentSession(info(), { leafId: "local" });
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(commandLine(launches[0])).toContain("agent-session-0001");
    } finally {
      controller.dispose();
      client.dispose();
    }
  });

  it("원격 창에 초점이 있어도 로컬 세션 기록은 로컬에서 원래 경로와 대화로 복원한다", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const localLaunches = holdLaunches(local);
    const remoteLaunches = holdLaunches(remote);
    const hosts = { get: () => remote } as unknown as HostClientManager;
    seedWorkspace(savedPane({ hostId: "remote", phase: "live", cwd: "/remote" }));
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      const selected = record();
      const actions = agentSessionActions({ client: local, controller, close: vi.fn(), reload: vi.fn(), onError: vi.fn() });
      void actions.resume(selected);
      await vi.waitFor(() => expect(localLaunches.length + remoteLaunches.length).toBe(1));
      expect(remoteLaunches).toHaveLength(0);
      expect(localLaunches[0].cwd).toBe(selected.cwd);
      expect(localLaunches[0].argv).toContain(selected.agent_session_id);
      const { panes, focusedLeafId } = useWorkbenchStore.getState();
      expect(panes[focusedLeafId!].hostId).toBe("local");
    } finally {
      controller.dispose();
      local.dispose();
      remote.dispose();
    }
  });

  it("keeps a new resume on the requested host when focus changes during discovery", async () => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = new MockDaemonClient({ resourceIntervalMs: 0 });
    const localLaunches = holdLaunches(local);
    const remoteLaunches = holdLaunches(remote);
    const details = await remote.hostInfo();
    let release!: () => void;
    vi.spyOn(remote, "hostInfo").mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(details); }));
    const hosts = { get: () => remote } as unknown as HostClientManager;
    seedWorkspace(
      savedPane({ leafId: "local", viewId: "view-local", hostId: "local", phase: "live", resume: null }),
      savedPane({ leafId: "remote", viewId: "view-remote", hostId: "remote", phase: "live", resume: null }),
    );
    useWorkbenchStore.setState({ focusedLeafId: "remote" });
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
    try {
      void controller.resumeAgentSession(info(), { newPane: true });
      expect(remote.hostInfo).toHaveBeenCalledOnce();
      useWorkbenchStore.setState({ focusedLeafId: "local" });
      release();
      await vi.waitFor(() => expect(remoteLaunches).toHaveLength(1));
      expect(localLaunches).toHaveLength(0);
      const created = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.leafId !== "local" && pane.leafId !== "remote");
      expect(created?.hostId).toBe("remote");
    } finally {
      controller.dispose();
      local.dispose();
      remote.dispose();
    }
  });

  it("resumes the active tab when two tabs reference the same conversation", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    const hidden = savedPane({ leafId: "hidden", viewId: "view-hidden", sessionId: null, workloadId: null, phase: "exited", resume: info() });
    const active = savedPane({ leafId: "active", viewId: "view-active", sessionId: null, workloadId: null, phase: "exited", resume: info() });
    seedWorkspace(hidden, active);
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "hidden-tab", title: "hidden", root: makeLeaf(hidden.leafId, hidden.viewId, null) },
        { kind: "terminal", id: "active-tab", title: "active", root: makeLeaf(active.leafId, active.viewId, null) },
      ],
      activeTabId: "active-tab", focusedLeafId: active.leafId,
    });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      controller.resumeAllAwaitingAgents();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(useWorkbenchStore.getState().panes.active.phase).toBe("starting");
      expect(useWorkbenchStore.getState().panes.hidden.phase).toBe("exited");
      expect(commandLine(launches[0])).toContain("agent-session-0001");
    } finally { controller.dispose(); }
  });

  it("restores the active duplicate conversation instead of the earlier hidden tab", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    const hidden = savedPane({ leafId: "hidden", viewId: "view-hidden", sessionId: null, workloadId: null, phase: "exited", resume: info() });
    const active = savedPane({ leafId: "active", viewId: "view-active", sessionId: null, workloadId: null, phase: "exited", resume: info() });
    seedWorkspace(hidden, active);
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "hidden-tab", title: "hidden", root: makeLeaf(hidden.leafId, hidden.viewId, null) },
        { kind: "terminal", id: "active-tab", title: "active", root: makeLeaf(active.leafId, active.viewId, null) },
      ],
      activeTabId: "active-tab", focusedLeafId: active.leafId,
    });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(useWorkbenchStore.getState().panes.active.phase).toBe("starting");
      expect(useWorkbenchStore.getState().panes.hidden.phase).toBe("exited");
    } finally { controller.dispose(); }
  });

  it("계속 버튼: 줄이 차 있으면 그 pane에 대기 이유를 보이고 '지금 시작'으로 곧바로 띄운다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info() }),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited", resume: second() }),
    );
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      void controller.resumeAgentSession(info(), { leafId: "leaf-1" });
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      // 시작 간격(1.5초) 안의 둘째 요청은 기다린다 — 버튼을 누른 pane에 이유와 "지금 시작"이 뜬다.
      await controller.resumeAgentSession(second(), { leafId: "leaf-2" });
      expect(launches).toHaveLength(1);
      expect(controller.isStartPending("leaf-2")).toBe(true);
      expect(useWorkbenchStore.getState().panes["leaf-2"]).toMatchObject({ phase: "exited", pendingStart: "turn" });
      // 같은 대화를 다시 눌러도 두 번 줄 세우지 않는다.
      await controller.resumeAgentSession(second(), { leafId: "leaf-2" });
      expect(controller.isStartPending("leaf-2")).toBe(true);

      controller.startPendingNow("leaf-2");
      await vi.waitFor(() => expect(launches).toHaveLength(2));
      expect(commandLine(launches[1])).toContain("agent-session-0002");
      expect(useWorkbenchStore.getState().panes["leaf-2"]).toMatchObject({ phase: "starting", pendingStart: null });
    } finally { controller.dispose(); }
  });

  it("모두 이어서 열기: 끝난 대화를 같은 시작 줄로 차례로 띄우고, 같은 대화를 가리키는 pane은 한 번만", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info() }),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited", resume: second() }),
      savedPane({ leafId: "leaf-3", viewId: "view-3", sessionId: null, workloadId: null, phase: "exited", resume: info() }),
    );
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      controller.resumeAllAwaitingAgents();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(commandLine(launches[0])).toContain("agent-session-0001");
      // 둘째 대화는 시작 간격(1.5초) 동안 줄에서 기다린다 — 그 pane에 대기 이유가 뜬다.
      expect(controller.isStartPending("leaf-2")).toBe(true);
      expect(useWorkbenchStore.getState().panes["leaf-2"]).toMatchObject({ phase: "exited", pendingStart: "turn" });
      // 첫 pane과 같은 대화를 가리키는 pane은 줄에 서지 않고 버튼으로 남는다.
      expect(controller.isStartPending("leaf-3")).toBe(false);
      expect(useWorkbenchStore.getState().panes["leaf-3"].phase).toBe("exited");

      controller.startPendingNow("leaf-2");
      await vi.waitFor(() => expect(launches).toHaveLength(2));
      expect(commandLine(launches[1])).toContain("agent-session-0002");
      // 다시 눌러도 이미 띄우는 대화를 또 띄우지 않는다.
      controller.resumeAllAwaitingAgents();
      await new Promise((done) => setTimeout(done, 0));
      expect(launches).toHaveLength(2);
    } finally { controller.dispose(); }
  });

  it("세션 목록(새 pane): 줄에서 기다리게 되면 실행을 기다리지 않고 곧바로 돌아온다 — 새 pane은 시작 중 + 대기 표시", async () => {
    useStartTimers();
    const probe = launchProbe();
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "darwin" });
    try {
      await controller.resumeAgentSession(info(), { newPane: true });
      expect(probe.launches).toHaveLength(1);
      await controller.resumeAgentSession(second(), { newPane: true });
      expect(probe.launches).toHaveLength(1);
      const waiting = Object.values(useWorkbenchStore.getState().panes).find((pane) => pane.resume?.agentSessionId === "agent-session-0002");
      expect(waiting).toMatchObject({ phase: "starting", sessionId: null, pendingStart: "turn" });
      await vi.advanceTimersByTimeAsync(1600);
      expect(probe.launches).toHaveLength(2);
      expect(probe.launches[1].cwd).toBe("/work/web");
      expect(useWorkbenchStore.getState().panes[waiting!.leafId].pendingStart ?? null).toBeNull();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("메모리 WARNING이면 하나씩 — 간격이 지나도 앞 실행의 기동 확인(상한 12초)을 기다린다", async () => {
    useStartTimers();
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info() }),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited", resume: second() }),
    );
    useWorkbenchStore.setState({ host: hostSample("WARNING") });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      void controller.resumeAgentSession(info(), { leafId: "leaf-1" });
      void controller.resumeAgentSession(second(), { leafId: "leaf-2" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(launches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(8500);
      expect(launches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(launches).toHaveLength(2);
    } finally {
      controller.dispose();
      useWorkbenchStore.setState({ host: null });
      vi.useRealTimers();
    }
  });

  it("앱 복원은 활성 탭의 자리부터 띄운다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const launches = holdLaunches(client);
    const first = savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info() });
    const other = savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: null, workloadId: null, phase: "exited", resume: second() });
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "iyagi", root: makeLeaf(first.leafId, first.viewId, null) },
        { kind: "terminal", id: "tab-2", title: "web", root: makeLeaf(other.leafId, other.viewId, null) },
      ],
      panes: { [first.leafId]: first, [other.leafId]: other },
      activeTabId: "tab-2",
      focusedLeafId: other.leafId,
    });
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(launches[0].cwd).toBe("/work/web");
      expect(useWorkbenchStore.getState().panes[first.leafId].pendingStart).toBe("turn");
    } finally { controller.dispose(); }
  });
});

describe("resumeAgentSession: 프로그램·인자·cwd", () => {
  it("Claude 대화 파일이 없으면 저장된 ID를 바꾸지 않고 구체적인 원인을 보여 준다", async () => {
    const probe = launchProbe();
    probe.client.workloadLaunch = vi.fn().mockRejectedValue(new RpcClientError(
      "INVALID_ARGUMENT", "Missing transcript", false, { reason_code: "claude_transcript_missing" },
    ));
    const resume = info();
    seedWorkspace(savedPane({ phase: "exited", resume }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toBe(t("terminal.resume.claudeTranscriptMissing"));
      expect(pane.resume?.agentSessionId).toBe(resume.agentSessionId);
    } finally { controller.dispose(); }
  });

  it.each([
    [
      "claude · 자율 실행 켬 · 샌드박스 끔",
      info(),
      true,
      false,
      ["--dangerously-skip-permissions", "--resume", "agent-session-0001"],
    ],
    [
      "claude · 자율 실행 켬 · 샌드박스 켬",
      info(),
      true,
      true,
      ["--dangerously-skip-permissions", "--resume", "agent-session-0001"],
    ],
    [
      "claude · 자율 실행 끔이어도 모든 권한 허용",
      info(),
      false,
      true,
      ["--dangerously-skip-permissions", "--resume", "agent-session-0001"],
    ],
    ["opencode · 같은 세션 재개", info({ agent: "opencode", program: "C:/tools/opencode.exe" }), true, true, ["--session", "agent-session-0001"]],
    [
      "codex · 자율 실행 켬 · 샌드박스 끔(하위 명령이 먼저)",
      info({ agent: "codex", program: "C:/tools/codex.exe" }),
      true,
      false,
      ["resume", "agent-session-0001", "--dangerously-bypass-approvals-and-sandbox"],
    ],
    [
      "codex · 자율 실행 켬 · 샌드박스 켬",
      info({ agent: "codex", program: "C:/tools/codex.exe" }),
      true,
      true,
      ["resume", "agent-session-0001", ...SANDBOX_FLAGS.codex],
    ],
    [
      "codex · 자율 실행 끔",
      info({ agent: "codex", program: "C:/tools/codex.exe" }),
      false,
      true,
      ["resume", "agent-session-0001"],
    ],
  ])("%s", async (_name, resume, autonomy, sandbox, argv) => {
    usePreferences.setState({ claudeFullAutonomy: autonomy, codexFullAutonomy: autonomy, claudeSandbox: sandbox, codexSandbox: sandbox });
    const probe = launchProbe();
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows", // cleanShellCommand가 감싸지 않아 program/argv가 1:1이다
      config: { home: "C:\\Users\\other" },
    });

    await controller.resumeAgentSession(resume, { newPane: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches).toHaveLength(1);
    expect(probe.launches[0]).toMatchObject({
      program: resume.program,
      argv,
      mode: "shell",
      cwd: "/work/iyagi", // 포커스 pane의 cwd가 아니라 기록된 cwd
    });
    controller.dispose();
  });

  describe("Claude 제공자 라우팅(설정 → Z.ai Coding Plan)", () => {
    afterEach(() => {
      usePreferences.setState({ claudeProvider: "anthropic", zaiMainModel: "glm-5.3[1m]" });
      useWorkbenchStore.setState({ claudeProviderRouting: false });
    });

    it("설정이 Z.ai이고 데몬이 광고하면 선택자만 붙는다 — 키·환경 변수·--model은 없다", async () => {
      usePreferences.setState({ claudeProvider: "zai-coding-plan", zaiMainModel: "glm-5.3-flash[1m]" });
      useWorkbenchStore.setState({ claudeProviderRouting: true });
      const probe = launchProbe();
      const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });

      await controller.resumeAgentSession(info(), { newPane: true });
      await new Promise((done) => setTimeout(done, 0));

      expect(probe.launches).toHaveLength(1);
      expect(probe.launches[0].claude_provider).toEqual({ kind: "zai_coding_plan", main_model: "glm-5.3-flash[1m]" });
      expect(probe.launches[0].env_overrides).toEqual({});
      expect(probe.launches[0].argv).not.toContain("--model");
      expect(JSON.stringify(probe.launches[0])).not.toMatch(/ANTHROPIC|AUTH_TOKEN|api\.z\.ai/);
      controller.dispose();
    });

    it("MiniMax도 선택자만 붙고, Z.ai만 아는 데몬이면 실행하지 않는다", async () => {
      usePreferences.setState({ claudeProvider: "minimax-m-plan" });
      for (const supported of [false, true]) {
        useWorkbenchStore.setState({ claudeProviderRouting: true, claudeMinimaxRouting: supported });
        const probe = launchProbe();
        const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
        await controller.resumeAgentSession(info(), { newPane: true });
        await new Promise((done) => setTimeout(done, 0));
        expect(probe.launches.map((launch) => launch.claude_provider))
          .toEqual(supported ? [{ kind: "minimax_m_plan", main_model: "MiniMax-M4[1m]" }] : []);
        controller.dispose();
      }
      useWorkbenchStore.setState({ claudeMinimaxRouting: false });
    });

    it("Anthropic 설정이면 claude_provider 키 자체가 없다(구 데몬과 같은 요청)", async () => {
      useWorkbenchStore.setState({ claudeProviderRouting: true });
      const probe = launchProbe();
      const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });

      await controller.resumeAgentSession(info(), { newPane: true });
      await new Promise((done) => setTimeout(done, 0));

      expect(probe.launches).toHaveLength(1);
      expect("claude_provider" in probe.launches[0]).toBe(false);
      controller.dispose();
    });

    it("codex 재개에는 Z.ai 설정이 켜져 있어도 붙지 않는다", async () => {
      usePreferences.setState({ claudeProvider: "zai-coding-plan" });
      useWorkbenchStore.setState({ claudeProviderRouting: true });
      const probe = launchProbe();
      const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });

      await controller.resumeAgentSession(info({ agent: "codex", program: "C:/tools/codex.exe" }), { newPane: true });
      await new Promise((done) => setTimeout(done, 0));

      expect(probe.launches).toHaveLength(1);
      expect("claude_provider" in probe.launches[0]).toBe(false);
      controller.dispose();
    });

    it("구 데몬(라우팅 미광고)이면 실행하지 않고 pane 실패 + 토스트로 거절한다", async () => {
      usePreferences.setState({ claudeProvider: "zai-coding-plan" });
      useWorkbenchStore.setState({ claudeProviderRouting: false });
      const probe = launchProbe();
      const resume = info();
      seedWorkspace(savedPane({ phase: "exited", resume }));
      const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
      try {
        await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
        // 조용한 Anthropic 폴백 금지: 요청 자체가 나가지 않는다.
        expect(probe.launches).toHaveLength(0);
        const pane = useWorkbenchStore.getState().panes["leaf-1"];
        expect(pane.phase).toBe("failed");
        expect(pane.error).toBe(t("settings.zai.launch.daemonOutdated"));
        expect(useWorkbenchStore.getState().toast).toBe(t("settings.zai.launch.daemonOutdated"));
      } finally { controller.dispose(); }
    });

    describe("대화가 돌던 제공자가 설정보다 앞선다", () => {
      const zai = { kind: "zai_coding_plan", main_model: "glm-5.4[1m]" };
      const minimax = { kind: "minimax_m_plan", main_model: "MiniMax-M4[1m]" };

      beforeEach(() => {
        const data = new Map<string, string>();
        vi.stubGlobal("localStorage", {
          getItem: (key: string) => data.get(key) ?? null,
          setItem: (key: string, value: string) => void data.set(key, value),
          removeItem: (key: string) => void data.delete(key),
        });
        usePreferences.setState({ zaiMainModel: "glm-5.4[1m]" });
        useWorkbenchStore.setState({ claudeProviderRouting: true, claudeMinimaxRouting: true });
      });
      afterEach(() => {
        useWorkbenchStore.setState({ claudeMinimaxRouting: false });
        vi.unstubAllGlobals();
      });

      /** 터미널에서 이 모델로 도는 대화를 데몬이 알려 왔다. */
      function observe(model: string): void {
        seedWorkspace(savedPane({ phase: "live" }));
        const controller = new SessionController({ client: launchProbe().client, registry: registry(), platform: "darwin" });
        controller.handleEvent({
          kind: "workload.changed",
          payload: {
            workload_id: "w-old", session_id: "s-old", mode: "shell", state: "RUNNING", title: "zsh", cwd: "/work/iyagi",
            agent: { agent: "claude", pid: 1, detected_at_ms: 1, session_id: "agent-session-0001", model, model_source: "status_line" },
          },
        } as unknown as DaemonEvent);
        controller.dispose();
        resetWorkspace();
      }

      it.each([
        ["Claude 대화는 Z.ai 라우팅이 켜져 있어도", "Opus 5.5", "zai-coding-plan", undefined],
        ["GLM 대화는 라우팅이 꺼져 있어도", "glm-5.4[1m]", "anthropic", zai],
        ["MiniMax 대화는 Z.ai 라우팅이 켜져 있어도", "MiniMax-M4[1m]", "zai-coding-plan", minimax],
      ] as const)("%s 앱 복원과 세션 목록에서 쓰던 제공자로 이어진다", async (_name, model, setting, provider) => {
        usePreferences.setState({ claudeProvider: setting });
        observe(model);

        const client = new MockDaemonClient({ resourceIntervalMs: 0 });
        client.seedAgentSessions([record()]);
        const restored = holdLaunches(client);
        seedWorkspace(savedPane());
        const restarted = new SessionController({ client, registry: registry(), platform: "darwin" });
        await restarted.restoreWorkspace();
        await vi.waitFor(() => expect(restored).toHaveLength(1));
        restarted.dispose();
        expect(restored[0].claude_provider).toEqual(provider);

        resetWorkspace();
        const probe = launchProbe();
        const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
        await controller.resumeAgentSession(info(), { newPane: true });
        await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
        controller.dispose();
        expect(probe.launches[0].claude_provider).toEqual(provider);
      });

      it("앱에 그 제공자의 키가 없으면 설정을 따른다 — 사용자가 자기 환경 변수로 붙인 GLM 대화", async () => {
        observe("glm-5.4[1m]");
        const probe = launchProbe();
        const accept = probe.client.workloadLaunch;
        probe.client.workloadLaunch = async (request) => {
          const outcome = await accept(request);
          if (request.claude_provider) {
            throw new RpcClientError("INVALID_ARGUMENT", "no key", false, { reason_code: "zai_key_missing" });
          }
          return outcome;
        };
        const resume = info();
        seedWorkspace(savedPane({ phase: "exited", resume }));
        const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
        try {
          await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
          expect(probe.launches.map((launch) => launch.claude_provider)).toEqual([zai, undefined]);
          expect(probe.launches[1].request_id).not.toBe(probe.launches[0].request_id);
          expect(useWorkbenchStore.getState().panes["leaf-1"].workloadId).toBe("w-2");
        } finally { controller.dispose(); }
      });

      it("설정도 그 제공자인데 키가 없으면 사유를 남기고 멈춘다", async () => {
        usePreferences.setState({ claudeProvider: "zai-coding-plan" });
        observe("glm-5.4[1m]");
        const probe = launchProbe();
        probe.client.workloadLaunch = vi.fn().mockRejectedValue(
          new RpcClientError("INVALID_ARGUMENT", "no key", false, { reason_code: "zai_key_missing" }));
        const resume = info();
        seedWorkspace(savedPane({ phase: "exited", resume }));
        const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
        try {
          await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
          const pane = useWorkbenchStore.getState().panes["leaf-1"];
          expect(pane.phase).toBe("failed");
          expect(pane.error).toBe(t("settings.zai.launch.keyMissing"));
        } finally { controller.dispose(); }
      });

      it("데몬이 그 라우팅을 모르면 설정을 따른다", async () => {
        observe("MiniMax-M4[1m]");
        useWorkbenchStore.setState({ claudeMinimaxRouting: false });
        const probe = launchProbe();
        const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
        await controller.resumeAgentSession(info(), { newPane: true });
        await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
        controller.dispose();
        expect("claude_provider" in probe.launches[0]).toBe(false);
      });
    });
  });

  it("저장했던 exe가 이동했으면 현재 설치 경로에서 같은 대화를 한 번 연다", async () => {
    const probe = launchProbe();
    const launch = vi.spyOn(probe.client, "workloadLaunch")
      .mockRejectedValueOnce(new RpcClientError("PROGRAM_NOT_FOUND", "program file not found"));
    const controller = new SessionController({
      client: probe.client, registry: registry(), platform: "windows",
      resolveAgentCommand: async () => ({ program: "D:/new/claude.exe", argv: [] }),
    });
    try {
      await controller.resumeAgentSession(info(), { newPane: true });
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
      const [first, second] = launch.mock.calls.map(([request]) => request);
      expect(second).toMatchObject({ program: "D:/new/claude.exe", argv: first.argv, cwd: first.cwd });
      expect(second.request_id).not.toBe(first.request_id);
    } finally { controller.dispose(); }
  });

  it.each(["C:/npm/codex", "C:/npm/codex.cmd", "C:/Program Files/nodejs/node.exe"])(
    "Windows 재개 시 %s 기록에서 인터프리터와 스크립트 인자를 다시 찾는다",
    async (program) => {
      const probe = launchProbe();
      const controller = new SessionController({
        client: probe.client, registry: registry(), platform: "windows",
        resolveAgentCommand: async () => ({ program: "C:/node/node.exe", argv: ["C:/npm/codex.js"] }),
      });
      try {
        await controller.resumeAgentSession(info({ agent: "codex", program }), { newPane: true });
        await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
        expect(probe.launches[0].program).toBe("C:/node/node.exe");
        expect(probe.launches[0].argv.slice(0, 3)).toEqual(["C:/npm/codex.js", "resume", "agent-session-0001"]);
      } finally { controller.dispose(); }
    },
  );

  it("기록에 실행 경로가 없으면 시스템 탐지 결과를 쓴다", async () => {
    const probe = launchProbe();
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
      resolveAgentCommand: async (kind) => ({ program: `C:\\tools\\${kind}.exe`, argv: [] }),
    });

    await controller.resumeAgentSession(info({ program: null }), { newPane: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches[0].program).toBe("C:\\tools\\claude.exe");
    controller.dispose();
  });

  it("실행 파일을 못 찾으면 아무것도 실행하지 않고 문구만 남긴다", async () => {
    const probe = launchProbe();
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
      resolveAgentCommand: async () => null,
    });

    await controller.resumeAgentSession(info({ program: null }), { newPane: true });

    expect(probe.launches).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toContain("Claude Code");
    controller.dispose();
  });

  it("같은 pane에서 이어서 열면 재개 정보를 보존하고 새 PTY를 만든다", async () => {
    const probe = launchProbe();
    const resume = info();
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume, cwd: "/elsewhere" }),
    );
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
    });

    await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches[0]).toMatchObject({ mode: "shell", cwd: "/work/iyagi" });
    const pane = useWorkbenchStore.getState().panes["leaf-1"];
    expect(pane.resume).toEqual(resume);
    expect(pane.viewId).not.toBe("view-1");
    expect(pane.sessionId).toBe("s-1");
    controller.dispose();
  });

  it("연결에 실패한 에이전트 pane의 재시도는 작업이 끝났으면 곧바로 이어서 연다(클릭 한 번)", async () => {
    const probe = launchProbe();
    const base = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    // 실패 시점의 스토어는 작업을 모른다(복구가 스냅샷을 받기 전에 실패했다) —
    // 재시도는 최신 스냅샷을 받아 INTERRUPTED를 보고 이어서 연다.
    (probe.client as { systemSnapshot: unknown }).systemSnapshot = async () => ({
      ...base,
      workloads: [{
        workload_id: "w-old",
        session_id: "s-old",
        state: "INTERRUPTED",
        last_error_code: "DAEMON_RESTART",
        title: "claude",
        cwd: "/work/iyagi",
      }],
    });
    (probe.client as { agentSessionList: unknown }).agentSessionList = async () => [record()];
    seedWorkspace(savedPane({ phase: "failed", error: "DAEMON_UNAVAILABLE", resume: info() }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.retryPane("leaf-1");
      await new Promise((done) => setTimeout(done, 0));
      expect(probe.launches).toHaveLength(1);
      expect(JSON.stringify(probe.launches[0].argv)).toContain("agent-session-0001");
      expect(probe.launches[0].cwd).toBe("/work/iyagi");
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      expect(pane.sessionId).toBe("s-1");
      expect(pane.resume?.agentSessionId).toBe("agent-session-0001");
    } finally {
      controller.dispose();
    }
  });

  /** 재시도 시점의 최신 스냅샷: 이 pane의 작업은 데몬 재시작으로 끝났다(추가 작업은 덧붙인다). */
  async function interruptedSnapshot(probe: LaunchProbe, ...extra: object[]): Promise<void> {
    const base = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    (probe.client as { systemSnapshot: unknown }).systemSnapshot = async () => ({
      ...base,
      workloads: [{
        workload_id: "w-old", session_id: "s-old", state: "INTERRUPTED", last_error_code: "DAEMON_RESTART",
        title: "claude", cwd: "/work/iyagi",
      }, ...extra],
    });
  }

  it("재접속 실패로 살아 있다고 남은 세션이어도 실패 pane의 재시도는 대화를 곧바로 이어서 연다", async () => {
    const probe = launchProbe();
    await interruptedSnapshot(probe);
    (probe.client as { agentSessionList: unknown }).agentSessionList = async () => [record()];
    seedWorkspace(savedPane({ phase: "failed", error: "DAEMON_UNAVAILABLE", resume: info() }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    // 연결 실패(markAttachedPanesFailed)는 liveSessions를 비우지 않는다 — 이 pane이 자기 대화를
    // "다른 곳에서 실행 중"으로 잡으면 기록 재생으로 빠져 "이어서 열기"를 또 눌러야 했다.
    (controller as unknown as { liveSessions: Set<string> }).liveSessions.add("s-old");
    try {
      controller.retryPane("leaf-1");
      await new Promise((done) => setTimeout(done, 0));
      expect(probe.launches).toHaveLength(1);
      expect(probe.launches[0].argv).toContain("agent-session-0001");
    } finally {
      controller.dispose();
    }
  });

  it("실패 pane의 재시도는 같은 대화가 다른 탭에서 실행 중이어도 그 탭으로 옮겨 가거나 재생 중에 멈추지 않는다", async () => {
    const probe = launchProbe();
    await interruptedSnapshot(probe, {
      workload_id: "w-live", session_id: "s-live", state: "RUNNING", title: "claude", cwd: "/work/iyagi",
      agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
    });
    (probe.client as { agentSessionList: unknown }).agentSessionList = async () => [record()];
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "탭 1", root: makeLeaf("leaf-live", "view-live", "s-live") },
        { kind: "terminal", id: "tab-2", title: "탭 2", root: makeLeaf("leaf-1", "view-1", "s-old") },
      ],
      panes: {
        "leaf-live": savedPane({ leafId: "leaf-live", viewId: "view-live", sessionId: "s-live", workloadId: "w-live", phase: "live" }),
        "leaf-1": savedPane({ phase: "failed", error: "DAEMON_UNAVAILABLE" }),
      },
      activeTabId: "tab-2",
      focusedLeafId: "leaf-1",
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.retryPane("leaf-1");
      await new Promise((done) => setTimeout(done, 0));
      expect(useWorkbenchStore.getState().activeTabId).toBe("tab-2");
      expect(probe.launches).toHaveLength(0);
      // 이 pane의 기록을 다시 붙인다(이 시험의 attach는 실패한다) — "재생 중"에 갇히지
      // 않고 다시 붙기가 예약돼 있다.
      const retries = (controller as unknown as { attachRetries: Map<string, unknown> }).attachRetries;
      expect(retries.has("leaf-1")).toBe(true);
    } finally {
      controller.dispose();
    }
  });

  it("실패 pane의 재시도가 대화를 재개하지 못하면(실행 파일 없음) 실패 오버레이로 돌아간다", async () => {
    const probe = launchProbe();
    await interruptedSnapshot(probe);
    (probe.client as { agentSessionList: unknown }).agentSessionList = async () => [record({ program: null })];
    seedWorkspace(savedPane({ phase: "failed", error: "DAEMON_UNAVAILABLE" }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.retryPane("leaf-1");
      await new Promise((done) => setTimeout(done, 0));
      expect(probe.launches).toHaveLength(0);
      expect(useWorkbenchStore.getState().toast).toBeTruthy();
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      expect(pane.phase).toBe("failed");
      expect(pane.error).toBe("DAEMON_UNAVAILABLE");
    } finally {
      controller.dispose();
    }
  });

  it("새 셸(재시도)도 재개 기록을 지운다 — 오버레이가 남지 않게", async () => {
    const probe = launchProbe();
    seedWorkspace(
      savedPane({ sessionId: null, workloadId: null, phase: "exited", resume: info() }),
    );
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
    });

    controller.retryPane("leaf-1", { newShell: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(useWorkbenchStore.getState().panes["leaf-1"].resume ?? null).toBeNull();
    controller.dispose();
  });

  it("플래그처럼 보이는 세션 id는 실행 파일을 찾아보지도 않는다", async () => {
    const probe = launchProbe();
    let probed = false;
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
      resolveAgentCommand: async () => {
        probed = true;
        return { program: "C:\\tools\\claude.exe", argv: [] };
      },
    });

    await controller.resumeAgentSession(info({ agentSessionId: "--yolo" }), { newPane: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches).toHaveLength(0);
    expect(probed).toBe(false);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.launchFailed"));
    controller.dispose();
  });

  it("자리를 못 만들었는데 아무 문구도 없으면 재개 실패를 알린다", async () => {
    const probe = launchProbe();
    seedWorkspace(savedPane());
    // 포커스된 pane이 없으면 분할은 조용히 거절된다 — 예전에는 아무 일도
    // 일어나지 않은 것처럼 보였다.
    useWorkbenchStore.setState({ focusedLeafId: null });
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
    });

    await controller.resumeAgentSession(info(), { newPane: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.launchFailed"));
    controller.dispose();
  });

  it("한도 때문에 거절됐으면 더 구체적인 문구를 덮지 않는다", async () => {
    const probe = launchProbe();
    seedWorkspace(
      ...Array.from({ length: MAX_PANES_PER_TAB }, (_unused, index) =>
        savedPane({
          leafId: `leaf-${index}`,
          viewId: `view-${index}`,
          sessionId: null,
          workloadId: null,
        }),
      ),
    );
    const controller = new SessionController({
      client: probe.client,
      registry: registry(),
      platform: "windows",
    });

    await controller.resumeAgentSession(info(), { newPane: true });
    await new Promise((done) => setTimeout(done, 0));

    expect(probe.launches).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toBe(paneLimitText(MAX_PANES_PER_TAB));
    controller.dispose();
  });
});

/**
 * 3) 감지된 에이전트 배지(04-ui §5-1): 텔레메트리는 내용이 같아도 매 틱
 *    새 객체를 싣고 오므로, 값이 같으면 pane을 갈아 끼우지 않는다(참조
 *    비교였을 때는 workload.changed마다 모든 header가 다시 그려졌다).
 */
describe("refreshPaneAgents: 값이 같은 감지 결과는 pane을 건드리지 않는다", () => {
  function agentStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      agent: "claude",
      pid: 4321,
      detected_at_ms: 100,
      session_id: "agent-session-0001",
      session_name: "iyagi",
      session_source: "registry",
      session_status: "idle",
      ...overrides,
    };
  }

  function changed(agent: Record<string, unknown> | null): DaemonEvent {
    return {
      kind: "workload.changed",
      payload: {
        workload_id: "w-old",
        session_id: "s-old",
        mode: "shell",
        state: "RUNNING",
        priority: 1,
        title: "zsh",
        cwd: "/work/iyagi",
        program: "/bin/zsh",
        reservation_bytes: "2147483648",
        cpu_slots: 1,
        enforcement: "observe",
        root_exited: false,
        cancel_requested: false,
        exit_code: null,
        queue_reason: null,
        connection: "attached",
        usage: null,
        agent,
      },
    } as unknown as DaemonEvent;
  }

  function liveController(): SessionController {
    seedWorkspace(savedPane({ phase: "live" }));
    return new SessionController({
      client: launchProbe().client,
      registry: registry(),
      platform: "darwin",
    });
  }

  it("같은 내용의 새 객체가 와도 pane을 다시 쓰지 않는다", () => {
    const controller = liveController();

    controller.handleEvent(changed(agentStatus()));
    const pane = useWorkbenchStore.getState().panes["leaf-1"];
    expect(pane.agent?.session_name).toBe("iyagi");

    controller.handleEvent(changed(agentStatus()));
    expect(useWorkbenchStore.getState().panes["leaf-1"]).toBe(pane);

    // 값이 바뀌면 그대로 따라간다.
    controller.handleEvent(changed(agentStatus({ session_status: "busy" })));
    expect(useWorkbenchStore.getState().panes["leaf-1"].agent?.session_status).toBe("busy");
    controller.dispose();
  });

  it("없는 선택 필드·undefined·null은 같은 값으로 본다(계약이 늘어도 안전)", () => {
    const controller = liveController();

    controller.handleEvent(changed(agentStatus({ model: null })));
    const pane = useWorkbenchStore.getState().panes["leaf-1"];

    controller.handleEvent(changed(agentStatus({ model: undefined })));
    expect(useWorkbenchStore.getState().panes["leaf-1"]).toBe(pane);

    controller.handleEvent(changed(agentStatus()));
    expect(useWorkbenchStore.getState().panes["leaf-1"]).toBe(pane);

    // 실제 값이 들어오면 갱신한다.
    controller.handleEvent(changed(agentStatus({ model: "Opus 5 (1M context)" })));
    expect(useWorkbenchStore.getState().panes["leaf-1"].agent?.model).toBe("Opus 5 (1M context)");
    controller.dispose();
  });

  it("에이전트가 사라지면 배지를 내린다", () => {
    const controller = liveController();
    controller.handleEvent(changed(agentStatus()));
    controller.handleEvent(changed(null));
    expect(useWorkbenchStore.getState().panes["leaf-1"].agent).toBeNull();
    controller.dispose();
  });
});

/**
 * 4) 목록 seam: mock이 데몬과 같은 순서·중복 제거를 하지 않으면 순서에
 *    의존하는 버그가 시험에서 드러나지 않는다(02 §8).
 */
describe("MockDaemonClient.agentSessionList: 데몬과 같은 순서·중복 제거", () => {
  it("last_seen_at 내림차순으로 돌려주고 (agent, 세션 id) 중복은 최근 것만 남긴다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([
      record({ id: "rec-a-old", agent_session_id: "sess-a", last_seen_at: "2026-09-12T01:00:00Z" }),
      record({ id: "rec-b", agent_session_id: "sess-b", last_seen_at: "2026-09-12T02:00:00Z" }),
      record({ id: "rec-a-new", agent_session_id: "sess-a", last_seen_at: "2026-09-12T03:00:00Z" }),
      // 같은 세션 id라도 에이전트가 다르면 다른 대화다.
      record({
        id: "rec-codex",
        agent: "codex",
        agent_session_id: "sess-a",
        last_seen_at: "2026-09-12T00:30:00Z",
      }),
    ]);

    const list = await client.agentSessionList({});
    expect(list.map((r) => r.id)).toEqual(["rec-a-new", "rec-b", "rec-codex"]);
    client.dispose();
  });

  it("last_seen_at 동률은 id 내림차순으로 가른다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    const at = "2026-09-12T01:00:00Z";
    client.seedAgentSessions([
      record({ id: "rec-1", agent_session_id: "sess-a", last_seen_at: at }),
      record({ id: "rec-2", agent_session_id: "sess-a", last_seen_at: at }),
      record({ id: "rec-3", agent_session_id: "sess-b", last_seen_at: at }),
    ]);

    const list = await client.agentSessionList({});
    expect(list.map((r) => r.id)).toEqual(["rec-3", "rec-2"]);
    client.dispose();
  });

  it("cwd로 걸러낸 뒤 limit을 적용한다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([
      record({ id: "rec-here-1", agent_session_id: "sess-a", last_seen_at: "2026-09-12T01:00:00Z" }),
      record({ id: "rec-here-2", agent_session_id: "sess-b", last_seen_at: "2026-09-12T02:00:00Z" }),
      record({ id: "rec-there", agent_session_id: "sess-c", cwd: "/elsewhere" }),
    ]);

    expect((await client.agentSessionList({ cwd: "/elsewhere" })).map((r) => r.id)).toEqual([
      "rec-there",
    ]);
    expect((await client.agentSessionList({ limit: 1 })).map((r) => r.id)).toEqual(["rec-here-2"]);
    client.dispose();
  });
});


describe("대기열 터미널 연결에서 종료된 에이전트 복구", () => {
  function workload(state: "FAILED" | "RUNNING" | "INTERRUPTED" = "FAILED", sessionId: string | null = "s-old") {
    return {
      workload_id: "w-old", session_id: sessionId, state, mode: "shell" as const,
      priority: 1 as const, title: "zsh", cwd: "/work/iyagi", program: "/bin/zsh",
      reservation_bytes: "0", cpu_slots: 1, enforcement: "observe" as const,
      root_exited: state !== "RUNNING", cancel_requested: false, connection: "detached" as const,
      relief: { kind: "NONE" } as const, guard: { kind: "NONE" } as const, guard_warning: null, protected: false,
    };
  }

  it.each(["claude", "codex", "opencode"] as const)("%s: 연결 클릭이 정확한 세션과 cwd로 재개한다", async (agent) => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([
      record({ id: "unrelated", workload_id: "other", pty_session_id: "other", agent_session_id: "wrong" }),
      record({ agent, program: `C:/tools/${agent}.exe` }),
    ]);
    useWorkbenchStore.setState({ workloads: [workload()] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    await Promise.all([controller.attachWorkloadTerminal("w-old"), controller.attachWorkloadTerminal("w-old")]);
    expect(probe.launches).toHaveLength(1);
    expect(probe.launches[0]).toMatchObject({ program: `C:/tools/${agent}.exe`, cwd: "/work/iyagi" });
    expect(probe.launches[0].argv).toContain("agent-session-0001");
    expect(probe.launches[0].argv).not.toContain("wrong");
    // 재개한 새 작업이 끝난 작업을 이어받아 최근 종료에서 빠진다.
    await vi.waitFor(() => expect(useWorkbenchStore.getState().workloadMemory["w-old"]?.recoveredBy).toBe("w-1"));
    controller.dispose();
  });

  it("PTY가 사라진 INTERRUPTED 작업도 기록으로 복구한다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record()]);
    useWorkbenchStore.setState({ workloads: [workload("INTERRUPTED", null)] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    await controller.attachWorkloadTerminal("w-old");
    expect(probe.launches).toHaveLength(1);
    controller.dispose();
  });

  it("종료 pane이 남아 있으면 그 자리에서 복구한다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record()]);
    seedWorkspace(savedPane({ phase: "exited" }));
    useWorkbenchStore.setState({ workloads: [workload()] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    await controller.attachWorkloadTerminal("w-old");
    expect(Object.keys(useWorkbenchStore.getState().panes)).toEqual(["leaf-1"]);
    expect(useWorkbenchStore.getState().panes["leaf-1"].sessionId).toBe("s-1");
    expect(probe.launches).toHaveLength(1);
    controller.dispose();
  });

  it("끝남을 듣지 못해 살아 보이는 일반 터미널 창도 오지 않을 끝남을 기다리지 않고 그 자리에서 새 셸로 잇는다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([]);
    seedWorkspace(savedPane({ phase: "live" }));
    useWorkbenchStore.setState({ workloadMemory: {}, workloads: [workload()] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    await controller.attachWorkloadTerminal("w-old");
    await vi.waitFor(() => expect(useWorkbenchStore.getState().panes["leaf-1"]?.sessionId).toBe("s-1"));
    expect(probe.launches).toHaveLength(1);
    expect(Object.keys(useWorkbenchStore.getState().panes)).toEqual(["leaf-1"]);
    expect(useWorkbenchStore.getState().workloadMemory["w-old"]?.recoveredBy).toBe("w-1");
    controller.dispose();
  });

  it.each([
    ["살아 있는 작업은 재실행 없이", "RUNNING", [record()]],
    // 일반 터미널: 이전 출력부터 재생한다. 새 셸은 재생이 끝난 뒤 같은 창에서 잇는다(통합 테스트).
    ["다른 작업의 기록만 있는 일반 터미널은 재생부터", "FAILED", [record({ workload_id: "other", pty_session_id: "other" })]],
    ["기록 없는 일반 터미널은 재생부터", "FAILED", []],
  ] as const)("%s 기존 PTY에 연결한다", async (_name, state, records) => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue(records);
    useWorkbenchStore.setState({ workloads: [workload(state)] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => undefined);
    await controller.attachWorkloadTerminal("w-old");
    expect(attach).toHaveBeenCalledWith("s-old", "w-old", "local");
    expect(probe.launches).toHaveLength(0);
    controller.dispose();
  });

  it("같은 대화가 다른 작업에서 실행 중이면 끝난 출력 대신 그 터미널로 간다", async () => {
    const probe = launchProbe();
    // 데몬은 같은 대화를 관찰 중인 살아 있는 작업이 있으면 과거 기록도 active로 알린다.
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record({ active: true })]);
    seedWorkspace(
      savedPane({ sessionId: "s-other", workloadId: "w-other", phase: "live" }),
      savedPane({ leafId: "leaf-2", viewId: "view-2", sessionId: "s-live", workloadId: "w-live", phase: "live" }),
    );
    useWorkbenchStore.setState({
      workloadMemory: {},
      workloads: [
        workload(),
        {
          ...workload("RUNNING", "s-live"),
          workload_id: "w-live",
          agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
        },
      ],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane");
    await controller.attachWorkloadTerminal("w-old");
    expect(attach).not.toHaveBeenCalled();
    expect(probe.launches).toHaveLength(0);
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-2");
    expect(useWorkbenchStore.getState().workloadMemory["w-old"]?.recoveredBy).toBe("w-live");
    controller.dispose();
  });

  it("실행 중인 대화가 어느 창에도 없으면 그 실행을 새 창으로 연결한다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record({ active: true })]);
    useWorkbenchStore.setState({
      workloadMemory: {},
      workloads: [
        workload(),
        {
          ...workload("RUNNING", "s-live"),
          workload_id: "w-live",
          agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
        },
      ],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => undefined);
    await controller.attachWorkloadTerminal("w-old");
    expect(attach).toHaveBeenCalledWith("s-live", "w-live");
    expect(probe.launches).toHaveLength(0);
    controller.dispose();
  });

  it("실행 중이라는 기록만 있고 그 실행을 모르면 알리고 끝난 출력은 열지 않는다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record({ active: true })]);
    useWorkbenchStore.setState({ workloadMemory: {}, workloads: [workload()] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => undefined);
    await controller.attachWorkloadTerminal("w-old");
    expect(attach).not.toHaveBeenCalled();
    expect(probe.launches).toHaveLength(0);
    expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.alreadyRunning"));
    expect(useWorkbenchStore.getState().workloadMemory["w-old"]?.recoveredBy ?? null).toBeNull();
    controller.dispose();
  });

  it("일괄 재개는 기록이 있는 대화만 차례로 열고 결과를 한 줄로 알린다", async () => {
    const probe = launchProbe();
    // 기록이 있는 대화 둘과, 기록이 사라진 일반 터미널 하나.
    probe.client.agentSessionList = vi.fn().mockImplementation(async (params: { workload_id?: string }) =>
      params.workload_id === "w-plain"
        ? []
        : [record({ workload_id: params.workload_id, pty_session_id: `s-${params.workload_id}`, agent_session_id: `agent-${params.workload_id}` })],
    );
    useWorkbenchStore.setState({
      workloadMemory: {},
      workloads: [
        { ...workload(), workload_id: "w-a", session_id: "s-w-a" },
        { ...workload(), workload_id: "w-b", session_id: "s-w-b" },
        { ...workload(), workload_id: "w-plain", session_id: "s-w-plain", title: "Plain terminal" },
      ],
    });
    useStartTimers();
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.resumeAgentWorkloads(["w-a", "w-b", "w-plain"]);
      // 시작 줄: 첫 대화는 곧바로, 둘째는 1.5초 간격 뒤에 뜬다 — 일괄 재개는 그사이
      // 기다리지 않고 자리(대기 표시)만 잡아 둔 채 결과를 알린다.
      expect(probe.launches).toHaveLength(1);
      expect(useWorkbenchStore.getState().toast).toBe(t("queue.resumeAll.partialWithNames", {
        n: 2,
        failed: 1,
        names: "Plain terminal",
        extra: "",
      }));
      await vi.advanceTimersByTimeAsync(1600);
      // 기록 없는 터미널은 새 셸로 잇지 않는다 — 대화 둘만 실행한다.
      expect(probe.launches).toHaveLength(2);
      expect(probe.launches.map((launch) => launch.argv.join(" "))).toEqual([
        expect.stringContaining("agent-w-a"),
        expect.stringContaining("agent-w-b"),
      ]);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("일괄 재개 중 다른 요청을 받으면 대기 이유를 알리고 첫 요청이 끝난 뒤 재시도를 허용한다", async () => {
    const probe = launchProbe();
    let finish!: () => void;
    const pending = new Promise<AgentSessionRecord[]>(resolve => { finish = () => resolve([]); });
    const list = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([record()]);
    probe.client.agentSessionList = list;
    useWorkbenchStore.setState({
      workloadMemory: {},
      workloads: [{ ...workload("FAILED", "s-first"), workload_id: "w-first", title: "First" }, workload()],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      const first = controller.resumeAgentWorkloads(["w-first"]);
      await controller.resumeAgentWorkloads(["w-old"]);
      expect(list).toHaveBeenCalledOnce();
      expect(probe.launches).toHaveLength(0);
      expect(useWorkbenchStore.getState().toast).toBe(t("queue.resumeAll.busy"));
      finish();
      await first;
      expect(useWorkbenchStore.getState().toast).toBe(t("queue.resumeAll.partialWithNames", {
        n: 0, failed: 1, names: "First", extra: "",
      }));
      await controller.resumeAgentWorkloads(["w-old"]);
      expect(probe.launches).toHaveLength(1);
      expect(useWorkbenchStore.getState().toast).toBe(t("queue.resumeAll.done", { n: 1 }));
    } finally {
      finish();
      controller.dispose();
    }
  });

  it("일괄 재개 확인 중 실행 상태로 바뀐 작업에 일반 터미널을 연결하지 않는다", async () => {
    const probe = launchProbe();
    useWorkbenchStore.setState({ workloadMemory: {}, workloads: [workload()] });
    const selected = useWorkbenchStore.getState().workloads.map(w => w.workload_id);
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    const attach = vi.spyOn(controller, "attachSessionToNewPane").mockImplementation(() => {});
    try {
      useWorkbenchStore.setState({ workloads: [workload("RUNNING", "s-new")] });
      await controller.resumeAgentWorkloads(selected);
      expect(attach).not.toHaveBeenCalled();
      expect(probe.launches).toHaveLength(0);
      expect(useWorkbenchStore.getState().toast).toBe(t("queue.resumeAll.partialWithNames", {
        n: 0, failed: 1, names: "zsh", extra: "",
      }));
      await controller.attachWorkloadTerminal("w-old");
      expect(attach).toHaveBeenCalledWith("s-new", "w-old", "local");
    } finally {
      controller.dispose();
    }
  });

  it("일괄 재개가 도는 중에는 같은 요청을 겹쳐 실행하지 않는다", async () => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record()]);
    useWorkbenchStore.setState({ workloadMemory: {}, workloads: [workload()] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    await Promise.all([
      controller.resumeAgentWorkloads(["w-old"]),
      controller.resumeAgentWorkloads(["w-old"]),
    ]);
    expect(probe.launches).toHaveLength(1);
    controller.dispose();
  });
});


describe("비정상 종료 복구 회귀", () => {
  const agents = ["claude", "codex", "opencode", "kimi", "mcode"] as const;
  it.each(agents)("%s: 프로세스 마킹은 저장·재시작 뒤 정확한 ID로 한 번만 복구한다", async agent => {
    seedWorkspace(savedPane({ phase: "live" }));
    useWorkbenchStore.getState().paneAgent("leaf-1", {
      agent, pid: 1234, detected_at_ms: 1, session_id: "marked-conversation",
    });
    useWorkbenchStore.getState().paneAgent("leaf-1", null);
    const saved = decodeWorkspace(encodeWorkspace(useWorkbenchStore.getState()))!;
    resetWorkspace();
    useWorkbenchStore.setState(saved);
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([]);
    // 실행 요청을 끝내지 않는다 — 자동 재개가 도는 중에 '연결'을 누른 경우다.
    probe.client.workloadLaunch = ((request: LaunchRequest) => {
      probe.launches.push(request);
      return new Promise(() => undefined);
    }) as DaemonClient["workloadLaunch"];
    const base = await new MockDaemonClient({ resourceIntervalMs: 0 }).systemSnapshot();
    probe.client.systemSnapshot = async () => base;
    probe.client.interventionList = async () => [];
    const controller = new SessionController({
      client: probe.client, registry: registry(), platform: "windows",
      resolveAgentCommand: async kind => ({ program: `C:/tools/${kind}.exe`, argv: [] }),
    });
    try {
      await controller.restoreWorkspace();
      // 재시작 복원이 저장된 마킹 ID로 그 자리에서 바로 이어서 연다.
      await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
      expect(probe.launches[0]).toMatchObject({ program: `C:/tools/${agent}.exe`, cwd: "/work/iyagi" });
      expect(probe.launches[0].argv).toContain("marked-conversation");
      expect(useWorkbenchStore.getState().panes["leaf-1"].resume?.agentSessionId).toBe("marked-conversation");
      // 그사이 '연결'을 두 번 눌러도 같은 대화를 또 띄우지 않는다.
      useWorkbenchStore.setState({ workloads: [{ workload_id: "w-old", session_id: "s-old", state: "INTERRUPTED" } as never] });
      await Promise.all([controller.attachWorkloadTerminal("w-old"), controller.attachWorkloadTerminal("w-old")]);
      expect(probe.launches).toHaveLength(1);
      expect(Object.keys(useWorkbenchStore.getState().panes)).toEqual(["leaf-1"]);
    } finally { controller.dispose(); }
  });

  it.each(agents)("%s: 종료 pane의 재실행도 새 셸 대신 대화를 한 번 재개한다", async agent => {
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([]);
    seedWorkspace(savedPane({ phase: "exited", resume: info({ agent, program: `C:/tools/${agent}.exe` }) }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    controller.retryPane("leaf-1");
    controller.retryPane("leaf-1");
    await new Promise(done => setTimeout(done, 0));
    expect(probe.launches).toHaveLength(1);
    expect(probe.launches[0].argv).toContain("agent-session-0001");
    controller.dispose();
  });

  it("같은 대화가 다른 탭에서 실행 중이면 종료 pane의 다시 시작은 그 탭으로 옮겨 가지 않고 이 자리에서 새 셸을 연다", async () => {
    const probe = launchProbe();
    // 이 pane의 작업에는 끝난 대화 기록이 있지만, 같은 대화가 첫 탭에서 돌고 있다.
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record()]);
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-1", title: "탭 1", root: makeLeaf("leaf-live", "view-live", "s-live") },
        { kind: "terminal", id: "tab-2", title: "탭 2", root: makeLeaf("leaf-1", "view-1", "s-old") },
      ],
      panes: {
        "leaf-live": savedPane({ leafId: "leaf-live", viewId: "view-live", sessionId: "s-live", workloadId: "w-live", phase: "live" }),
        "leaf-1": savedPane({ phase: "exited" }),
      },
      activeTabId: "tab-2",
      focusedLeafId: "leaf-1",
      workloads: [{
        workload_id: "w-live", session_id: "s-live", state: "RUNNING", mode: "shell",
        agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
      } as never],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.retryPane("leaf-1");
      await new Promise(done => setTimeout(done, 0));
      expect(useWorkbenchStore.getState().activeTabId).toBe("tab-2");
      expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-1");
      expect(probe.launches).toHaveLength(1);
      expect(probe.launches[0].argv).not.toContain("agent-session-0001");
      expect(useWorkbenchStore.getState().panes["leaf-1"].sessionId).toBe("s-1");
    } finally {
      controller.dispose();
    }
  });

  it("재개 기록이 있는 종료 pane도 같은 대화가 다른 창에서 실행 중이면 다시 시작이 그 자리에서 새 셸을 연다", async () => {
    // 메뉴의 "다시 시작": 예전에는 아무 일도 하지 않았다(알림·이동·실행 모두 없음).
    const probe = launchProbe();
    probe.client.agentSessionList = vi.fn().mockResolvedValue([record()]);
    seedWorkspace(
      savedPane({ phase: "exited", resume: info() }),
      savedPane({ leafId: "leaf-live", viewId: "view-live", sessionId: "s-live", workloadId: "w-live", phase: "live" }),
    );
    useWorkbenchStore.setState({
      workloads: [{
        workload_id: "w-live", session_id: "s-live", state: "RUNNING", mode: "shell",
        agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
      } as never],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.retryPane("leaf-1");
      await new Promise(done => setTimeout(done, 0));
      expect(probe.launches).toHaveLength(1);
      expect(probe.launches[0].argv).not.toContain("agent-session-0001");
      const pane = useWorkbenchStore.getState().panes["leaf-1"];
      expect(pane.sessionId).toBe("s-1");
      expect(pane.resume ?? null).toBeNull();
      expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-1");
    } finally {
      controller.dispose();
    }
  });

  it("mission 탭을 보던 중에 살아 있는 세션을 연결하면 새 터미널 탭을 하나만 열고 그리로 간다", () => {
    // 예전에는 addTab이 활성 탭을 바꾸지 않아 스스로를 끝없이 다시 불렀다(빈 탭 수천 개 + 스택 넘침).
    const probe = launchProbe();
    useWorkbenchStore.setState({
      tabs: [{ kind: "mission", id: "m-1", title: "mission", missionId: "mission-1" }],
      panes: {},
      activeTabId: "m-1",
      focusedLeafId: null,
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      controller.attachSessionToNewPane("s-live", "w-live");
      const state = useWorkbenchStore.getState();
      expect(state.tabs).toHaveLength(2);
      expect(state.tabs.find(tab => tab.id === state.activeTabId)?.kind).toBe("terminal");
      expect(Object.values(state.panes).map(pane => pane.sessionId)).toEqual(["s-live"]);
    } finally {
      controller.dispose();
    }
  });

  it.each(["claude", "codex", "opencode"] as const)("%s: 최근 200건 밖의 기록도 원래 pane에서 복구한다", async (agent) => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([record({ agent }), ...Array.from({ length: 200 }, (_, i) => record({
      id: `new-${i}`, workload_id: `new-w-${i}`, pty_session_id: `new-s-${i}`,
      agent_session_id: `new-agent-${i}`, last_seen_at: "2026-09-13T00:00:00Z",
    }))]);
    seedWorkspace(savedPane());
    const list = vi.spyOn(client, "agentSessionList");
    const launches = holdLaunches(client);
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      expect(useWorkbenchStore.getState().panes["leaf-1"].resume?.agentSessionId).toBe("agent-session-0001");
      expect(list).toHaveBeenCalledWith({ workload_id: "w-old", pty_session_id: "s-old", limit: 1 });
      await vi.waitFor(() => expect(launches).toHaveLength(1));
      expect(commandLine(launches[0])).toContain("agent-session-0001");
    } finally { controller.dispose(); }
  });

  it.each(["claude", "codex", "opencode"] as const)("%s: 재시작으로 cwd와 PTY가 사라져도 작업 ID로 재개한다", async (agent) => {
    const probe = launchProbe();
    const history = new MockDaemonClient({ resourceIntervalMs: 0 });
    history.seedAgentSessions([record({ agent, program: `C:/tools/${agent}.exe` })]);
    probe.client.agentSessionList = vi.fn(params => history.agentSessionList(params));
    useWorkbenchStore.setState({ workloads: [{
      workload_id: "w-old", session_id: null, state: "INTERRUPTED", cwd: "", last_error_code: "DAEMON_RESTART",
    } as never] });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.attachWorkloadTerminal("w-old");
      expect(probe.launches).toHaveLength(1);
      expect(probe.launches[0]).toMatchObject({ cwd: "/work/iyagi", program: `C:/tools/${agent}.exe` });
      expect(probe.launches[0].argv).toContain("agent-session-0001");
      expect(probe.client.agentSessionList).toHaveBeenCalledWith({ workload_id: "w-old", pty_session_id: null, limit: 1 });
    } finally { controller.dispose(); }
  });

  it("mock도 실제 DB처럼 빈 cwd를 정확히 일치시킨다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([record()]);
    expect(await client.agentSessionList({ cwd: "" })).toEqual([]);
    expect(await client.agentSessionList({})).toHaveLength(1);
  });

  it("다른 pane에서 이미 재개한 대화는 과거 작업을 조회해도 재실행하지 않는다", async () => {
    const client = new MockDaemonClient({ resourceIntervalMs: 0 });
    client.seedAgentSessions([record(), record({
      id: "new-record", workload_id: "new-workload", pty_session_id: "new-pty", active: true,
      last_seen_at: "2026-09-13T00:00:00Z",
    })]);
    const records = await client.agentSessionList({ workload_id: "w-old" });
    expect(records).toHaveLength(1);
    expect(records[0].active).toBe(true);
    seedWorkspace(savedPane());
    const controller = new SessionController({ client, registry: registry(), platform: "darwin" });
    try {
      await controller.restoreWorkspace();
      expect(useWorkbenchStore.getState().panes["leaf-1"].resume ?? null).toBeNull();
    } finally { controller.dispose(); }
  });
});

/**
 * "이어서 열기"를 눌렀는데 아무것도 열리지 않는 무음 실패 회귀.
 * 열쇠(대화별 자리)가 남거나, 줄에서 조용히 버려지거나, 다른 곳에서 실행 중으로
 * 오판되면 눌러도 아무 반응이 없었다 — 이제는 치유되거나 알린다.
 */
describe("이어서 열기 무음 실패 회귀", () => {
  const exitedPane = (resume: AgentResumeInfo, overrides: Partial<PaneMeta> = {}): PaneMeta =>
    savedPane({ sessionId: null, workloadId: null, phase: "exited", resume, ...overrides });

  it("줄에 세우다 예외가 나도 열쇠가 남지 않아 다음 클릭이 이어서 연다", async () => {
    const probe = launchProbe();
    const resume = info();
    seedWorkspace(exitedPane(resume));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      const pool = (controller as unknown as { startPool: { enqueue: (job: unknown) => Promise<void> | null } }).startPool;
      const enqueue = vi.spyOn(pool, "enqueue").mockImplementationOnce(() => {
        throw new Error("pool broke");
      });
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      expect(probe.launches).toHaveLength(0);
      expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.launchFailed"));
      enqueue.mockRestore();

      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
      expect(probe.launches[0].argv).toContain("agent-session-0001");
    } finally { controller.dispose(); }
  });

  it("줄에도 없고 시작 중도 아닌 낡은 열쇠는 스스로 치우고 이어서 연다", async () => {
    const probe = launchProbe();
    const resume = info();
    seedWorkspace(exitedPane(resume));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      const internals = controller as unknown as {
        pendingAgentResumes: Map<string, string>;
        startPool: { holds(id: string): boolean };
      };
      internals.pendingAgentResumes.set(JSON.stringify(["local", "claude", "agent-session-0001"]), "leaf-1");
      expect(internals.startPool.holds("leaf-1")).toBe(false);

      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      await vi.waitFor(() => expect(probe.launches).toHaveLength(1));
      expect(probe.launches[0].argv).toContain("agent-session-0001");
    } finally { controller.dispose(); }
  });

  it("대기 중 자리가 바뀌어 버려지면 알리고 버튼을 남긴다", async () => {
    useStartTimers();
    const probe = launchProbe();
    const resume = info();
    const other = info({ recordId: "rec-2", agentSessionId: "agent-session-0002", cwd: "/work/web", title: "web" });
    seedWorkspace(exitedPane(resume), exitedPane(other, { leafId: "leaf-2", viewId: "view-2" }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      expect(probe.launches).toHaveLength(1);
      // 둘째는 시작 간격 때문에 줄에서 차례를 기다린다.
      await controller.resumeAgentSession(other, { leafId: "leaf-2" });
      expect(controller.isStartPending("leaf-2")).toBe(true);

      // 기다리는 사이 자동 복구가 이 자리를 새 view로 바꿨다.
      useWorkbenchStore.setState((s) => ({
        panes: { ...s.panes, "leaf-2": { ...s.panes["leaf-2"], viewId: "view-2b" } },
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(controller.isStartPending("leaf-2")).toBe(false);
      expect(probe.launches).toHaveLength(1);
      expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.slotChanged"));
      expect(useWorkbenchStore.getState().panes["leaf-2"]).toMatchObject({ phase: "exited", resume: other });

      // 다시 누르면 그 자리에서 이어서 연다.
      await controller.resumeAgentSession(other, { leafId: "leaf-2" });
      expect(probe.launches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1800);
      expect(probe.launches).toHaveLength(2);
      expect(probe.launches[1].argv).toContain("agent-session-0002");
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("같은 대화가 다른 터미널에서 실행 중이면 옮겨 가고 그 사실을 알린다", async () => {
    const probe = launchProbe();
    const resume = info();
    seedWorkspace(
      exitedPane(resume),
      savedPane({ leafId: "leaf-live", viewId: "view-live", sessionId: "s-live", workloadId: "w-live", phase: "live" }),
    );
    useWorkbenchStore.setState({
      workloads: [{
        workload_id: "w-live", session_id: "s-live", state: "RUNNING", mode: "shell",
        agent: { agent: "claude", pid: 7, detected_at_ms: 1, session_id: "agent-session-0001" },
      } as never],
    });
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      expect(probe.launches).toHaveLength(0);
      expect(useWorkbenchStore.getState().focusedLeafId).toBe("leaf-live");
      expect(useWorkbenchStore.getState().toast).toBe(t("terminal.resume.alreadyRunning"));
    } finally { controller.dispose(); }
  });

  it("대기 중 '새 셸'을 고르면 알리지 않고 새 셸을 연다", async () => {
    useStartTimers();
    const probe = launchProbe();
    const resume = info();
    const other = info({ recordId: "rec-2", agentSessionId: "agent-session-0002", cwd: "/work/web", title: "web" });
    seedWorkspace(exitedPane(resume), exitedPane(other, { leafId: "leaf-2", viewId: "view-2" }));
    const controller = new SessionController({ client: probe.client, registry: registry(), platform: "windows" });
    try {
      await controller.resumeAgentSession(resume, { leafId: "leaf-1" });
      await controller.resumeAgentSession(other, { leafId: "leaf-2" });
      expect(controller.isStartPending("leaf-2")).toBe(true);

      // 사용자가 직접 다른 일을 골랐다 — 버려진 이어서 열기는 조용히 사라지고 새 셸이 열린다.
      controller.retryPane("leaf-2", { newShell: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.isStartPending("leaf-2")).toBe(false);
      expect(useWorkbenchStore.getState().toast ?? null).not.toBe(t("terminal.resume.slotChanged"));
      await vi.waitFor(() => expect(probe.launches).toHaveLength(2));
      expect(probe.launches[1].argv).not.toContain("agent-session-0002");
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });
});
