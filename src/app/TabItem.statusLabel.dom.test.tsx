/**
 * 탭 이름 뒤에 붙는 상태줄 기반 표시(mcode의 프로그램·모델·effort): 상태줄에서
 * 읽은 값이 있을 때만 보이고, 탭 이름(편집 값)은 그대로여야 한다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import * as splitTree from "../features/terminal/splitTree";
import { makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";
import { LiveTabItem } from "./TabItem";

const initial = useWorkbenchStore.getState();
const noop = () => {};
let root: Root | undefined;

function pane(id: string): PaneMeta {
  return {
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: null,
    title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false,
  };
}

function tab(pane: PaneMeta): Extract<TabState, { kind: "terminal" }> {
  return { id: pane.leafId, title: pane.title, kind: "terminal", root: makeLeaf(pane.leafId, pane.viewId, pane.sessionId) };
}

function mount(tabs: TabState[], panes: PaneMeta[]) {
  useWorkbenchStore.setState({
    tabs,
    panes: Object.fromEntries(panes.map((p) => [p.leafId, p])),
    activeTabId: tabs[0]?.id ?? null,
    focusedLeafId: null,
  });
  const host = document.createElement("nav");
  root = createRoot(host);
  function Tabs() {
    const current = useWorkbenchStore((s) => s.tabs);
    const activeTabId = useWorkbenchStore((s) => s.activeTabId);
    return current.map((t, i) => (
      <LiveTabItem key={t.id} tab={t} index={i} tabCount={current.length} active={t.id === activeTabId} renaming={false}
        onSelect={noop} onClose={noop} onCloseAll={noop} onRenameStart={noop} onRenameCommit={noop} onRenameCancel={noop} />
    ));
  }
  act(() => root!.render(<Tabs />));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  useWorkbenchStore.setState(initial);
});

it("상태줄에서 읽은 값이 있을 때만 탭 이름 뒤에 붙인다", () => {
  const a = pane("a");
  const host = mount([tab(a)], [a]);
  expect(host.querySelector(".tab-status-label")).toBeNull();
  act(() => { useWorkbenchStore.getState().paneMcodeStatus("a", { model: "M4", effort: "max" }); });
  expect(host.querySelector(".tab-status-label")?.textContent).toBe("MiniMax Code · M4 · max");
  // 탭 이름(편집 값)은 사용자가 지은 그대로다.
  expect(host.querySelector(".tab-title")?.textContent).toBe("a");
  act(() => { useWorkbenchStore.getState().paneMcodeStatus("a", null); });
  expect(host.querySelector(".tab-status-label")).toBeNull();
});

it("분할 탭에서 초점만 바꾸면 창 목록을 다시 만들지 않고 상태 표시를 갱신한다", () => {
  const a = pane("a");
  const c = pane("c");
  const multi: Extract<TabState, { kind: "terminal" }> = {
    id: "tab-1",
    title: "work",
    kind: "terminal",
    root: {
      kind: "split", id: "split-1", axis: "row", ratio: 0.5,
      first: makeLeaf(a.leafId, a.viewId, a.sessionId),
      second: makeLeaf(c.leafId, c.viewId, c.sessionId),
    },
  };
  const host = mount([multi], [a, c]);
  act(() => {
    useWorkbenchStore.getState().paneMcodeStatus("a", { model: "M4", effort: "max" });
    useWorkbenchStore.getState().paneMcodeStatus("c", { model: "M5", effort: "low" });
  });
  const label = (): string | null | undefined => host.querySelector(".tab-status-label")?.textContent;
  // 초점 pane이 없으면 트리 순서상 첫 pane.
  expect(label()).toBe("MiniMax Code · M4 · max");
  const list = vi.spyOn(splitTree, "listLeaves");
  try {
    act(() => { useWorkbenchStore.setState({ focusedLeafId: "c" }); });
    expect(label()).toBe("MiniMax Code · M5 · low");
    expect(list).not.toHaveBeenCalled();
    act(() => { useWorkbenchStore.setState({ tabs: [{ ...multi, root: makeLeaf(a.leafId, a.viewId, a.sessionId) }] }); });
    expect(label()).toBe("MiniMax Code · M4 · max");
  } finally {
    list.mockRestore();
  }
});

it("탭마다 자기 pane의 값만 보여 준다", () => {
  const a = pane("a");
  const b = pane("b");
  const host = mount([tab(a), tab(b)], [a, b]);
  act(() => {
    useWorkbenchStore.getState().paneMcodeStatus("a", { model: "M4", effort: "max" });
    useWorkbenchStore.getState().paneMcodeStatus("b", { model: "M5", effort: "low" });
  });
  const label = (id: string): string | null | undefined =>
    host.querySelector(`[data-tab-id="${id}"] .tab-status-label`)?.textContent;
  expect(label("a")).toBe("MiniMax Code · M4 · max");
  expect(label("b")).toBe("MiniMax Code · M5 · low");
  // 다른 탭의 pane에 초점이 가도 이 탭의 값은 바뀌지 않는다.
  act(() => { useWorkbenchStore.setState({ focusedLeafId: "b" }); });
  expect(label("a")).toBe("MiniMax Code · M4 · max");
  expect(label("b")).toBe("MiniMax Code · M5 · low");
});
