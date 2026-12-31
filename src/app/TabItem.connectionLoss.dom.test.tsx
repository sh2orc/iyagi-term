/**
 * 보고 있지 않은 탭의 "끝난 터미널이 있습니다" 배지: 세션이 끝났거나 실패한 터미널에만 붙는다. 데몬이나 원격
 * 호스트와의 연결이 끊겨 실패로 보이는 터미널은 끝난 것이 아니다 — 연결이 1분쯤 끊기면 그 터미널의 탭이 끝난
 * 터미널로 보이던 문제.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { makeLeaf } from "../features/terminal/splitTree";
import { t } from "../i18n";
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

function mount(panes: PaneMeta[]) {
  const tabs: TabState[] = panes.map(p => ({ id: p.leafId, title: p.title, kind: "terminal", root: makeLeaf(p.leafId, p.viewId, p.sessionId) }));
  useWorkbenchStore.setState({ tabs, panes: Object.fromEntries(panes.map(p => [p.leafId, p])), activeTabId: tabs[0].id, focusedLeafId: null });
  const host = document.createElement("nav");
  root = createRoot(host);
  function Tabs() {
    const current = useWorkbenchStore(s => s.tabs);
    const activeTabId = useWorkbenchStore(s => s.activeTabId);
    return current.map((tab, i) => (
      <LiveTabItem key={tab.id} tab={tab} index={i} tabCount={current.length} active={tab.id === activeTabId} renaming={false}
        onSelect={noop} onClose={noop} onCloseAll={noop} onRenameStart={noop} onRenameCommit={noop} onRenameCancel={noop} />
    ));
  }
  act(() => root!.render(<Tabs />));
  return () => [...host.querySelectorAll(".tab-badge-finished")].map(badge => badge.textContent);
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  useWorkbenchStore.setState(initial);
});

it("연결이 끊겨 실패로 보이는 터미널의 탭에는 끝난 터미널 배지를 붙이지 않는다", () => {
  const badges = mount([pane("a"), pane("b"), pane("c")]);
  expect(badges()).toEqual([]);
  const lost = "세션에 연결하지 못했습니다: daemon connection closed";
  // 제어기가 재접속 실패를 알리는 그대로: 실패 단계 + 연결 복구 표시.
  act(() => { for (const id of ["a", "b", "c"]) useWorkbenchStore.getState().panePhase(id, "failed", lost, "recoveringTransport"); });
  expect(badges()).toEqual([]);
  // 연결이 돌아와 다시 붙었는데 b의 세션은 정말로 없었다 — 그때는 끝난 터미널이다.
  act(() => {
    useWorkbenchStore.getState().panePhase("a", "live");
    useWorkbenchStore.getState().panePhase("b", "failed", "unknown session");
    useWorkbenchStore.getState().panePhase("c", "live");
  });
  expect(badges()).toEqual([t("app.tabFinished")]);
});

it("원격 호스트에 다시 연결하는 중이라 실패로 보이는 터미널의 탭에도 배지를 붙이지 않는다", () => {
  const badges = mount([pane("a"), { ...pane("b"), hostId: "host-a" }]);
  const reconnecting = (value: boolean) => useWorkbenchStore.setState(s => ({
    panes: { ...s.panes, b: { ...s.panes.b, readOnly: true, reconnecting: value } },
  }));
  // 제어기가 호스트 재접속 실패를 알리는 그대로: 읽기 전용 + 재연결 중, 여섯 번째 실패부터 실패 단계.
  act(() => {
    reconnecting(true);
    useWorkbenchStore.getState().panePhase("b", "replaying");
  });
  expect(badges()).toEqual([]);
  act(() => { useWorkbenchStore.getState().panePhase("b", "failed", "mock host disconnected"); });
  expect(useWorkbenchStore.getState().panes.b).toMatchObject({ phase: "failed", reconnecting: true });
  expect(badges()).toEqual([]);
  // 호스트를 목록에서 지우면 더는 다시 잇지 않는다(재연결 표시 없이 실패) — 그때는 끝난 터미널이다.
  act(() => { reconnecting(false); });
  expect(badges()).toEqual([t("app.tabFinished")]);
});

it("끝났거나 연결과 무관하게 실패한 터미널의 탭에는 예전처럼 배지를 붙인다", () => {
  const badges = mount([pane("a"), pane("b"), pane("c")]);
  act(() => {
    useWorkbenchStore.getState().panePhase("b", "exited");
    useWorkbenchStore.getState().panePhase("c", "failed", "launch failed");
  });
  expect(badges()).toEqual([t("app.tabFinished"), t("app.tabFinished")]);
  // 보고 있는 탭에는 붙이지 않는다.
  act(() => { useWorkbenchStore.getState().panePhase("a", "failed", "launch failed"); });
  expect(badges()).toHaveLength(2);
});
