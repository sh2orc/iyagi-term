import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ACTIVITY_IDLE_MS, activitySessionKey, clearTerminalActivity, markTerminalActivity, recordSessionOutput, setVisibleOutputSessions, useTerminalActivity } from "../features/terminal/activity";
import { makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";
import { LiveTabItem } from "./TabItem";
import * as agentNames from "../features/terminal/agentNames";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import type { AgentStatus } from "../generated/AgentStatus";
import { SessionController } from "../features/terminal/sessionController";
import type { TerminalRegistry } from "../features/terminal/registry";
import type { DaemonClient } from "../features/daemon/client";

const initial = useWorkbenchStore.getState();
const noop = () => {};
let root: Root | undefined;

function pane(id: string): PaneMeta {
  return {
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `workload-${id}`,
    title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  };
}

function tab(pane: PaneMeta): Extract<TabState, { kind: "terminal" }> {
  return { id: pane.leafId, title: pane.title, kind: "terminal", root: makeLeaf(pane.leafId, pane.viewId, pane.sessionId) };
}

function mount(tabs: TabState[], panes: PaneMeta[]) {
  const updates: string[] = [];
  useWorkbenchStore.setState({ tabs, panes: Object.fromEntries(panes.map(p => [p.leafId, p])), activeTabId: tabs[0]?.id ?? null });
  const host = document.createElement("nav");
  root = createRoot(host);
  function Tabs() {
    const current = useWorkbenchStore(s => s.tabs);
    const activeTabId = useWorkbenchStore(s => s.activeTabId);
    return current.map((t, i) => (
      <Profiler key={t.id} id={t.id} onRender={(id, phase) => { if (phase !== "mount") updates.push(id); }}>
        <LiveTabItem tab={t} index={i} tabCount={current.length} active={t.id === activeTabId} renaming={false}
          onSelect={noop} onClose={noop} onCloseAll={noop} onRenameStart={noop} onRenameCommit={noop} onRenameCancel={noop} />
      </Profiler>
    ));
  }
  act(() => root!.render(<Tabs />));
  return { host, updates };
}

afterEach(() => {
  act(() => root?.unmount());
  const activity = useTerminalActivity.getState();
  for (const id of new Set([...activity.sessions, ...activity.unread])) clearTerminalActivity(id);
  useWorkbenchStore.setState(initial);
  setVisibleOutputSessions([]);
  vi.useRealTimers();
});

it("24개 탭에서 출력 시작과 유휴 전환은 각각 해당 탭 하나만 다시 그린다", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const panes = Array.from({ length: 24 }, (_, i) => pane(`tab-${i}`));
  const { host, updates } = mount(panes.map(tab), panes);
  const expected: string[] = [];
  for (const { leafId, sessionId } of panes.slice(0, 6)) {
    act(() => markTerminalActivity(sessionId!));
    expect(host.querySelector(".tab-running-dot")?.closest("[data-tab-id]")?.getAttribute("data-tab-id")).toBe(leafId);
    act(() => vi.advanceTimersByTime(ACTIVITY_IDLE_MS));
    expect(host.querySelector(".tab-running-dot")).toBeNull();
    expected.push(leafId, leafId);
  }
  expect(updates).toHaveLength(12);
  expect(updates).toEqual(expected);
});

it("only marks the event host's tab active when workload IDs collide", () => {
  const local = { ...pane("local"), workloadId: "same", hostId: "local" };
  const remote = { ...pane("remote"), workloadId: "same", hostId: "remote" };
  const registry = { setVisibilityListener: vi.fn(), themeBackground: () => "#000", setBackgroundOverride: vi.fn(), get: () => undefined, disposeAll: vi.fn() } as unknown as TerminalRegistry;
  const controller = new SessionController({ client: {} as DaemonClient, registry, platform: "darwin" });
  const internal = controller as unknown as { pipelines: Map<string, unknown>; handleEventForHost(event: unknown, hostId: string): void };
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const workload = (hostId: string) => ({ workload_id: "same", session_id: `session-${hostId}`, hostId, mode: "shell", state: "RUNNING", title: hostId, usage: { cpu_cores: metric(0.5), resident_bytes: metric("1024") } }) as unknown as WorkloadSummary;
  useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map() });
  useWorkbenchStore.getState().upsertWorkload(workload("local"));
  useWorkbenchStore.getState().upsertWorkload(workload("remote"));
  const { host } = mount([tab(local), tab(remote)], [local, remote]);
  internal.pipelines.set(local.viewId, {});
  internal.pipelines.set(remote.viewId, {});
  try {
    act(() => internal.handleEventForHost({ kind: "workload.changed", payload: workload("remote") }, "remote"));
    expect(host.querySelector('[data-tab-id="remote"] .tab-running-dot')).not.toBeNull();
    expect(host.querySelector('[data-tab-id="local"] .tab-running-dot')).toBeNull();
    act(() => clearTerminalActivity(activitySessionKey(remote.hostId, remote.sessionId!)));
    act(() => internal.handleEventForHost({ kind: "workload.changed", payload: workload("local") }, "local"));
    expect(host.querySelector('[data-tab-id="local"] .tab-running-dot')).not.toBeNull();
    expect(host.querySelector('[data-tab-id="remote"] .tab-running-dot')).toBeNull();
  } finally {
    internal.pipelines.clear();
    controller.dispose();
  }
});

it("keeps CPU activity separate when hosts share a session ID", () => {
  const local = { ...pane("local"), sessionId: "shared", workloadId: "local-job", hostId: "local" };
  const remote = { ...pane("remote"), sessionId: "shared", workloadId: "remote-job", hostId: "remote" };
  const registry = { setVisibilityListener: vi.fn(), themeBackground: () => "#000", setBackgroundOverride: vi.fn(), get: () => undefined, disposeAll: vi.fn() } as unknown as TerminalRegistry;
  const controller = new SessionController({ client: {} as DaemonClient, registry, platform: "darwin" });
  const internal = controller as unknown as { pipelines: Map<string, unknown>; handleEventForHost(event: unknown, hostId: string): void };
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const workload = { workload_id: "remote-job", session_id: "shared", mode: "shell", state: "RUNNING", usage: { cpu_cores: metric(0.5), resident_bytes: metric("1024") } };
  const { host } = mount([tab(local), tab(remote)], [local, remote]);
  internal.pipelines.set(local.viewId, {});
  internal.pipelines.set(remote.viewId, {});
  try {
    act(() => internal.handleEventForHost({ kind: "workload.changed", payload: workload }, "remote"));
    expect(host.querySelector('[data-tab-id="remote"] .tab-running-dot')).not.toBeNull();
    expect(host.querySelector('[data-tab-id="local"] .tab-running-dot')).toBeNull();
    act(() => internal.handleEventForHost({ kind: "workload.changed", payload: { ...workload, workload_id: "local-job" } }, "local"));
    expect(host.querySelector('[data-tab-id="local"] .tab-running-dot')).not.toBeNull();
    act(() => clearTerminalActivity(activitySessionKey("remote", "shared")));
    expect(host.querySelector('[data-tab-id="remote"] .tab-running-dot')).toBeNull();
    expect(host.querySelector('[data-tab-id="local"] .tab-running-dot')).not.toBeNull();
  } finally {
    internal.pipelines.clear();
    controller.dispose();
    act(() => clearTerminalActivity(activitySessionKey("remote", "shared")));
  }
});

it("shows unread output only on the host that produced it", () => {
  const local = { ...pane("local"), sessionId: "shared", hostId: "local" };
  const remote = { ...pane("remote"), sessionId: "shared", hostId: "remote" };
  const { host } = mount([tab(local), tab(remote)], [local, remote]);
  act(() => recordSessionOutput("shared", "remote"));
  expect(host.querySelector('[data-tab-id="remote"] .tab-unread-output')).not.toBeNull();
  expect(host.querySelector('[data-tab-id="local"] .tab-unread-output')).toBeNull();
});

it("does not confuse a local session containing a colon with remote output", () => {
  const local = { ...pane("local"), sessionId: "remote:shared", hostId: "local" };
  const remote = { ...pane("remote"), sessionId: "shared", hostId: "remote" };
  const { host } = mount([tab(local), tab(remote)], [local, remote]);
  act(() => recordSessionOutput("shared", "remote"));
  expect(host.querySelector('[data-tab-id="remote"] .tab-unread-output')).not.toBeNull();
  expect(host.querySelector('[data-tab-id="local"] .tab-unread-output')).toBeNull();
});

it("24개 탭이 작업 목록을 한 번만 읽고 터미널 제목 변경에는 다시 읽지 않는다", () => {
  const panes = Array.from({ length: 24 }, (_, i) => pane(`tab-${i}`));
  let reads = 0;
  const workloads = Array.from({ length: 48 }, (_, i) => {
    const id = `workload-tab-${i}`;
    return {
      get workload_id() { reads++; return id; },
      state: i < panes.length ? "RUNNING" : "SUCCEEDED",
    } as WorkloadSummary;
  });
  useWorkbenchStore.setState({ workloads });
  reads = 0;
  const { host } = mount(panes.map(tab), panes);
  const initialReads = reads;
  reads = 0;
  for (let i = 0; i < 10; i++) {
    act(() => useWorkbenchStore.getState().paneTerminalTitle("tab-0", `build ${i}`));
  }
  expect(initialReads).toBe(workloads.length);
  expect(reads).toBe(0);

  const next = workloads.slice();
  next[1] = { ...next[1], state: "QUEUED" };
  act(() => useWorkbenchStore.setState({ workloads: next }));
  expect(host.querySelector('[data-tab-id="tab-1"] .tab-badge-queued')).not.toBeNull();
});

it("keeps queued, running and guard indicators scoped to the pane's host", () => {
  const local = { ...pane("local"), workloadId: "same", hostId: "local" };
  const remote = { ...pane("remote"), workloadId: "same", hostId: "remote" };
  const suspended = { kind: "SUSPENDED", since_ms: "1", reason: "memory_limit", manual: false, partial: false };
  const workload = (hostId: string, state: string, guard: object) => ({ workload_id: "same", hostId, mode: "shell", state, guard }) as unknown as WorkloadSummary;
  useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map() });
  useWorkbenchStore.getState().upsertWorkload(workload("local", "QUEUED", suspended));
  useWorkbenchStore.getState().upsertWorkload(workload("remote", "RUNNING", { kind: "NONE" }));
  const { host } = mount([tab(local), tab(remote)], [local, remote]);
  act(() => markTerminalActivity(activitySessionKey(remote.hostId, remote.sessionId!)));
  const remoteTab = host.querySelector('[data-tab-id="remote"]')!;
  expect(remoteTab.querySelector(".tab-running-dot")).not.toBeNull();
  expect(remoteTab.querySelector(".tab-badge-queued")).toBeNull();
  expect(remoteTab.querySelector(".tab-badge-relief")).toBeNull();
  act(() => useWorkbenchStore.getState().upsertWorkload(workload("remote", "QUEUED", suspended)));
  expect(remoteTab.querySelector(".tab-running-dot")).toBeNull();
  expect(remoteTab.querySelector(".tab-badge-queued")).not.toBeNull();
  expect(remoteTab.querySelector(".tab-badge-relief-suspended")).not.toBeNull();

  // 같은 호스트에 같은 ID가 두 번 오면 어느 작업의 상태도 탭에 표시하지 않는다.
  act(() => useWorkbenchStore.setState(s => ({
    workloads: [...s.workloads, workload("remote", "QUEUED", suspended)],
  })));
  expect(remoteTab.querySelector(".tab-badge-queued")).toBeNull();
  expect(remoteTab.querySelector(".tab-badge-relief")).toBeNull();
  act(() => useWorkbenchStore.getState().setActiveTab("remote"));
  expect(host.querySelector('[data-tab-id="local"] .tab-badge-queued')).not.toBeNull();
});

it("분할 탭은 세션 교체 직후에도 각 에이전트의 출력 활동을 따라간다", () => {
  const a = pane("a"), b = pane("b");
  a.agent = { agent: "codex", pid: 1, detected_at_ms: 1 };
  b.agent = { agent: "opencode", pid: 2, detected_at_ms: 1 };
  const split = { ...tab(a), root: {
    kind: "split" as const, axis: "row" as const, ratio: 0.5, id: "split",
    first: makeLeaf(a.leafId, a.viewId, a.sessionId), second: makeLeaf(b.leafId, b.viewId, b.sessionId),
  } };
  const { host } = mount([split], [a, b]);
  act(() => markTerminalActivity(b.sessionId!));
  expect(host.querySelector(".tab-agent-marker.working")).not.toBeNull();
  expect(host.querySelector(".tab-title.agent-opencode")).not.toBeNull();
  act(() => markTerminalActivity("replacement"));
  expect(host.querySelector(".tab-title.agent-opencode")).not.toBeNull();
  act(() => {
    useWorkbenchStore.getState().paneSessionAssigned("a", "replacement", "new-workload");
    useWorkbenchStore.getState().panePhase("a", "live");
  });
  expect(host.querySelector(".tab-title.agent-codex")).not.toBeNull();
  act(() => clearTerminalActivity("replacement"));
  expect(host.querySelector(".tab-title.agent-opencode")).not.toBeNull();
  act(() => clearTerminalActivity(b.sessionId!));
  expect(host.querySelector(".tab-agent-marker.working")).toBeNull();
});

// 탭의 mcode 표시 선택자가 pane.agent를 한 번 더 읽는다 — 상태줄에 값이 없는 좁은
// pane에서 데몬이 mcode 기록에서 읽은 값으로 대신하기 때문이다. 늘어난 것은 그 한 번뿐이다.
it("자원·활동 요약의 중복 읽기를 기존 17회에서 8회 이하로 줄인다", () => {
  let reads = 0;
  const tracked = new Proxy(pane("a"), {
    get(target, key, receiver) {
      if (key === "usage" || key === "agent") reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  tracked.usage = { cpuCores: 1, residentBytes: 2 };
  tracked.agent = { agent: "codex", pid: 1, detected_at_ms: 1 };

  mount([tab(tracked)], [tracked]);
  expect(reads).toBeLessThanOrEqual(8);
});

it("여러 에이전트 탭에서 다른 창의 자원 갱신은 관련 탭만 다시 그린다", () => {
  const panes = Array.from({ length: 24 }, (_, i) => ({
    ...pane(`agent-${i}`), agent: { agent: "codex", pid: i + 1, detected_at_ms: 1 },
  }));
  const { host, updates } = mount(panes.map(tab), panes);

  act(() => useWorkbenchStore.getState().paneUsage("agent-0", { cpuCores: 1, residentBytes: 2 }));
  expect(updates).toEqual(["agent-0"]);
  updates.length = 0;
  act(() => useWorkbenchStore.getState().paneUsage("agent-0", { cpuCores: 1, residentBytes: 2 }));
  expect(updates).toEqual([]);

  act(() => useWorkbenchStore.getState().paneAgent("agent-1", {
    ...panes[1].agent, session_status: "waiting",
  }));
  expect(updates).toEqual(["agent-1"]);
  expect(host.querySelector('[data-tab-id="agent-1"] .tab-agent-marker.waiting')).not.toBeNull();
});


it("24개 탭에서 한 터미널의 제목이 바뀌어도 다른 탭의 모델 표시는 다시 계산하지 않는다", () => {
  const panes = Array.from({ length: 24 }, (_, i) => ({
    ...pane(`agent-${i}`), mcodeStatus: { model: "M4", effort: "max" },
  }));
  const label = vi.spyOn(agentNames, "paneStatusLabel");
  try {
    const { host } = mount(panes.map(tab), panes);
    expect(host.querySelectorAll(".tab-status-label")).toHaveLength(24);
    label.mockClear();
    for (let i = 0; i < 10; i++) {
      act(() => useWorkbenchStore.getState().paneTerminalTitle("agent-0", `build ${i}`));
    }
    const unchanged = new Set<object>(panes.slice(1));
    expect(label.mock.calls.filter(([p]) => unchanged.has(p))).toHaveLength(0);
    act(() => useWorkbenchStore.getState().paneMcodeStatus("agent-1", { model: "M5", effort: "max" }));
    expect(host.querySelector('[data-tab-id="agent-1"] .tab-status-label')?.textContent).toContain("M5");
  } finally {
    label.mockRestore();
  }
});

it("탭 제목 뒤에 mcode의 프로그램·모델·effort를 붙인다", () => {
  const a = { ...pane("a"), mcodeStatus: { model: "M4", effort: "max" } };
  const { host } = mount([tab(a)], [a]);
  expect(host.querySelector('[data-tab-id="a"] .tab-status-label')?.textContent).toBe("MiniMax Code · M4 · max");
});

it("상태줄에 값이 없는 좁은 pane은 데몬이 mcode 기록에서 읽은 값으로 대신한다", () => {
  const agent = {
    agent: "mcode", pid: 1, detected_at_ms: 1, model: "M4", effort: "max", model_source: "transcript",
  } as AgentStatus;
  const a = { ...pane("a"), agent };
  const { host } = mount([tab(a)], [a]);
  expect(host.querySelector('[data-tab-id="a"] .tab-status-label')?.textContent).toBe("MiniMax Code · M4 · max");
});

it("다른 에이전트 탭에는 mcode 표시를 붙이지 않는다", () => {
  const agent = { agent: "codex", pid: 1, detected_at_ms: 1, model: "gpt-5.6-sol", effort: "high" } as AgentStatus;
  const a = { ...pane("a"), agent };
  const { host } = mount([tab(a)], [a]);
  expect(host.querySelector('[data-tab-id="a"] .tab-status-label')).toBeNull();
});

it("다른 탭의 새 출력은 활동 점이 꺼져도 남고, 그 탭을 열면 확인한 것으로 지운다", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const a = pane("a"), b = pane("b");
  const { host } = mount([tab(a), tab(b)], [a, b]);
  const unread = (id: string) => host.querySelector(`[data-tab-id="${id}"] .tab-unread-output`);

  act(() => recordSessionOutput(b.sessionId!));
  expect(unread("b")).not.toBeNull();
  act(() => { vi.advanceTimersByTime(ACTIVITY_IDLE_MS * 3); });
  expect(unread("b")).not.toBeNull();

  act(() => {
    useWorkbenchStore.getState().setActiveTab("b");
    setVisibleOutputSessions([b.sessionId!]);
  });
  expect(unread("b")).toBeNull();
  act(() => recordSessionOutput(b.sessionId!));
  expect(unread("b")).toBeNull();
  act(() => recordSessionOutput(a.sessionId!));
  expect(unread("a")).not.toBeNull();
  act(() => {
    clearTerminalActivity(a.sessionId!);
    clearTerminalActivity(b.sessionId!);
  });
});
