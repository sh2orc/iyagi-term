/**
 * 동시 입력의 부분 실패: SessionController + SessionPipeline + InputQueue + MockDaemonClient.
 * 세 창 가운데 한 창의 `session.input`만 데몬이 거절할 때 — 받은 창에 다시 보내지 않고, 거절된 창은 사람이
 * 확인할 때까지 뒤 입력과 Enter를 받지 않는다(broadcastDrop.ts). 다른 창과 혼자 쓰는 창은 예전 그대로다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../src/features/daemon/mockClient";
import { base64ToBytes } from "../src/features/daemon/base64";
import { TerminalRegistry, type FitAddonLike, type RegistryDom, type TerminalLike } from "../src/features/terminal/registry";
import { SessionController } from "../src/features/terminal/sessionController";
import { inputIssueOf, setInputIssue } from "../src/features/terminal/inputHealth";
import { confirmInputHold, heldPanes, inputHeld, releaseInputHold, useBroadcastHolds } from "../src/features/terminal/broadcastDrop";
import { placedTerminal } from "../src/features/notifications/terminalNames";
import { useWorkbenchStore, type WorkbenchState } from "../src/store/workbenchStore";
import { t } from "../src/i18n";

class StackTerminal implements TerminalLike {
  dataCb: ((data: string) => void) | null = null;
  open(): void {}
  /** Real xterm consumes writes asynchronously; emulate with a microtask. */
  write(_data: Uint8Array | string, callback?: () => void): void {
    if (callback) queueMicrotask(() => callback());
  }
  resize(): void {}
  dispose(): void {}
  onData(callback: (data: string) => void): { dispose(): void } {
    this.dataCb = callback;
    return { dispose: () => (this.dataCb = null) };
  }
  hasSelection(): boolean { return false; }
  getSelection(): string { return ""; }
  attachCustomKeyEventHandler(): void {}
  loadAddon(): void {}
  element: unknown = null;
  modes = { bracketedPasteMode: false };
}

/** 데몬(dispatch.rs)이 `session.input`을 거절하는 모양들. */
const REFUSALS = {
  queueFull: { code: "BUSY", message: "input queue is full; nothing was sent", details: { reason_code: "INPUT_QUEUE_FULL" } },
  sessionGone: { code: "INVALID_ARGUMENT", message: "session not found" },
  staleEpoch: { code: "STALE_EPOCH", message: "epoch does not match any attached view" },
  notOwner: { code: "NOT_INPUT_OWNER", message: "this view does not own input" },
  stalled: {
    code: "BUSY", message: "the program in this terminal is not reading input; nothing was sent",
    details: { reason_code: "INPUT_STALLED", retry_after_ms: 1000 },
  },
  suspended: {
    code: "INVALID_STATE", message: "session is suspended by the resource guard; resume it first",
    details: { reason_code: "GUARD_SUSPENDED" },
  },
} as const;
type Refusal = keyof typeof REFUSALS;

/** 한 탭에 live 창 셋: 입력하는 창, 잘 받는 창, 거절당할 창. */
async function threeLivePanes(titles: [string, string] = ["worker-b", "worker-c"]) {
  let n = 0;
  const mock = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
  const registry = new TerminalRegistry({
    createTerminal: () => new StackTerminal(),
    createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
  });
  const controller = new SessionController({ client: mock, registry, platform: "darwin" });
  controller.start();
  controller.newTab();
  controller.newTerminal();
  for (const count of [1, 2, 3]) {
    if (count > 1) controller.splitFocused("row");
    await vi.waitFor(() => {
      const panes = Object.values(useWorkbenchStore.getState().panes);
      expect(panes.length).toBe(count);
      expect(panes.every((pane) => pane.phase === "live")).toBe(true);
    });
  }
  const { focusedLeafId, panes } = useWorkbenchStore.getState();
  const [healthyLeaf, failingLeaf] = Object.keys(panes).filter((leafId) => leafId !== focusedLeafId);
  useWorkbenchStore.setState({ panes: {
    ...panes, [healthyLeaf]: { ...panes[healthyLeaf], title: titles[0] }, [failingLeaf]: { ...panes[failingLeaf], title: titles[1] },
  } });
  const pane = (leafId: string) => useWorkbenchStore.getState().panes[leafId];
  const origin = pane(focusedLeafId as string), healthy = pane(healthyLeaf), failing = pane(failingLeaf);

  const toast = vi.spyOn(controller, "toast");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  let refuse: ((sessionId: string, text: string) => Refusal | null) = () => null;
  const input = vi.spyOn(mock, "sessionInput").mockImplementation(async (params) => {
    const kind = refuse(params.session_id, new TextDecoder().decode(base64ToBytes(params.data_b64)));
    if (kind) throw Object.assign(new Error(REFUSALS[kind].message), REFUSALS[kind]);
    return MockDaemonClient.prototype.sessionInput.call(mock, params);
  });
  /** 그 세션에 보내려 한 조각들(거절된 요청 포함). */
  const attempts = (sessionId: string | null) => input.mock.calls
    .map(([params]) => params as { session_id: string; data_b64: string })
    .filter((params) => params.session_id === sessionId)
    .map((params) => new TextDecoder().decode(base64ToBytes(params.data_b64)));
  /** 그 창의 터미널에서 나온 글 — 친 키도 터미널의 자동 응답도 이 길로 온다. */
  const emit = (target: { viewId: string }, text: string) => (registry.get(target.viewId)?.terminal as StackTerminal).dataCb?.(text);
  const typeInto = (target: { viewId: string }) => async (text: string) => {
    emit(target, text);
    await vi.advanceTimersByTimeAsync(3000);
  };
  const stop = () => {
    for (const each of [origin, healthy, failing]) if (each.sessionId) setInputIssue(each.sessionId, null);
    useBroadcastHolds.setState({ held: new Map() });
    warn.mockRestore();
    controller.stop(); registry.disposeAll(); mock.dispose();
  };
  return {
    controller, origin, healthy, failing, toast, attempts, emit, typeInto, stop,
    held: (target: { viewId: string; sessionId: string | null }) => inputHeld(target.viewId, target.sessionId),
    type: typeInto(origin),
    refuseWhen(rule: typeof refuse) { refuse = rule; },
    /** 알림이 부르는 이름("탭 · 제목 #n") — 제목이 같은 창도 가려진다. */
    nameOf: (target: { hostId?: string; sessionId: string | null }) => placedTerminal(target.hostId, target.sessionId as string)?.name,
    noticeFor: (target: { hostId?: string; sessionId: string | null }) =>
      t("terminal.input.broadcastHeld", { title: placedTerminal(target.hostId, target.sessionId as string)?.name ?? "" }),
    notice: t("terminal.input.broadcastHeld", { title: placedTerminal(failing.hostId, failing.sessionId as string)?.name ?? "" }),
  };
}

describe("동시 입력 중 한 창만 입력을 거절당할 때", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useWorkbenchStore.setState({
      tabs: [], activeTabId: null, focusedLeafId: null, panes: {}, workloads: [], queue: [], host: null, revision: 0,
      workloadMemory: {}, modal: null, toast: null, broadcastInput: false,
    } as Partial<WorkbenchState>);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["queueFull", "sessionGone", "staleEpoch", "notOwner", "stalled", "suspended"] as const)(
    "거절된 창(%s)은 확인할 때까지 뒤 입력과 Enter를 받지 않고, 다른 창은 그대로 받는다", async (kind) => {
      const stack = await threeLivePanes();
      const { controller, origin, healthy, failing, toast, attempts, type, held, notice } = stack;
      try {
        controller.toggleBroadcast(true);
        stack.refuseWhen((sessionId, text) => sessionId === failing.sessionId && text === "-rf " ? kind : null);
        await type("rm ");
        expect(toast).not.toHaveBeenCalled();
        await type("-rf ");
        expect(toast.mock.calls).toEqual([[notice]]);
        expect(notice).toContain("worker-c");
        expect([held(origin), held(healthy), held(failing)]).toEqual([false, false, true]);

        await type("build");
        await type("\r");
        // 거절된 조각을 다시 보내지 않았고, 그 뒤의 글과 Enter는 거절된 창에만 들어가지 않았다.
        expect(attempts(failing.sessionId)).toEqual(["rm ", "-rf "]);
        expect(attempts(origin.sessionId)).toEqual(["rm ", "-rf ", "build", "\r"]);
        expect(attempts(healthy.sessionId)).toEqual(["rm ", "-rf ", "build", "\r"]);
        // 배분에서 빠진 것을 키마다 다시 알리지 않는다 — 멈춘 창의 배지가 계속 말한다.
        expect(toast).toHaveBeenCalledTimes(1);
        expect(held(failing)).toBe(true);

        // 사람이 그 창을 확인하면 다시 함께 받는다.
        stack.refuseWhen(() => null);
        releaseInputHold(failing.viewId);
        await type("x");
        expect(attempts(failing.sessionId)).toEqual(["rm ", "-rf ", "x"]);
        expect(attempts(healthy.sessionId)).toEqual(["rm ", "-rf ", "build", "\r", "x"]);
      } finally {
        stack.stop();
      }
    });

  it("여러 조각 붙여넣기의 가운데 조각이 거절되면 나머지도, 뒤따르는 Enter도 그 창에 보내지 않는다", async () => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, toast, attempts, type, held, notice } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId) => sessionId === failing.sessionId && attempts(sessionId).length === 2 ? "queueFull" : null);
      controller.pasteText("x".repeat(4096 * 3), origin.leafId);
      await vi.advanceTimersByTimeAsync(3000);
      await type("\r");
      const sizes = (sessionId: string | null) => attempts(sessionId).map((chunk) => chunk.length);
      expect(sizes(origin.sessionId)).toEqual([4096, 4096, 4096, 1]);
      expect(sizes(healthy.sessionId)).toEqual([4096, 4096, 4096, 1]);
      // 첫 조각만 들어갔고 둘째는 거절, 셋째와 Enter는 보내지 않았다.
      expect(sizes(failing.sessionId)).toEqual([4096, 4096]);
      expect(toast.mock.calls).toEqual([[notice]]);
      expect(held(failing)).toBe(true);
    } finally {
      stack.stop();
    }
  });

  it("멈춘 창에 직접 친 글과 붙여넣기도 받지 않고 다른 창으로 퍼뜨리지 않는다 — 터미널의 자동 응답은 보낸다", async () => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, toast, attempts, emit, type, held, notice } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId, text) => sessionId === failing.sessionId && text === "x" ? "queueFull" : null);
      await type("x");
      expect(held(failing)).toBe(true);
      toast.mockClear();
      useWorkbenchStore.getState().setToast(null);

      for (const key of ["l", "s", "\r"]) emit(failing, key);
      controller.pasteText("echo hi\r", failing.leafId);
      await vi.advanceTimersByTimeAsync(3000);
      expect(attempts(failing.sessionId)).toEqual(["x"]);
      expect(attempts(origin.sessionId)).toEqual(["x"]);
      expect(attempts(healthy.sessionId)).toEqual(["x"]);
      // 막은 까닭을 알리되 같은 알림이 떠 있는 동안 키마다 되풀이하지 않는다.
      expect(toast.mock.calls).toEqual([[notice]]);

      // 프로그램이 터미널에 물은 것의 답(커서 위치)은 사람 입력이 아니다 — 막으면 프로그램이 답을 기다리다 멈춘다.
      emit(failing, "\x1b[24;80R");
      await vi.advanceTimersByTimeAsync(3000);
      expect(attempts(failing.sessionId)).toEqual(["x", "\x1b[24;80R"]);
      expect(attempts(healthy.sessionId)).toEqual(["x"]);
      expect(held(failing)).toBe(true);
    } finally {
      stack.stop();
    }
  });

  it("입력하던 창이 거절되면 그 창에 이어 친 글은 어느 창에도 가지 않는다", async () => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, toast, attempts, type, held, noticeFor } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId, text) => sessionId === origin.sessionId && text === "-rf " ? "queueFull" : null);
      await type("rm ");
      await type("-rf ");
      expect(toast.mock.calls).toEqual([[noticeFor(origin)]]);
      expect([held(origin), held(healthy), held(failing)]).toEqual([true, false, false]);
      await type("build");
      await type("\r");
      // 다른 창은 거절된 조각까지 받았다. 그 뒤는 입력하던 창이 멈췄으므로 아무 창에서도 실행되지 않는다.
      for (const pane of [origin, healthy, failing]) expect(attempts(pane.sessionId)).toEqual(["rm ", "-rf "]);

      stack.refuseWhen(() => null);
      releaseInputHold(origin.viewId);
      await type("x");
      for (const pane of [origin, healthy, failing]) expect(attempts(pane.sessionId)).toEqual(["rm ", "-rf ", "x"]);
    } finally {
      stack.stop();
    }
  });

  it.each<[string, (controller: SessionController) => void]>([
    ["상단 단추·메뉴·명령 팔레트(toggleBroadcast)", (controller) => controller.toggleBroadcast()],
    ["단축키", (controller) => controller.dispatchShortcut("broadcast-toggle")],
    ["store 전환", () => useWorkbenchStore.getState().toggleBroadcastInput(false)],
  ])("동시 입력을 %s로 꺼도 거절된 창은 확인할 때까지 멈춰 있고, 확인한 뒤에야 다시 받는다", async (_way, turnOff) => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, toast, attempts, type, typeInto, held, notice } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId, text) => sessionId === failing.sessionId && text === "x" ? "queueFull" : null);
      await type("x");
      expect(held(failing)).toBe(true);

      turnOff(controller);
      expect(useWorkbenchStore.getState().broadcastInput).toBe(false);
      expect([held(origin), held(healthy), held(failing)]).toEqual([false, false, true]);
      toast.mockClear();
      useWorkbenchStore.getState().setToast(null);

      // 꺼진 동안: 멈춘 창은 직접 친 글·Enter·붙여넣기를 받지 않고, 막은 까닭을 다시 알린다.
      await typeInto(failing)("ls");
      await typeInto(failing)("\r");
      controller.pasteText("echo hi\r", failing.leafId);
      await vi.advanceTimersByTimeAsync(3000);
      expect(attempts(failing.sessionId)).toEqual(["x"]);
      expect(toast.mock.calls).toEqual([[notice]]);
      // 다른 창은 혼자 쓰는 창으로 예전처럼 받는다 — 서로 퍼지지 않는다.
      await type("a");
      await typeInto(healthy)("b");
      expect(attempts(origin.sessionId)).toEqual(["x", "a"]);
      expect(attempts(healthy.sessionId)).toEqual(["x", "b"]);

      // 다시 켜도 지난 멈춤은 그대로다: 배분에서 빠져 있다.
      controller.toggleBroadcast(true);
      expect(held(failing)).toBe(true);
      await type("c");
      expect(attempts(failing.sessionId)).toEqual(["x"]);
      expect(attempts(healthy.sessionId)).toEqual(["x", "b", "c"]);

      // 다시 끈 상태에서 사람이 확인하면 그 창만 풀려 혼자 쓰는 창으로 받는다.
      turnOff(controller);
      expect(held(failing)).toBe(true);
      stack.refuseWhen(() => null);
      releaseInputHold(failing.viewId);
      await typeInto(failing)("ls");
      await typeInto(failing)("\r");
      expect(attempts(failing.sessionId)).toEqual(["x", "ls", "\r"]);
      expect(attempts(origin.sessionId)).toEqual(["x", "a", "c"]);
      expect(attempts(healthy.sessionId)).toEqual(["x", "b", "c"]);
      // 확인한 뒤 켜면 다시 함께 받는다.
      controller.toggleBroadcast(true);
      await type("d");
      expect(attempts(failing.sessionId)).toEqual(["x", "ls", "\r", "d"]);
      expect(attempts(healthy.sessionId)).toEqual(["x", "b", "c", "d"]);
    } finally {
      stack.stop();
    }
  });

  it("두 창이 멈췄을 때 한 창만 확인하면(명령 팔레트) 그 창만 다시 받고 다른 멈춘 창은 그대로다", async () => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, attempts, type, typeInto, held, nameOf } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId, text) => sessionId !== origin.sessionId && text === "x" ? "queueFull" : null);
      await type("x");
      expect([held(origin), held(healthy), held(failing)]).toEqual([false, true, true]);
      // 팔레트가 내는 목록: 멈춘 창만, 알림이 부르는 이름으로.
      expect(heldPanes(useBroadcastHolds.getState().held)).toEqual([healthy, failing].map((pane) => (
        { viewId: pane.viewId, sessionId: pane.sessionId, name: nameOf(pane) })));

      stack.refuseWhen(() => null);
      const then = vi.fn();
      confirmInputHold(failing.viewId, then);
      expect(then).toHaveBeenCalledTimes(1);
      expect([held(origin), held(healthy), held(failing)]).toEqual([false, true, false]);
      await type("y");
      await typeInto(healthy)("z");
      expect(attempts(origin.sessionId)).toEqual(["x", "y"]);
      expect(attempts(failing.sessionId)).toEqual(["x", "y"]);
      expect(attempts(healthy.sessionId)).toEqual(["x"]);
    } finally {
      stack.stop();
    }
  });

  it("한 번의 입력이 두 창에서 거절되면 화면에 남는 알림이 두 창을 함께 부른다 — 먼저 거절된 창의 알림이 덮여 사라지지 않는다", async () => {
    const stack = await threeLivePanes(["zsh", "zsh"]);
    const { controller, origin, healthy, failing, toast, type, held, nameOf, noticeFor } = stack;
    try {
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId, text) => sessionId !== origin.sessionId && text === "x" ? "queueFull" : null);
      await type("x");
      expect([held(healthy), held(failing)]).toEqual([true, true]);
      const both = t("terminal.input.broadcastHeld", { title: `${nameOf(healthy)}, ${nameOf(failing)}` });
      // 창마다 알림이 한 번씩 나온다: 첫 알림은 먼저 거절된 창 하나, 그것을 덮는 다음 알림은 두 창 모두.
      expect(toast).toHaveBeenCalledTimes(2);
      expect([noticeFor(healthy), noticeFor(failing)]).toContain(toast.mock.calls[0][0]);
      expect(toast.mock.calls[1]).toEqual([both]);
      expect(useWorkbenchStore.getState().toast).toBe(both);
    } finally {
      stack.stop();
    }
  });

  it("알림이 사라진 뒤 거절된 창과 그사이 확인한 창은 새 알림에 이어 적지 않는다", async () => {
    const stack = await threeLivePanes();
    const { controller, origin, healthy, failing, toast, type, held, noticeFor } = stack;
    try {
      controller.toggleBroadcast(true);
      const refusedAt = new Map([[healthy.sessionId, "x"], [failing.sessionId, "y"], [origin.sessionId, "z"]]);
      stack.refuseWhen((sessionId, text) => refusedAt.get(sessionId) === text ? "queueFull" : null);
      await type("x");
      expect(toast.mock.calls).toEqual([[noticeFor(healthy)]]);

      // 알림이 사라진 뒤: 앞서 멈춘 창은 아직 멈춰 있어도 새 알림은 방금 거절된 창만 부른다.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(useWorkbenchStore.getState().toast).toBeNull();
      await type("y");
      expect(held(healthy)).toBe(true);
      expect(toast.mock.calls.at(-1)).toEqual([noticeFor(failing)]);

      // 알림이 떠 있는 동안 그 창을 확인했다: 이어 거절된 창의 알림에 확인한 창은 없다.
      expect(useWorkbenchStore.getState().toast).toBe(noticeFor(failing));
      releaseInputHold(failing.viewId);
      await type("z");
      expect(held(origin)).toBe(true);
      expect(toast.mock.calls.at(-1)).toEqual([noticeFor(origin)]);
    } finally {
      stack.stop();
    }
  });

  it("창 제목이 모두 같아도 거절된 창을 가려 부른다", async () => {
    const stack = await threeLivePanes(["zsh", "zsh"]);
    const { controller, origin, healthy, failing, toast, type, nameOf } = stack;
    try {
      useWorkbenchStore.setState((state) => ({ panes: { ...state.panes, [origin.leafId]: { ...state.panes[origin.leafId], title: "zsh" } } }));
      controller.toggleBroadcast(true);
      stack.refuseWhen((sessionId) => sessionId === failing.sessionId ? "queueFull" : null);
      await type("x");
      const name = nameOf(failing);
      expect(name).toMatch(/zsh #\d$/);
      expect([nameOf(origin), nameOf(healthy)]).not.toContain(name);
      expect(toast.mock.calls).toEqual([[t("terminal.input.broadcastHeld", { title: name as string })]]);
    } finally {
      stack.stop();
    }
  });

  it.each(["동시 입력이 꺼져 있으면", "탭에 혼자 있는 창이면"])("%s 거절돼도 멈추지 않고 예전처럼 다음 입력을 받는다", async (situation) => {
    const stack = await threeLivePanes();
    const { controller, failing, toast, attempts, typeInto, held } = stack;
    try {
      let target = failing;
      if (situation.startsWith("탭")) {
        controller.toggleBroadcast(true);
        controller.newTab();
        controller.newTerminal();
        await vi.waitFor(() => {
          const { panes, focusedLeafId } = useWorkbenchStore.getState();
          expect(Object.keys(panes).length).toBe(4);
          expect(panes[focusedLeafId as string]?.phase).toBe("live");
        });
        target = useWorkbenchStore.getState().panes[useWorkbenchStore.getState().focusedLeafId as string];
      }
      stack.refuseWhen((sessionId, text) => sessionId === target.sessionId && text === "x" ? "queueFull" : null);
      await typeInto(target)("x");
      await typeInto(target)("y");
      expect(attempts(target.sessionId)).toEqual(["x", "y"]);
      expect(toast).not.toHaveBeenCalled();
      expect(held(target)).toBe(false);
      expect(inputIssueOf(target.sessionId)).toBeNull();
    } finally {
      stack.stop();
    }
  });
});
