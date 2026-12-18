/**
 * 분할 창 사이 이동(단축키·메뉴 `focus-pane-*`): 초점 pane이 그 방향의 이웃 창으로 옮겨 가고,
 * 그 창의 터미널이 키보드 초점을 받는다. 이웃은 화면에 그려진 사각형으로 고른다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { HostClientManager } from "../bridge/hostClients";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { makeLeaf, type SplitNode } from "./splitTree";
import { useMaximizedPane } from "./paneMaximize";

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

function setup(client = pendingClient(), hosts?: HostClientManager) {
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
  const controller = new SessionController({ client, hosts, registry, platform: "darwin" });
  return { controller, registry };
}

afterEach(() => {
  host?.remove();
  useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null });
  useMaximizedPane.setState({ leafId: null });
  vi.unstubAllGlobals();
});

describe("takePaneControl", () => {
  it.each([
    {}, { owner_view_id: null },
    { owner_view_id: "phone", owner_label: "Phone" },
    { owner_view_id: "tablet" },
  ])("쓰기 연결에서 소유자가 바뀌면 읽기 전용을 유지하고 현재 소유자를 기준으로 다시 요청한다 (%j)", async reply => {
    const remote = pendingClient();
    remote.sessionTakeControl = vi.fn(async () => ({ owner_view_id: "view-a", epoch: "epoch-2" }));
    const hosts = { get: () => remote } as unknown as HostClientManager;
    const { controller } = setup(pendingClient(), hosts);
    vi.spyOn(controller, "toast").mockImplementation(() => {});
    const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
    const attach = vi.fn().mockResolvedValueOnce(reply).mockResolvedValue({ owner_view_id: "view-a" });
    const setReadOnly = vi.fn();
    pipelines.set("view-a", { attach, setReadOnly });
    useWorkbenchStore.setState(s => ({
      panes: { ...s.panes, a: { ...s.panes.a, hostId: "remote", readOnly: true, ownerViewId: "other", ownerLabel: "Other" } },
    }));
    try {
      await controller.takePaneControl("a");
      expect(setReadOnly).not.toHaveBeenCalledWith(false);
      expect.soft(useWorkbenchStore.getState().panes.a).toMatchObject({
        readOnly: true, ownerViewId: reply.owner_view_id ?? null, ownerLabel: reply.owner_label ?? null,
      });
      await controller.takePaneControl("a");
      expect(remote.sessionTakeControl).toHaveBeenCalledTimes(2);
      expect(remote.sessionTakeControl).toHaveBeenLastCalledWith({
        session_id: "s-a", view_id: "view-a", expected_owner: reply.owner_view_id ?? null,
      });
      expect(useWorkbenchStore.getState().panes.a).toMatchObject({ readOnly: false, ownerViewId: "view-a" });
    } finally {
      pipelines.delete("view-a");
      controller.dispose();
    }
  });

  it.each([
    ["grant", "registration"], ["attach", "registration"],
    ["grant", "recovering"], ["attach", "recovering"],
    ["grant", "reconnected"], ["attach", "reconnected"],
    ["grant", "exited"], ["attach", "exited"],
  ])("원격 연결 변경 전의 입력 권한 응답을 무시한다 (%s, %s)", async (stage, change) => {
    const remote = pendingClient();
    let registration = Symbol();
    const hosts = { get: () => remote, registrationToken: () => registration } as unknown as HostClientManager;
    const { controller } = setup(pendingClient(), hosts);
    vi.spyOn(controller, "toast").mockImplementation(() => {});
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    remote.sessionTakeControl = vi.fn(async () => {
      if (stage === "grant") await pending;
      return { owner_view_id: "view-a", epoch: "epoch-2" };
    });
    const attach = vi.fn(async () => {
      if (stage === "attach") await pending;
      return { owner_view_id: "view-a" };
    });
    const setReadOnly = vi.fn();
    const { pipelines, remoteHealth } = controller as unknown as {
      pipelines: Map<string, unknown>;
      remoteHealth: Map<string, { pending: boolean; generation: number }>;
    };
    const health = { pending: false, generation: 1 };
    remoteHealth.set("remote", health);
    const pipeline = { attach, setReadOnly, sessionEnded: false };
    pipelines.set("view-a", pipeline);
    useWorkbenchStore.setState(s => ({
      panes: { ...s.panes, a: { ...s.panes.a, hostId: "remote", readOnly: true, ownerViewId: "other" } },
    }));
    try {
      const request = controller.takePaneControl("a");
      await Promise.resolve();
      const started = stage === "attach" ? 1 : 0;
      expect(attach).toHaveBeenCalledTimes(started);
      if (change === "registration") registration = Symbol();
      else if (change === "recovering") health.pending = true;
      else if (change === "exited") {
        // Replay can still be finishing when the pipeline learns the session ended.
        pipeline.sessionEnded = true;
        useWorkbenchStore.getState().panePhase("a", stage === "grant" ? "exited" : "replaying");
      }
      else health.generation++;
      release();
      await request;
      expect(attach).toHaveBeenCalledTimes(started);
      expect(setReadOnly).not.toHaveBeenCalledWith(false);
      expect(useWorkbenchStore.getState().panes.a).toMatchObject({ readOnly: true, ownerViewId: "other" });
      if (change === "exited") {
        await controller.takePaneControl("a");
        expect(remote.sessionTakeControl).toHaveBeenCalledOnce();
        expect(attach).toHaveBeenCalledTimes(started);
        return;
      }
      health.pending = false;
      await controller.takePaneControl("a");
      expect(attach).toHaveBeenCalledTimes(started + 1);
      expect(useWorkbenchStore.getState().panes.a).toMatchObject({ readOnly: false, ownerViewId: "view-a" });
    } finally {
      pipelines.delete("view-a");
      controller.dispose();
    }
  });

  it("입력 권한 거절 뒤 재시도 중 다시 눌러도 연결 실패를 알리지 않고 쓰기 권한을 복구한다", async () => {
    const client = pendingClient();
    let grant!: () => void;
    const retry = new Promise<void>(resolve => { grant = resolve; });
    client.sessionTakeControl = vi.fn(async () => {
      await retry;
      return { owner_view_id: "view-a", epoch: "epoch-2" };
    }).mockRejectedValueOnce(new Error("Permission denied"));
    const { controller } = setup(client);
    const toast = vi.spyOn(controller, "toast").mockImplementation(() => {});
    const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
    const attach = vi.fn(async () => ({ owner_view_id: "view-a" }));
    pipelines.set("view-a", { attach, setReadOnly: vi.fn() });
    useWorkbenchStore.setState(s => ({
      panes: { ...s.panes, a: { ...s.panes.a, readOnly: true, ownerViewId: "other" } },
    }));
    try {
      await controller.takePaneControl("a");
      expect(toast).toHaveBeenCalledWith("Permission denied");
      expect(useWorkbenchStore.getState().panes.a.readOnly).toBe(true);
      expect(attach).not.toHaveBeenCalled();
      const pending = controller.takePaneControl("a");
      const repeated = controller.takePaneControl("a");
      grant();
      await Promise.all([pending, repeated]);
      expect(client.sessionTakeControl).toHaveBeenCalledTimes(2);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledOnce();
      expect(useWorkbenchStore.getState().panes.a).toMatchObject({ readOnly: false, ownerViewId: "view-a" });
    } finally {
      pipelines.delete("view-a");
      controller.dispose();
    }
  });

  it.each(["stay", "pane", "input", "modal"])("입력 권한을 기다리는 동안 옮긴 초점을 빼앗지 않는다 (%s)", async target => {
    const { controller } = setup();
    const { page, modal } = useWorkbenchStore.getState();
    // 권한은 이미 받았고 쓰기 연결만 재시도하는 경우.
    useWorkbenchStore.setState(s => ({
      page: "terminal", modal: null,
      panes: { ...s.panes, a: { ...s.panes.a, readOnly: true, ownerViewId: "view-a" } },
    }));
    let finish!: () => void;
    const attached = new Promise<void>(resolve => { finish = resolve; });
    const pipelines = (controller as unknown as { pipelines: Map<string, unknown> }).pipelines;
    pipelines.set("view-a", {
      attach: async () => { await attached; return { owner_view_id: "view-a" }; },
      setReadOnly: vi.fn(),
    });
    try {
      host.appendChild(document.createElement("button")).focus();
      const pending = controller.takePaneControl("a");
      if (target === "pane") useWorkbenchStore.getState().focusPane("b");
      if (target === "input") host.appendChild(document.createElement("input")).focus();
      if (target === "modal") useWorkbenchStore.getState().openModal({ kind: "palette" });
      finish();
      await pending;
      expect(useWorkbenchStore.getState().panes.a.readOnly).toBe(false);
      expect(focused).toEqual(target === "stay" ? ["a"] : []);
    } finally {
      pipelines.delete("view-a");
      controller.dispose();
      useWorkbenchStore.setState({ page, modal });
    }
  });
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

  it("최대화한 동안에도 원래 배치의 이웃으로 가며 최대화를 풀고, 이웃이 없는 방향이면 최대화를 그대로 둔다", () => {
    // 터미널 초점은 다시 그린 뒤(다음 프레임)에 준다 — 여기서는 바로 돈다.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const { controller } = setup();
    // a가 탭을 채우고 나머지는 화면에서 빠졌다(크기 0). 브라우저처럼 진짜 DOMRect(좌표가 getter)를 돌려준다.
    for (const element of host.querySelectorAll<HTMLElement>(".terminal-pane")) {
      const full = element.dataset.leafId === "a";
      element.getBoundingClientRect = () => new DOMRect(0, 0, full ? 1000 : 0, full ? 800 : 0);
    }
    useMaximizedPane.setState({ leafId: "a" });
    controller.dispatchShortcut("focus-pane-left");
    controller.dispatchShortcut("focus-pane-up");
    expect(useMaximizedPane.getState().leafId).toBe("a");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("a");
    expect(focused).toEqual([]);
    controller.dispatchShortcut("focus-pane-down");
    expect(useMaximizedPane.getState().leafId).toBeNull();
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("c");
    expect(focused).toEqual(["c"]);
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
