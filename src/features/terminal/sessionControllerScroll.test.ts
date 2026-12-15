/**
 * 스크롤 위치 저장 묶기: xterm은 휠 한 번에도 scroll 이벤트를 수십 번 보낸다. 이벤트마다
 * store를 쓰면 pane 구독자(머리글·메뉴)가 그만큼 다시 그려지는데, 값은 결국 마지막 위치만
 * 남는다 — 한 동작이 끝난 뒤 한 번만 쓰고, 구독을 놓을 때는 남은 위치를 흘려보내야
 * 저장·복원(workspaceStorage의 scrollOffset)이 살아 있다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { MockDaemonClient } from "../daemon/mockClient";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";

async function flush(times = 16): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => callback?.(),
    resize: () => undefined,
    reset: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

function fakeDom(): RegistryDom {
  return { className: "", parentElement: null, remove: () => undefined };
}

interface ScrollHarness {
  controller: SessionController;
  /** xterm의 scroll 이벤트를 흉내낸다 — baseY는 100, viewportY를 옮겨 위치를 만든다. */
  scrollTo(offset: number): void;
  /** pane 객체가 새로 들어간 store 갱신 횟수(= 창을 다시 그리게 하는 쓰기). */
  paneWrites(): number;
  /** store에 남은 이 pane의 스크롤 위치. */
  offset(): number | undefined;
  /** 두 번째 pane의 스크롤과 저장 위치. */
  scrollToOther(offset: number): void;
  otherOffset(): number | undefined;
  /** 쓰기 관찰을 접는다. */
  stopWatching(): void;
}

/** pane 하나(leaf-1·view-1)가 재생을 마치고 live가 된 controller. */
async function scrollHarness(second = false): Promise<ScrollHarness> {
  vi.useFakeTimers();
  const mock = new MockDaemonClient({ resourceIntervalMs: 0 });
  const snapshot = await mock.systemSnapshot();
  const attach = vi.fn(async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }));
  const client = {
    systemSnapshot: async () => ({
      ...snapshot,
      workloads: [
        { workload_id: "w1", session_id: "s1", state: "RUNNING", cwd: "/here", title: "zsh" },
        ...(second ? [{ workload_id: "w2", session_id: "s2", state: "RUNNING", cwd: "/there", title: "zsh" }] : []),
      ],
    }),
    interventionList: async () => [],
    sessionAttach: attach,
    sessionAck: vi.fn(),
    sessionUnsubscribe: vi.fn(),
    sessionFocus: async () => ({ focused_session_ids: [] }),
  } as unknown as DaemonClient;
  const buffers = [
    { type: "normal" as const, baseY: 100, viewportY: 100, cursorY: 0, getLine: () => undefined },
    { type: "normal" as const, baseY: 100, viewportY: 100, cursorY: 0, getLine: () => undefined },
  ];
  const scrolls: (() => void)[] = [() => {}, () => {}];
  let created = 0;
  const registry = new TerminalRegistry({
    createDom: fakeDom,
    createTerminal: () => {
      const buffer = buffers[created];
      created += 1;
      return {
        ...fakeTerminal(),
        buffer: { active: buffer },
        onScroll(fn: () => void) { scrolls[created - 1] = fn; return { dispose: () => undefined }; },
      };
    },
  });
  useWorkbenchStore.setState({
    activeTabId: "tab-1",
    focusedLeafId: "leaf-1",
    tabs: [{ kind: "terminal", id: "tab-1", title: "tab",
      root: second
        ? { kind: "split", id: "split-1", axis: "row", ratio: 0.5,
          first: { kind: "leaf", id: "leaf-1", view_id: "view-1", session_id: "s1" },
          second: { kind: "leaf", id: "leaf-2", view_id: "view-2", session_id: "s2" } }
        : { kind: "leaf", id: "leaf-1", view_id: "view-1", session_id: "s1" } }],
    panes: {
      "leaf-1": {
        leafId: "leaf-1", viewId: "view-1", sessionId: "s1", workloadId: "w1", title: "zsh",
        cwd: "/here", scrollOffset: 35, phase: "replaying", usage: null, error: null, flowBlocked: false,
      },
      ...(second ? { "leaf-2": {
        leafId: "leaf-2", viewId: "view-2", sessionId: "s2", workloadId: "w2", title: "zsh",
        cwd: "/there", scrollOffset: 70, phase: "replaying", usage: null, error: null, flowBlocked: false,
      } } : {}),
    },
  });
  const controller = new SessionController({ client, registry, platform: "darwin" });
  await controller.restoreWorkspace();
  await vi.advanceTimersByTimeAsync(10_000);
  await flush();
  expect(attach).toHaveBeenCalledTimes(second ? 2 : 1);
  expect(useWorkbenchStore.getState().panes["leaf-1"].phase).toBe("live");
  if (second) expect(useWorkbenchStore.getState().panes["leaf-2"].phase).toBe("live");

  let writes = 0;
  let last = useWorkbenchStore.getState().panes["leaf-1"];
  const unsubscribe = useWorkbenchStore.subscribe((state) => {
    const next = state.panes["leaf-1"];
    if (next !== last) {
      writes += 1;
      last = next;
    }
  });
  return {
    controller,
    scrollTo: (offset) => {
      buffers[0].viewportY = buffers[0].baseY - offset;
      scrolls[0]();
    },
    scrollToOther: (offset) => {
      buffers[1].viewportY = buffers[1].baseY - offset;
      scrolls[1]();
    },
    paneWrites: () => writes,
    offset: () => useWorkbenchStore.getState().panes["leaf-1"]?.scrollOffset,
    otherOffset: () => useWorkbenchStore.getState().panes["leaf-2"]?.scrollOffset,
    stopWatching: unsubscribe,
  };
}

afterEach(() => {
  vi.useRealTimers();
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], revision: 0 });
  vi.restoreAllMocks();
});

describe("SessionController 스크롤 위치 저장", () => {
  it("한 번의 스크롤 동작(20개 이벤트)은 store를 한 번만 쓰고 마지막 위치를 남긴다", async () => {
    const h = await scrollHarness();
    try {
      expect(h.offset()).toBe(35);
      for (let i = 1; i <= 20; i += 1) h.scrollTo(i * 10);
      // 아직 한 번도 쓰지 않는다 — 이벤트마다 쓰면 그만큼 창이 다시 그려진다.
      expect(h.paneWrites()).toBe(0);
      expect(h.offset()).toBe(35);
      await vi.advanceTimersByTimeAsync(200);
      expect(h.paneWrites()).toBe(1);
      expect(h.offset()).toBe(200);
    } finally {
      h.stopWatching();
      h.controller.dispose();
    }
  });

  it("구독을 놓을 때 미뤄 둔 마지막 위치를 흘려보낸다 — 저장·복원에 남는 값", async () => {
    const h = await scrollHarness();
    h.scrollTo(140);
    h.scrollTo(150);
    expect(h.offset()).toBe(35);
    h.controller.dispose();
    expect(h.offset()).toBe(150);
    expect(h.paneWrites()).toBe(1);
    h.stopWatching();
  });

  it("위치가 그대로면 쓰지 않는다 — 값이 같은 이벤트로 pane을 깨우지 않는다", async () => {
    const h = await scrollHarness();
    try {
      h.scrollTo(35);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.paneWrites()).toBe(0);
      expect(h.offset()).toBe(35);
    } finally {
      h.stopWatching();
      h.controller.dispose();
    }
  });

  it("한 pane의 스크롤이 다른 pane의 위치와 지연 저장을 바꾸지 않는다", async () => {
    const h = await scrollHarness(true);
    try {
      h.scrollTo(140);
      h.scrollToOther(55);
      expect(h.offset()).toBe(35);
      expect(h.otherOffset()).toBe(70);
      await vi.advanceTimersByTimeAsync(200);
      expect(h.offset()).toBe(140);
      expect(h.otherOffset()).toBe(55);
    } finally {
      h.stopWatching();
      h.controller.dispose();
    }
  });

  it("지연 저장 전에 원래 위치로 돌아오면 예약을 취소한다", async () => {
    const h = await scrollHarness();
    try {
      h.scrollTo(140);
      h.scrollTo(35);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.paneWrites()).toBe(0);
      expect(h.offset()).toBe(35);
    } finally {
      h.stopWatching();
      h.controller.dispose();
    }
  });
});
