import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ACTIVITY_IDLE_MS, clearTerminalActivity, markTerminalActivity, recordSessionOutput, setVisibleOutputSessions, useTerminalActivity } from "../features/terminal/activity";
import { makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";
import { LiveTabItem } from "./TabItem";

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
  vi.useFakeTimers();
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

it("자원·활동 요약의 중복 읽기를 기존 17회에서 7회 이하로 줄인다", () => {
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
  expect(reads).toBeLessThanOrEqual(7);
});


it("다른 탭의 새 출력은 활동 점이 꺼져도 남고, 그 탭을 열면 확인한 것으로 지운다", () => {
  vi.useFakeTimers();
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
