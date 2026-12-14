/**
 * 스크롤 위치는 저장·복원 전용이라 머리글과 무관하다. store의 pane에서 scrollOffset만
 * 바뀌는데 창 전체를 다시 그리면 휠·드래그가 그만큼 프레임을 잡아먹는다 — 다른 값이
 * 바뀔 때는 여전히 다시 그려야 한다.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "./sessionController";
import { makeLeaf } from "./splitTree";
import { TerminalPane } from "./TerminalPane";

const probe = vi.hoisted(() => ({ renders: 0 }));
// TerminalView는 TerminalPane의 자식이라 머리글이 그려질 때마다 함께 그려진다 — 머리글 렌더 수.
vi.mock("./TerminalView", () => ({
  TerminalView: () => { probe.renders += 1; return null; },
}));
// 브랜치 표시는 저장소를 폴링한다 — 이 시험의 대상이 아니다.
vi.mock("./GitBranchBadge", () => ({ GitBranchBadge: () => null }));

let root: Root | null = null;
let host: HTMLElement | null = null;

function pane(scrollOffset: number): PaneMeta {
  return {
    leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "build", terminalTitle: "build",
    cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false, agent: null, scrollOffset,
  } as PaneMeta;
}

const setScrollOffset = (scrollOffset: number): void => {
  act(() => {
    useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, a: { ...s.panes.a, scrollOffset } } }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  probe.renders = 0;
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a", "sess-a") }],
    panes: { a: pane(0) },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
    broadcastInput: false,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <ControllerContext.Provider value={{} as SessionController}>
      <TerminalPane leafId="a" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useWorkbenchStore.setState({ panes: {}, tabs: [], focusedLeafId: null, workloadMemory: {} });
  vi.unstubAllGlobals();
});

it("scrollOffset만 바뀌면 창을 다시 그리지 않는다", () => {
  const renders = probe.renders;
  setScrollOffset(12);
  expect(probe.renders).toBe(renders);
  setScrollOffset(0);
  expect(probe.renders).toBe(renders);
  setScrollOffset(480);
  expect(probe.renders).toBe(renders);
});

it("다른 pane 값은 여전히 다시 그린다 — 스크롤 위치만 구독에서 빠진다", () => {
  const renders = probe.renders;
  act(() => { useWorkbenchStore.getState().paneCwd("a", "/other"); });
  expect(probe.renders).toBe(renders + 1);
  expect(host!.querySelector(".pane-cwd")?.textContent).toBe("/other");
});
