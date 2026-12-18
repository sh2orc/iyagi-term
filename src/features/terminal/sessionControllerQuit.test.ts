/**
 * 앱 종료 확인 흐름(quit.rs ↔ sessionController):
 * - 살아 있는 터미널이 없으면 묻지 않고 바로 종료한다.
 * - 있으면 대화상자(modal kind "quit")를 띄우고, Rust 워치독은 먼저 푼다(ack).
 * - "터미널도 종료"는 살아 있는 작업을 전부 취소하고 저장 배치를 비운 뒤
 *   종료하며, "유지"는 배치를 그대로 두고 종료한다.
 * - quitBehavior 설정(keep/terminate)은 대화상자를 건너뛴다.
 * - 취소는 Rust 쪽 대기도 함께 푼다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../daemon/mockClient";
import { TerminalRegistry, type FitAddonLike, type RegistryDom, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { useWorkbenchStore, type WorkbenchState } from "../../store/workbenchStore";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import { tauriQuitPort, type QuitPort } from "../app/quit";
import { t } from "../../i18n";
import { useDraftStore } from "../summary/draftStore";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: (_data, callback) => {
      if (callback) queueMicrotask(callback);
    },
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

function fakeQuitPort() {
  const calls: string[] = [];
  const port: QuitPort = {
    ack: async () => {
      calls.push("ack");
    },
    exit: async () => {
      calls.push("exit");
    },
    cancel: async () => {
      calls.push("cancel");
    },
    reveal: async () => {
      calls.push("reveal");
    },
  };
  return { port, calls };
}

function makeStack() {
  let n = 0;
  const mock = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `u${++n}` });
  const registry = new TerminalRegistry({
    createTerminal: fakeTerminal,
    createFitAddon: (): FitAddonLike => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
  });
  const quit = fakeQuitPort();
  const controller = new SessionController({ client: mock, registry, platform: "darwin", quit: quit.port });
  const cancel = vi.spyOn(mock, "workloadCancel");
  return { mock, registry, controller, quit, cancel };
}

function resetStore() {
  useWorkbenchStore.setState({
    tabs: [],
    activeTabId: null,
    focusedLeafId: null,
    panes: {},
    workloads: [],
    queue: [],
    host: null,
    revision: 0,
    modal: null,
    toast: null,
  } as Partial<WorkbenchState>);
}

async function liveTerminal(controller: SessionController): Promise<void> {
  controller.newTerminal();
  await vi.waitFor(() => {
    const panes = Object.values(useWorkbenchStore.getState().panes);
    expect(panes.length).toBeGreaterThan(0);
    expect(panes.every((pane) => pane.phase === "live")).toBe(true);
  });
}

describe("quit confirmation", () => {
  beforeEach(() => {
    resetStore();
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
  });
  afterEach(() => {
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
  });

  it("quits immediately (after acking) when nothing is running", async () => {
    const { controller, quit, cancel } = makeStack();
    controller.start();
    controller.requestQuit();
    await vi.waitFor(() => expect(quit.calls).toEqual(["ack", "exit"]));
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
    controller.stop();
  });

  it("gives a pending draft save a bounded wait before exiting", async () => {
    let saved!: (done: boolean) => void;
    const flush = vi.spyOn(useDraftStore, "flush").mockReturnValue(new Promise((resolve) => { saved = resolve; }));
    try {
      const { controller, quit } = makeStack();
      controller.start();
      controller.requestQuit();
      await vi.waitFor(() => expect(flush).toHaveBeenCalledWith(1_000));
      expect(quit.calls).toEqual(["ack"]);
      saved(true);
      await vi.waitFor(() => expect(quit.calls).toEqual(["ack", "exit"]));
      controller.stop();
    } finally {
      flush.mockRestore();
    }
  });

  it("asks when terminals are live and reports how many", async () => {
    const { controller, quit } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.newTab();
    await liveTerminal(controller);

    controller.requestQuit();
    // The window is revealed only when there is a dialog to look at.
    expect(quit.calls).toEqual(["ack", "reveal"]);
    expect(useWorkbenchStore.getState().modal).toEqual({ kind: "quit", sessions: 2 });
    // After hiding the window, a second tray request must reveal the same dialog.
    const dialog = useWorkbenchStore.getState().modal;
    controller.requestQuit();
    expect(useWorkbenchStore.getState().modal).toBe(dialog);
    expect(quit.calls).toEqual(["ack", "reveal", "ack", "reveal"]);
    controller.stop();
  });

  it("cancel closes the dialog and releases the native side", async () => {
    const { controller, quit } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    controller.cancelQuit();
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(quit.calls).toEqual(["ack", "reveal", "cancel"]);
    // Terminals untouched — the pane is still there for the next session.
    expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(1);
    controller.stop();
  });

  it("keep: exits without cancelling anything and leaves the saved layout alone", async () => {
    const { controller, quit, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    await controller.confirmQuit(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(quit.calls).toEqual(["ack", "reveal", "exit"]);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    controller.stop();
  });

  it("terminate: cancels every live workload, clears the layout, then exits", async () => {
    const { controller, quit, cancel, mock } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.newTab();
    await liveTerminal(controller);
    const ids = controller.activeWorkloadIds();
    expect(ids).toHaveLength(2);

    controller.requestQuit();
    await controller.confirmQuit(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls.every(([params]) => params.force === true)).toBe(true);
    expect(cancel.mock.calls.map((call) => call[0].workload_id).sort()).toEqual([...ids].sort());
    expect(quit.calls).toEqual(["ack", "reveal", "exit"]);
    expect(useWorkbenchStore.getState().tabs).toEqual([]);
    expect(useWorkbenchStore.getState().panes).toEqual({});
    expect(useWorkbenchStore.getState().modal).toBeNull();
    // The mock daemon really ended the sessions.
    await vi.waitFor(() => {
      const snapshot = mock.systemSnapshot();
      return snapshot.then((s) => expect(s.workloads.every((w) => w.state === "CANCELLED")).toBe(true));
    });
    controller.stop();
  });

  it("terminates same-ID local and remote memory-and-disk workloads before exiting", async () => {
    let localActive = true;
    let remoteActive = true;
    const localCancel = vi.fn(async () => { localActive = false; return { state: "STOPPING" }; });
    const remoteCancel = vi.fn(async () => { remoteActive = false; return { state: "STOPPING" }; });
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: localActive ? [{ workload_id: "shared", state: "RUNNING" }] : [] })), workloadCancel: localCancel };
    const remote = { systemSnapshot: vi.fn(async () => ({ workloads: remoteActive ? [{ workload_id: "shared", state: "RUNNING" }] : [] })), workloadCancel: remoteCancel };
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? remote : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      workloads: ["local", "remote"].map((hostId): WorkbenchState["workloads"][number] & { hostId: string } => ({
        hostId, workload_id: "shared", title: "shell", cwd: "/tmp", program: "zsh", state: "RUNNING", mode: "shell",
        priority: 1, cpu_slots: 1, reservation_bytes: "0", enforcement: "observe", root_exited: false,
        cancel_requested: false, connection: hostId === "local" ? "detached" : "attached",
        relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
      })),
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "shared", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      controller.requestQuit();
      expect(useWorkbenchStore.getState().modal).toEqual({ kind: "quit", sessions: 2 });
      await controller.confirmQuit(true);
      expect(localCancel).toHaveBeenCalledTimes(1);
      expect(remoteCancel).toHaveBeenCalledTimes(1);
      expect(localCancel).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "shared", force: true }));
      expect(remoteCancel).toHaveBeenCalledWith(expect.objectContaining({ workload_id: "shared", force: true }));
      expect(local.systemSnapshot).toHaveBeenCalledTimes(2);
      expect(remote.systemSnapshot).toHaveBeenCalledTimes(2);
      expect(quit.calls).toContain("exit");
      expect(useWorkbenchStore.getState().panes).toEqual({});
    } finally { controller.dispose(); }
  });

  it("retains the remote resource pane and does not exit when its snapshot fails", async () => {
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: [] })), workloadCancel: vi.fn() };
    const remote = { systemSnapshot: vi.fn(async () => { throw new Error("remote unavailable"); }), workloadCancel: vi.fn() };
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? remote : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "remote-work", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.confirmQuit(true);
      expect(quit.calls).not.toContain("exit");
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ hostId: "remote", workloadId: "remote-work", reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 });
      expect(remote.workloadCancel).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("retains a remote resource pane after cancellation fails and exits only after retry succeeds", async () => {
    let active = true;
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: [] })), workloadCancel: vi.fn() };
    const remoteCancel = vi.fn().mockRejectedValueOnce(new Error("cancel unavailable")).mockImplementation(async () => { active = false; return { state: "STOPPING" }; });
    const remote = { systemSnapshot: vi.fn(async () => ({ workloads: active ? [{ workload_id: "remote-work", state: "RUNNING" }] : [] })), workloadCancel: remoteCancel };
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? remote : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "remote-work", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.confirmQuit(true);
      expect(quit.calls).not.toContain("exit");
      expect(useWorkbenchStore.getState().panes.leaf).toMatchObject({ hostId: "remote", workloadId: "remote-work", reservedDiskBytes: 1024 ** 3 });
      await controller.confirmQuit(true);
      expect(remoteCancel).toHaveBeenCalledTimes(2);
      expect(quit.calls).toContain("exit");
      expect(useWorkbenchStore.getState().panes).toEqual({});
    } finally { controller.dispose(); }
  });

  it("does not discard a remote resource pane if its connection changes during shutdown", async () => {
    let finish!: (snapshot: { workloads: [] }) => void;
    const pending = new Promise<{ workloads: [] }>((resolve) => { finish = resolve; });
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: [] })), workloadCancel: vi.fn() };
    const old = { systemSnapshot: vi.fn(() => pending), workloadCancel: vi.fn() };
    const replacement = { systemSnapshot: vi.fn(async () => ({ workloads: [] })), workloadCancel: vi.fn() };
    let current: typeof old | typeof replacement = old;
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? current : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "remote-work", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      const closing = controller.confirmQuit(true);
      await vi.waitFor(() => expect(old.systemSnapshot).toHaveBeenCalledTimes(1));
      current = replacement;
      finish({ workloads: [] });
      await closing;
      expect(quit.calls).not.toContain("exit");
      expect(useWorkbenchStore.getState().panes.leaf?.workloadId).toBe("remote-work");
      expect(replacement.workloadCancel).not.toHaveBeenCalled();
    } finally { controller.dispose(); }
  });

  it("shares an in-flight host cancellation when another host fails and quit is retried", async () => {
    let finishLocal!: () => void;
    const pending = new Promise<void>((resolve) => { finishLocal = resolve; });
    let localActive = true;
    let remoteActive = true;
    const localCancel = vi.fn(async () => { await pending; localActive = false; return { state: "STOPPING" }; });
    const remoteCancel = vi.fn().mockRejectedValueOnce(new Error("remote cancel failed")).mockImplementation(async () => { remoteActive = false; return { state: "STOPPING" }; });
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: localActive ? [{ workload_id: "shared", state: "RUNNING" }] : [] })), workloadCancel: localCancel };
    const remote = { systemSnapshot: vi.fn(async () => ({ workloads: remoteActive ? [{ workload_id: "shared", state: "RUNNING" }] : [] })), workloadCancel: remoteCancel };
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? remote : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "shared", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    let retry: Promise<void> | undefined;
    try {
      await controller.confirmQuit(true);
      expect(localCancel).toHaveBeenCalledTimes(1);
      expect(remoteCancel).toHaveBeenCalledTimes(1);
      expect(quit.calls).not.toContain("exit");
      retry = controller.confirmQuit(true);
      await vi.waitFor(() => expect(remoteCancel).toHaveBeenCalledTimes(2));
      expect(localCancel).toHaveBeenCalledTimes(1);
      expect(quit.calls).not.toContain("exit");
      finishLocal();
      await retry;
      expect(quit.calls).toContain("exit");
    } finally {
      finishLocal();
      if (retry) await retry;
      controller.dispose();
    }
  });

  it("does not cancel or exit for a duplicate workload in one remote snapshot", async () => {
    const local = { systemSnapshot: vi.fn(async () => ({ workloads: [] })), workloadCancel: vi.fn() };
    const remote = { systemSnapshot: vi.fn(async () => ({ workloads: [{ workload_id: "remote-work", state: "RUNNING" }, { workload_id: "remote-work", state: "RUNNING" }] })), workloadCancel: vi.fn(async () => { throw new Error("unexpected cancel"); }) };
    const hosts = { hostIds: () => ["local", "remote"], get: (id: string) => id === "remote" ? remote : local };
    const quit = fakeQuitPort();
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom });
    const controller = new SessionController({ client: local as never, hosts: hosts as never, registry, platform: "darwin", quit: quit.port });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab", title: "remote", root: { kind: "leaf", id: "leaf", view_id: "view", session_id: "session", host_id: "remote" } }],
      panes: { leaf: { leafId: "leaf", viewId: "view", hostId: "remote", sessionId: "session", workloadId: "remote-work", title: "shell", cwd: "/tmp", phase: "live", error: null, usage: null, flowBlocked: false, reservedPlacement: true, reservedMemoryBytes: 4 * 1024 ** 3, reservedDiskBytes: 1024 ** 3 } },
      activeTabId: "tab", focusedLeafId: "leaf",
    });
    try {
      await controller.confirmQuit(true);
      expect(remote.workloadCancel).not.toHaveBeenCalled();
      expect(quit.calls).not.toContain("exit");
      expect(useWorkbenchStore.getState().panes.leaf?.workloadId).toBe("remote-work");
    } finally { controller.dispose(); }
  });

  it("includes running workloads missing from the window's cached state", async () => {
    const { controller, quit, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    const ids = controller.activeWorkloadIds();
    useWorkbenchStore.setState({ workloads: [], panes: {} });
    await controller.confirmQuit(true);
    expect(cancel.mock.calls.map(([params]) => params.workload_id)).toEqual(ids);
    expect(quit.calls).toContain("exit");
    controller.stop();
  });

  it("waits for actual termination after the cancel response", async () => {
    const { controller, quit, cancel, mock } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    const realCancel = mock.workloadCancel.bind(mock);
    cancel.mockResolvedValueOnce({ state: "STOPPING" });
    const decision = controller.confirmQuit(true);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(quit.calls).not.toContain("exit");
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    await realCancel(cancel.mock.calls[0][0]);
    await decision;
    expect(quit.calls).toContain("exit");
    controller.stop();
  });

  it("keeps the app and layout open if force cancellation fails", async () => {
    const { controller, quit, cancel } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    cancel.mockRejectedValueOnce(new Error("connection lost"));
    await controller.confirmQuit(true);
    expect(quit.calls).not.toContain("exit");
    expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
    expect(useWorkbenchStore.getState().modal?.kind).toBe("quit");
    expect(useWorkbenchStore.getState().toast).not.toBeNull();
    // Retry can succeed after a transient connection failure.
    await controller.confirmQuit(true);
    expect(quit.calls).toContain("exit");
    controller.stop();
  });

  it("asks again after a failed remembered termination is cancelled, and saves the choice on a successful retry", async () => {
    const { controller, quit, cancel } = makeStack();
    controller.start();
    try {
      await liveTerminal(controller);
      controller.requestQuit();
      cancel.mockRejectedValueOnce(new Error("disconnected"));
      await controller.confirmQuit(true, { remember: true });
      expect(usePreferences.getState().quitBehavior).toBe("ask");
      controller.cancelQuit();
      controller.requestQuit();
      expect(useWorkbenchStore.getState().modal).toEqual({ kind: "quit", sessions: 1 });
      expect(cancel).toHaveBeenCalledTimes(1);

      const atExit = vi.fn();
      vi.spyOn(quit.port, "exit").mockImplementation(async () => {
        atExit(usePreferences.getState().quitBehavior);
      });
      await controller.confirmQuit(true, { remember: true });
      expect(atExit.mock.calls).toEqual([["terminate"]]);
      expect(usePreferences.getState().quitBehavior).toBe("terminate");
    } finally {
      controller.stop();
    }
  });

  it("restores the previous choice if native exit fails, and can retry without remembering", async () => {
    const { controller, quit, cancel } = makeStack();
    const invoke = vi.fn().mockRejectedValueOnce(new Error("IPC unavailable")).mockResolvedValueOnce(undefined);
    quit.port.exit = tauriQuitPort({ invoke, channel: () => ({}) }).exit;
    controller.start();
    try {
      await liveTerminal(controller);
      controller.requestQuit();
      await controller.confirmQuit(false, { remember: true });
      expect(invoke).toHaveBeenCalledWith("app_quit");
      expect(usePreferences.getState().quitBehavior).toBe("ask");
      expect(useWorkbenchStore.getState().modal?.kind).toBe("quit");
      expect(useWorkbenchStore.getState().toast).toBe(t("quit.exitFailed"));
      await controller.confirmQuit(false);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(usePreferences.getState().quitBehavior).toBe("ask");
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      controller.stop();
    }
  });

  it("confirmQuit is single-flight (double click exits once)", async () => {
    const { controller, quit } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    const first = controller.confirmQuit(false);
    const second = controller.confirmQuit(false);
    expect(second).toBe(first);
    await first;
    expect(quit.calls.filter((call) => call === "exit")).toHaveLength(1);
    controller.stop();
  });

  it("quitBehavior=keep skips the dialog", async () => {
    const { controller, quit, cancel } = makeStack();
    usePreferences.getState().setQuitBehavior("keep");
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    await vi.waitFor(() => expect(quit.calls).toEqual(["ack", "exit"]));
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
    controller.stop();
  });

  it("quitBehavior=terminate skips the dialog and terminates", async () => {
    const { controller, quit, cancel } = makeStack();
    usePreferences.getState().setQuitBehavior("terminate");
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    await vi.waitFor(() => expect(quit.calls).toEqual(["ack", "exit"]));
    expect(cancel).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState().panes).toEqual({});
    controller.stop();
  });

  it("offers a one-time keep option when automatic termination fails", async () => {
    const { controller, quit, cancel } = makeStack();
    usePreferences.getState().setQuitBehavior("terminate");
    controller.start();
    try {
      await liveTerminal(controller);
      cancel.mockRejectedValue(new Error("connection lost"));
      controller.requestQuit();
      await vi.waitFor(() => expect(controller.quitPending).toBe(false));
      expect(cancel).toHaveBeenCalledOnce();
      expect(useWorkbenchStore.getState().modal).toEqual({ kind: "quit", sessions: 1 });
      expect(quit.calls).toEqual(["ack", "reveal"]);

      // A second native quit request must leave the recovery choice to the user.
      controller.requestQuit();
      expect(controller.quitPending).toBe(false);
      await controller.confirmQuit(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(quit.calls).toEqual(["ack", "reveal", "ack", "reveal", "exit"]);
      expect(useWorkbenchStore.getState().tabs).toHaveLength(1);
      expect(usePreferences.getState().quitBehavior).toBe("terminate");
    } finally {
      controller.stop();
    }
  });

  it("counts detached (pane-less) running workloads too", async () => {
    const { controller } = makeStack();
    controller.start();
    await liveTerminal(controller);
    const pane = Object.values(useWorkbenchStore.getState().panes)[0];
    // Close the pane but keep the process (창만 닫기) — it still runs.
    await controller.confirmClosePanes([pane.leafId], false, useWorkbenchStore.getState().activeTabId!);
    expect(Object.keys(useWorkbenchStore.getState().panes)).toHaveLength(0);
    expect(controller.activeWorkloadIds()).toEqual([pane.workloadId]);
    controller.requestQuit();
    expect(useWorkbenchStore.getState().modal).toEqual({ kind: "quit", sessions: 1 });
    controller.cancelQuit();
    controller.stop();
  });

  it("works without a quit port (browser preview) — never throws", async () => {
    let n = 0;
    const mock = new MockDaemonClient({ schedule: (fn) => fn(), resourceIntervalMs: 0, uuid: () => `p${++n}` });
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined }) as RegistryDom,
    });
    const controller = new SessionController({ client: mock, registry, platform: "linux" });
    controller.start();
    expect(() => controller.requestQuit()).not.toThrow();
    await expect(controller.confirmQuit(false)).resolves.toBeUndefined();
    expect(() => controller.cancelQuit()).not.toThrow();
    controller.stop();
  });
});

describe("quitPending", () => {
  beforeEach(() => {
    resetStore();
    usePreferences.setState({ ...DEFAULT_PREFERENCES });
  });

  it("is true only while a decision is in flight (backdrop dismiss must not cancel it)", async () => {
    const { controller } = makeStack();
    controller.start();
    await liveTerminal(controller);
    controller.requestQuit();
    expect(controller.quitPending).toBe(false);
    const decision = controller.confirmQuit(false);
    expect(controller.quitPending).toBe(true);
    await decision;
    expect(controller.quitPending).toBe(false);
    controller.stop();
  });
});
