/**
 * 끝난 에이전트 대화 여러 개를 한 번에 이어서 열 때(대기열의 "모두 재개") 일부만 시작에 실패한 뒤의 다시 시도.
 *
 * 시작에 실패한 창은 그 대화의 재개 정보를 쥔 채 실패로 남는다. 대기열에서 그 작업을 다시 열면(행의 연결,
 * 또는 "모두 재개"를 다시) 새 창을 하나 더 열고 실패한 창을 그대로 두었다 — 같은 대화의 창이 둘이 됐다.
 * 다시 시도는 남아 있는 그 창에서 한다.
 */
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { HostClientManager } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { RpcClientError } from "../daemon/client";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { makeLeaf, type SplitNode } from "./splitTree";

const IDS = ["a", "b", "c"] as const;
const conversation = (id: string) => `agent-session-${id}`;

const fakeTerminal = (): TerminalLike => ({
  open: () => undefined, write: () => undefined, resize: () => undefined, dispose: () => undefined,
  onData: () => ({ dispose: () => undefined }), hasSelection: () => false, getSelection: () => "",
  attachCustomKeyEventHandler: () => undefined, loadAddon: () => undefined, element: null, options: { fontSize: 13 },
});
const registry = () => new TerminalRegistry({
  createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
});
const record = (id: string): AgentSessionRecord => ({
  id: `rec-${id}`, workload_id: `w-${id}`, pty_session_id: `s-${id}`, agent: "claude", agent_session_id: conversation(id),
  cwd: "/work/iyagi", title: `conv ${id}`, program: "C:/tools/claude.exe", source: "registry",
  first_seen_at: "2026-09-12T00:00:00Z", last_seen_at: "2026-09-12T01:00:00Z", ended_at: "2026-09-12T01:05:00Z",
  end_reason: "workload_exited", active: false,
});
const ended = (id: string): WorkloadSummary => ({
  workload_id: `w-${id}`, session_id: `s-${id}`, state: "FAILED", mode: "shell", priority: 1, title: `term ${id}`,
  cwd: "/work/iyagi", program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe",
  root_exited: true, cancel_requested: false, connection: "detached",
  relief: { kind: "NONE" }, guard: { kind: "NONE" }, guard_warning: null, protected: false,
} as WorkloadSummary);
const exitedPane = (id: string): PaneMeta => ({
  leafId: `leaf-${id}`, viewId: `view-${id}`, sessionId: `s-${id}`, workloadId: `w-${id}`, title: `term ${id}`,
  cwd: "/work/iyagi", phase: "exited", error: null, usage: null, flowBlocked: false,
});

const original = useWorkbenchStore.getState();
afterEach(() => {
  vi.useRealTimers();
  useWorkbenchStore.setState(original, true);
});

/** 끝난 대화 셋(a·b·c). `withPanes`면 끝난 창이 남아 있고, 아니면 대기열에만 있다. `refused`의 대화는 시작이 거절된다. */
function setup(withPanes: boolean, refused: Set<string>) {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"],
  });
  const launches: string[] = [];
  const client = {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    agentSessionList: async (params: { workload_id?: string }) => IDS.filter(id => `w-${id}` === params.workload_id).map(record),
    workloadLaunch: async (request: LaunchRequest) => {
      const started = request.argv.find(arg => arg.startsWith("agent-session-")) ?? "?";
      launches.push(started);
      if (refused.has(started)) throw new RpcClientError("SESSION_LIMIT", "live session limit reached");
      return { session_id: `new-s-${launches.length}`, workload_id: `new-w-${launches.length}` };
    },
    sessionAttach: async () => { throw new Error("attach not needed in this test"); },
  } as unknown as DaemonClient;
  const panes = withPanes ? IDS.map(exitedPane) : [];
  const root = panes.reduce<SplitNode | null>((tree, pane) => {
    const leaf = makeLeaf(pane.leafId, pane.viewId, pane.sessionId);
    return tree === null ? leaf : { kind: "split", id: `split-${pane.leafId}`, axis: "row", ratio: 0.5, first: tree, second: leaf };
  }, null);
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "탭 1", root }], activeTabId: "tab-1", focusedLeafId: panes[0]?.leafId ?? null,
    panes: Object.fromEntries(panes.map(pane => [pane.leafId, pane])), workloadMemory: {}, toast: null, workloads: IDS.map(ended),
  });
  const controller = new SessionController({ client, registry: registry(), platform: "windows" });
  /** 이 대화를 쥔 창들의 단계 — 같은 대화의 창이 둘이면 둘 다 나온다. */
  const holding = (id: string) => Object.values(useWorkbenchStore.getState().panes)
    .filter(pane => pane.resume?.agentSessionId === conversation(id)).map(pane => pane.phase);
  const view = () => ({
    panes: Object.keys(useWorkbenchStore.getState().panes).length,
    b: holding("b"),
    startsOfB: launches.filter(started => started === conversation("b")).length,
    revived: useWorkbenchStore.getState().workloadMemory["w-b"]?.recoveredBy ?? null,
  });
  /** 시작 줄이 차례로 띄우는 시간(간격 1.5초, 기동 확인 상한 12초)을 넘긴다. */
  const drain = () => vi.advanceTimersByTimeAsync(40_000);
  return { controller, view, drain, refused, launches };
}

it.each([
  ["끝난 창이 남아 있을 때", true],
  ["대기열에만 있을 때", false],
])("모두 재개에서 시작이 거절된 대화를 다시 모두 재개하면 새 창을 더 열지 않고 실패한 그 창에서 연다 (%s)", async (_name, withPanes) => {
  const stack = setup(withPanes, new Set([conversation("b")]));
  try {
    await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
    await stack.drain();
    // 셋 중 b만 시작이 거절돼 실패한 창으로 남았다 — 그 창은 대화를 쥐고 있다.
    expect(stack.view()).toEqual({ panes: 3, b: ["failed"], startsOfB: 1, revived: null });

    stack.refused.clear();
    await stack.controller.resumeAgentWorkloads(["w-b"]);
    await stack.drain();
    const after = stack.view();
    expect({ ...after, b: after.b.map(phase => phase === "failed" ? "failed" : "started") })
      .toEqual({ panes: 3, b: ["started"], startsOfB: 2, revived: "new-w-4" });
    expect(stack.launches).toHaveLength(4);
  } finally { stack.controller.dispose(); }
});

it("행의 연결로 다시 열어도 실패한 그 창에서 연다", async () => {
  const stack = setup(true, new Set([conversation("b")]));
  try {
    await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
    await stack.drain();
    stack.refused.clear();
    expect(await stack.controller.attachWorkloadTerminal("w-b")).toBe(true);
    await stack.drain();
    expect(stack.view()).toMatchObject({ panes: 3, startsOfB: 2, revived: "new-w-4" });
    expect(useWorkbenchStore.getState().panes["leaf-b"].phase).not.toBe("failed");
  } finally { stack.controller.dispose(); }
});

it("다시 시도도 거절되면 창을 늘리지 않고 그 창이 실패로 남으며, 터미널 이름·사유와 함께 실패로 알린다", async () => {
  const stack = setup(true, new Set([conversation("b")]));
  try {
    await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
    await stack.drain();
    useWorkbenchStore.getState().setToast(null);
    await stack.controller.resumeAgentWorkloads(["w-b"]);
    // 줄이 비어 있어 곧바로 시작했고 거절까지 받았다 — 성공으로 세지 않고 어느 터미널이 왜 열리지 않았는지 알린다.
    const reason = useWorkbenchStore.getState().panes["leaf-b"].error;
    expect(reason).toContain("SESSION_LIMIT");
    expect(useWorkbenchStore.getState().toast)
      .toBe(t("queue.resumeAll.partialWithNames", { n: 0, failed: 1, names: `term b — ${reason}`, extra: "" }));
    await stack.drain();
    expect(stack.view()).toEqual({ panes: 3, b: ["failed"], startsOfB: 2, revived: null });
    // 몇 번을 다시 해도 실패한 창은 하나다.
    await stack.controller.resumeAgentWorkloads(["w-b"]);
    await stack.drain();
    expect(stack.view()).toEqual({ panes: 3, b: ["failed"], startsOfB: 3, revived: null });
  } finally { stack.controller.dispose(); }
});

it("실패한 창을 닫은 뒤에는 새 창에서 연다", async () => {
  const stack = setup(true, new Set([conversation("b")]));
  try {
    await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
    await stack.drain();
    await stack.controller.closePane("leaf-b", false);
    expect(stack.view()).toMatchObject({ panes: 2, b: [] });
    stack.refused.clear();
    await stack.controller.resumeAgentWorkloads(["w-b"]);
    await stack.drain();
    const after = stack.view();
    expect({ panes: after.panes, holders: after.b.length, startsOfB: after.startsOfB }).toEqual({ panes: 3, holders: 1, startsOfB: 2 });
  } finally { stack.controller.dispose(); }
});

it("실패한 창이 다른 대화를 쥐게 됐으면 그 창을 쓰지 않는다", async () => {
  const stack = setup(true, new Set([conversation("b")]));
  try {
    await stack.controller.resumeAgentWorkloads(["w-a", "w-b", "w-c"]);
    await stack.drain();
    // 그 창이 다른 대화의 자리가 됐다(예: 세션 목록에서 다른 대화를 그 창에 열려다 실패).
    const failed = useWorkbenchStore.getState().panes["leaf-b"];
    useWorkbenchStore.getState().paneResume("leaf-b", { ...failed.resume!, agentSessionId: "agent-session-other" });
    stack.refused.clear();
    await stack.controller.resumeAgentWorkloads(["w-b"]);
    await stack.drain();
    expect(useWorkbenchStore.getState().panes["leaf-b"].resume?.agentSessionId).toBe("agent-session-other");
    expect(stack.view()).toMatchObject({ panes: 4, b: [expect.not.stringMatching(/^failed$/)], startsOfB: 2 });
  } finally { stack.controller.dispose(); }
});

/**
 * 창 없이 대기열에만 남은 대화는 새 창에서 연다. 그 창의 호스트를 정하지 않아 초점 터미널의 호스트를 따라갔다 —
 * 다른 호스트의 대화가 이 컴퓨터에서 시작됐고(그 반대도), 그러고도 열린 것으로 셌다.
 */
it.each([
  ["다른 호스트의 대화", "remote", "local"],
  ["이 컴퓨터의 대화", "local", "remote"],
] as const)("%s를 대기열에서 새 창으로 열면 초점이 어느 호스트의 터미널에 있든 그 대화의 호스트에서 시작한다", async (_name, owner, focused) => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"],
  });
  const starts: string[] = [];
  const client = (name: string) => ({
    events: { subscribe: () => ({ dispose: () => undefined }) },
    // 대화 기록은 그 대화가 돌던 호스트에만 있다.
    agentSessionList: async () => name === owner ? [record("a")] : [],
    hostInfo: async () => ({ os: "linux" }),
    workloadLaunch: async (request: LaunchRequest) => {
      starts.push(`${name}:${request.argv.find(arg => arg.startsWith("agent-session-")) ?? "?"}`);
      return { session_id: `${name}-s`, workload_id: `${name}-w` };
    },
    sessionAttach: async () => { throw new Error("attach not needed in this test"); },
  }) as unknown as DaemonClient;
  const [local, remote] = [client("local"), client("remote")];
  const hosts = {
    get: (id: string) => id === "remote" ? remote : undefined, has: (id: string) => id === "remote",
    hostIds: () => ["local", "remote"], hosts: () => [{ host_id: "remote", name: "Server" }],
  } as unknown as HostClientManager;
  const host = (id: string) => id === "remote" ? { hostId: "remote" } : {};
  const focus: PaneMeta = { leafId: "leaf-f", viewId: "view-f", sessionId: "s-f", workloadId: "w-f", title: "zsh", cwd: "/here",
    phase: "live", error: null, usage: null, flowBlocked: false, ...host(focused) };
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "탭 1", root: makeLeaf("leaf-f", "view-f", "s-f", focused === "remote" ? "remote" : undefined) }],
    activeTabId: "tab-1", focusedLeafId: "leaf-f", panes: { "leaf-f": focus }, workloadMemory: {}, toast: null,
    workloads: [{ ...ended("a"), ...host(owner) } as WorkloadSummary],
  });
  const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
  try {
    await controller.resumeAgentWorkloads(["w-a"]);
    await vi.advanceTimersByTimeAsync(40_000);
    const opened = Object.values(useWorkbenchStore.getState().panes).filter(pane => pane.leafId !== "leaf-f");
    expect({ starts, hosts: opened.map(pane => pane.hostId ?? "local") })
      .toEqual({ starts: [`${owner}:${conversation("a")}`], hosts: [owner] });
  } finally { controller.dispose(); }
});
