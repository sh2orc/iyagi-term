/**
 * 분할 창 사이 이동(단축키·메뉴 `focus-pane-*`): 초점 pane이 그 방향의 이웃 창으로 옮겨 가고,
 * 그 창의 터미널이 키보드 초점을 받는다. 이웃은 화면에 그려진 사각형으로 고른다.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { makeLeaf, type SplitNode } from "./splitTree";

function pendingClient(): DaemonClient {
  return {
    events: { subscribe: () => ({ dispose: () => undefined }) },
    systemSnapshot: () => new Promise(() => undefined),
  } as unknown as DaemonClient;
}

/** 2×2 — A B / C D — 왼쪽 위가 (0,0)인 화면 사각형. */
const RECTS: Record<string, [left: number, top: number, width: number, height: number]> = {
  a: [0, 0, 500, 400],
  b: [500, 0, 500, 400],
  c: [0, 400, 500, 400],
  d: [500, 400, 500, 400],
};

const tree: SplitNode = {
  kind: "split", id: "split-row", axis: "row", ratio: 0.5,
  first: { kind: "split", id: "split-col-1", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("c", "view-c") },
  second: { kind: "split", id: "split-col-2", axis: "column", ratio: 0.5, first: makeLeaf("b", "view-b"), second: makeLeaf("d", "view-d") },
};

function pane(leafId: string): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `s-${leafId}`, workloadId: `w-${leafId}`,
    title: leafId, cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
  } as PaneMeta;
}

let host: HTMLElement;
const focused: string[] = [];

function setup() {
  focused.length = 0;
  // 화면에 그려진 창들 — 사각형은 브라우저처럼 요소에서 읽는다.
  host = document.body.appendChild(document.createElement("div"));
  for (const [leafId, [left, top, width, height]] of Object.entries(RECTS)) {
    const element = host.appendChild(document.createElement("section"));
    element.className = "terminal-pane";
    element.dataset.leafId = leafId;
    element.getBoundingClientRect = () =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
  }
  const registry = new TerminalRegistry({
    createTerminal: () =>
      ({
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
      }) satisfies TerminalLike,
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  for (const leafId of Object.keys(RECTS)) {
    registry.acquire(`view-${leafId}`).terminal.focus = () => { focused.push(leafId); };
  }
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "탭 1", root: tree }],
    panes: Object.fromEntries(Object.keys(RECTS).map((leafId) => [leafId, pane(leafId)])),
    activeTabId: "tab-1",
    focusedLeafId: "a",
  });
  const controller = new SessionController({ client: pendingClient(), registry, platform: "darwin" });
  return { controller, registry };
}

afterEach(() => {
  host?.remove();
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null });
});

describe("focusPaneInDirection", () => {
  it("초점 pane이 그 방향의 이웃 창으로 가고, 그 창의 터미널이 키보드 초점을 받는다", () => {
    const { controller } = setup();
    controller.dispatchShortcut("focus-pane-right");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("b");
    expect(focused).toEqual(["b"]);
    controller.dispatchShortcut("focus-pane-down");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("d");
    expect(focused).toEqual(["b", "d"]);
    controller.dispatchShortcut("focus-pane-left");
    controller.dispatchShortcut("focus-pane-up");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("a");
    expect(focused).toEqual(["b", "d", "c", "a"]);
    controller.dispose();
  });

  it("그 방향에 창이 없으면(가장자리) 초점도 입력 초점도 그대로다", () => {
    const { controller } = setup();
    controller.dispatchShortcut("focus-pane-left");
    controller.dispatchShortcut("focus-pane-up");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("a");
    expect(focused).toEqual([]);
    controller.dispose();
  });

  it("크기가 0인 창(화면이 가려진 상태)은 이웃이 아니고, 보고 있는 탭 밖의 오래된 초점으로는 움직이지 않는다", () => {
    const { controller } = setup();
    // 숨겨진 b를 건너뛰고 오른쪽의 다른 창으로 간다.
    host.querySelector('[data-leaf-id="b"]')!.getBoundingClientRect = () =>
      ({ left: 500, top: 0, width: 0, height: 0, right: 500, bottom: 0, x: 500, y: 0 }) as DOMRect;
    controller.dispatchShortcut("focus-pane-right");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("d");
    // 다른 탭에 남은 초점(그 탭의 창은 화면에 없다)에서는 아무 일도 일어나지 않는다.
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "tab-0", title: "탭 0", root: makeLeaf("z", "view-z") },
        ...useWorkbenchStore.getState().tabs,
      ],
      activeTabId: "tab-0",
      focusedLeafId: "a",
    });
    focused.length = 0;
    controller.dispatchShortcut("focus-pane-left");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("a");
    expect(focused).toEqual([]);
    controller.dispose();
  });
});
