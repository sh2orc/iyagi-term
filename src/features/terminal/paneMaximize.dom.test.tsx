import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { SplitContainer } from "./SplitContainer";
import { toggleMaximizedPane, useMaximizedPane } from "./paneMaximize";
import { makeLeaf, type SplitNode } from "./splitTree";

vi.mock("./TerminalPane", () => ({
  TerminalPane: (props: { leafId: string; maximizedOf?: number }) => (
    <div data-pane={props.leafId} data-of={props.maximizedOf ?? ""} />
  ),
}));

describe("창 최대화", () => {
  const tree: SplitNode = {
    kind: "split", id: "outer", axis: "row", ratio: 0.5, first: makeLeaf("a", "va"),
    second: { kind: "split", id: "inner", axis: "column", ratio: 0.5, first: makeLeaf("b", "vb"), second: makeLeaf("c", "vc") },
  };
  let saved: ReturnType<typeof useWorkbenchStore.getState>;
  let host: HTMLDivElement;
  let root: Root;
  const shown = () => [...host.querySelectorAll<HTMLElement>("[data-pane]")].map((pane) => `${pane.dataset.pane}${pane.dataset.of}`);
  const run = (fn: () => void) => act(fn);

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    saved = useWorkbenchStore.getState();
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab", title: "work", root: tree },
        { kind: "terminal", id: "solo", title: "one", root: makeLeaf("z", "vz") },
      ],
      activeTabId: "tab",
      focusedLeafId: "b",
    });
    useMaximizedPane.setState({ leafId: null });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    run(() => root.render(<SplitContainer tabId="tab" />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ tabs: saved.tabs, activeTabId: saved.activeTabId, focusedLeafId: saved.focusedLeafId });
    useMaximizedPane.setState({ leafId: null });
    vi.unstubAllGlobals();
  });

  it("초점 창 하나로 탭을 채우고 창 수를 알려 주며, 다시 누르면 모든 창으로 돌아온다", () => {
    expect(shown()).toEqual(["a", "b", "c"]);
    run(() => toggleMaximizedPane("b"));
    expect(shown()).toEqual(["b3"]);
    run(() => toggleMaximizedPane("b"));
    expect(shown()).toEqual(["a", "b", "c"]);
    // 메뉴로 다른 창을 최대화하면 그 창이 초점이 된다.
    run(() => toggleMaximizedPane("c"));
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("c");
    expect(shown()).toEqual(["c3"]);
  });

  it("초점이 다른 창으로 가면 풀리고, 다시 돌아와도 저절로 커지지 않는다", () => {
    run(() => toggleMaximizedPane("b"));
    run(() => useWorkbenchStore.getState().focusPane("a"));
    expect(shown()).toEqual(["a", "b", "c"]);
    expect(useMaximizedPane.getState().leafId).toBeNull();
    run(() => useWorkbenchStore.getState().focusPane("b"));
    expect(shown()).toEqual(["a", "b", "c"]);
  });

  it("최대화한 창을 다른 탭으로 옮기면 풀린다 — 옮겨 간 탭의 원래 창이 가려지지 않는다", () => {
    run(() => toggleMaximizedPane("b"));
    // 창 이동은 초점을 옮긴 창에 둔 채 그 탭을 보여 준다.
    run(() => {
      useWorkbenchStore.getState().movePaneToTab("b", "solo", "moved");
      useWorkbenchStore.setState({ activeTabId: "solo", focusedLeafId: "b" });
    });
    run(() => root.render(<SplitContainer tabId="solo" />));
    expect(useMaximizedPane.getState().leafId).toBeNull();
    expect(shown()).toEqual(["z", "b"]);
  });

  it("탭 이름을 바꾸는 등 창이 같은 탭에 머무는 변경에는 최대화가 유지된다", () => {
    run(() => toggleMaximizedPane("b"));
    run(() => useWorkbenchStore.getState().renameTab("tab", "renamed"));
    expect(useMaximizedPane.getState().leafId).toBe("b");
    expect(shown()).toEqual(["b3"]);
  });

  it("창이 하나뿐인 탭, 보고 있지 않은 탭의 창, 빈 초점에는 아무 일도 없다", () => {
    run(() => toggleMaximizedPane("z"));
    run(() => toggleMaximizedPane(null));
    expect(useMaximizedPane.getState().leafId).toBeNull();
    run(() => useWorkbenchStore.setState({ activeTabId: "solo", focusedLeafId: "z" }));
    run(() => toggleMaximizedPane("z"));
    expect(useMaximizedPane.getState().leafId).toBeNull();
  });
});
