import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { TerminalRegistry, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { SessionPipeline } from "./pipeline";
import { base64ToBytes, bytesToBase64 } from "../daemon/base64";
import type { PipelineClient } from "../daemon/client";

function pane(leafId: string, viewId: string): PaneMeta {
  return {
    leafId, viewId, sessionId: null, workloadId: null, title: "shell", cwd: null,
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
}

function setup() {
  const registry = new TerminalRegistry({
    createTerminal: () => ({} as TerminalLike),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  useWorkbenchStore.setState({
    broadcastInput: true,
    activeTabId: "tab",
    panes: { a: pane("a", "view-a"), b: pane("b", "view-b") },
    tabs: [{
      kind: "terminal", id: "tab", title: "shell",
      root: {
        kind: "split", id: "split", axis: "row", ratio: 0.5,
        first: { kind: "leaf", id: "a", session_id: null, view_id: "view-a" },
        second: { kind: "leaf", id: "b", session_id: null, view_id: "view-b" },
      },
    }],
  });
  const controller = new SessionController({ client: {} as DaemonClient, registry, platform: "darwin" });
  const internals = controller as unknown as {
    pipelines: Map<string, unknown>;
    broadcastToSiblings(originLeafId: string, data: string): void;
    broadcastPaste(originLeafId: string, data: string): void;
  };
  const send = vi.fn(async (_data: string, _options?: unknown) => true);
  internals.pipelines.set("view-b", { sendLargeInput: send });
  return { controller, internals, send };
}

afterEach(() => {
  useWorkbenchStore.setState({ panes: {}, tabs: [], activeTabId: null, broadcastInput: false });
});

describe("broadcast mode reports", () => {
  it("does not send replay-held input to a replaced or newly added terminal", async () => {
    const { controller, internals } = setup();
    const captured = controller as unknown as { captureBroadcastToSiblings(leafId: string, data: string): () => void };
    const state = useWorkbenchStore.getState();
    const tab = state.tabs[0];
    if (tab.kind !== "terminal" || !tab.root) throw new Error("expected terminal tab");
    const meta = (id: string) => ({ ...pane(id, `view-${id}`), sessionId: `session-${id}`, workloadId: `work-${id}` });
    useWorkbenchStore.setState({
      panes: { a: meta("a"), b: meta("b"), c: meta("c") },
      tabs: [{ ...tab, root: { kind: "split", id: "outer", axis: "row", ratio: 0.5,
        first: tab.root, second: { kind: "leaf", id: "c", session_id: "session-c", view_id: "view-c" } } }],
    });
    const events: { onData?: (data: string) => void; onUserInput?: () => void } = {};
    const sent: Array<{ session: string; text: string }> = [];
    const client: PipelineClient = {
      sessionAttach: async ({ session_id }) => ({ epoch: `epoch-${session_id}`, replay_from_seq: "1", last_seq: session_id === "session-a" ? "1" : "0", cols: 80, rows: 24 }),
      sessionInput: async (params) => {
        sent.push({ session: params.session_id, text: new TextDecoder().decode(base64ToBytes(params.data_b64)) });
        return { input_id: params.input_id, accepted_bytes: 1 };
      },
      sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
      sessionAck: () => undefined,
    };
    const terminal = {
      write: (_data: Uint8Array, callback?: () => void) => callback?.(), resize: () => undefined,
      onData: (callback: (data: string) => void) => { events.onData = callback; return { dispose: () => undefined }; },
      _core: { coreService: { onUserInput: (callback: () => void) => { events.onUserInput = callback; return { dispose: () => undefined }; } } },
    };
    const makePipeline = (id: string) => new SessionPipeline({ client, sessionId: `session-${id}`, viewId: `view-${id}`, terminal, uuid: () => `input-${id}` },
      id === "a" ? { captureLocalInput: (data) => captured.captureBroadcastToSiblings("a", data) } : {});
    const b = makePipeline("b");
    const c = makePipeline("c");
    const d = makePipeline("d");
    const a = makePipeline("a");
    try {
      await b.attach(); await c.attach(); await d.attach(); await a.attach();
      internals.pipelines.set("view-b", b);
      internals.pipelines.set("view-c", c);
      internals.pipelines.set("view-d", d);
      internals.pipelines.set("view-a", a);
      events.onUserInput?.(); events.onData?.("run tests\r");
      const before = useWorkbenchStore.getState();
      const currentTab = before.tabs[0];
      if (currentTab.kind !== "terminal" || !currentTab.root) throw new Error("expected terminal tab");
      useWorkbenchStore.setState({
        panes: { ...before.panes, c: { ...meta("c"), sessionId: "replacement", workloadId: "replacement-work" }, d: meta("d") },
        tabs: [{ ...currentTab, root: { kind: "split", id: "new-outer", axis: "row", ratio: 0.5,
          first: currentTab.root, second: { kind: "leaf", id: "d", session_id: "session-d", view_id: "view-d" } } }],
      });
      a.handleOutput({ session_id: "session-a", epoch: "epoch-session-a", seq: "1", kind: "output", data_b64: bytesToBase64(new TextEncoder().encode("x")), raw_len: 1 });
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      expect(sent).toEqual([{ session: "session-a", text: "run tests\r" }, { session: "session-b", text: "run tests\r" }]);
      const pending = captured.captureBroadcastToSiblings("a", "old");
      controller.toggleBroadcast(false);
      controller.toggleBroadcast(true);
      pending();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(sent).toHaveLength(2);
    } finally {
      a.dispose(); b.dispose(); c.dispose(); d.dispose();
    }
  });

  it("does not send xterm's ANSI and DEC mode replies to another pane", async () => {
    const { internals, send } = setup();
    const terminal = new Terminal();
    const replies: string[] = [];
    terminal.onData((data) => {
      replies.push(data);
      internals.broadcastToSiblings("a", data);
    });
    try {
      await new Promise<void>((resolve) => terminal.write("\x1b[4$p\x1b[?2004$p", resolve));
      expect(replies).toEqual(["\x1b[4;2$y", "\x1b[?2004;2$y"]);
      expect(send).not.toHaveBeenCalled();

      internals.broadcastToSiblings("a", "ls");
      internals.broadcastToSiblings("a", "\x1b[A");
      expect(send.mock.calls.map((call) => call[0])).toEqual(["ls", "\x1b[A"]);
    } finally {
      terminal.dispose();
    }
  });

  it("keeps the existing paste broadcast behavior", () => {
    const { internals, send } = setup();
    const pasted = "\x1b[?2004;2$y";
    internals.broadcastPaste("a", pasted);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toBe(pasted);
  });

  it("warns when a captured sibling reconnects before delayed input is delivered", () => {
    const { controller, internals, send } = setup();
    const toast = vi.spyOn(controller, "toast");
    const captured = controller as unknown as {
      captureBroadcastToSiblings(leafId: string, data: string): () => void;
    };
    const pending = captured.captureBroadcastToSiblings("a", "run tests\r");
    const replacement = vi.fn(async () => true);
    useWorkbenchStore.setState(state => ({
      panes: {
        ...state.panes,
        b: { ...state.panes.b, sessionId: "session-reconnected", workloadId: "work-reconnected" },
      },
    }));
    internals.pipelines.set("view-b", { sendLargeInput: replacement });

    pending();

    expect(send).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));
  });

  it("ignores a late rejection after broadcast is restarted without hiding a new failure", async () => {
    const { controller, internals, send } = setup();
    const toast = vi.spyOn(controller, "toast");
    let rejectDelivery!: (ok: boolean) => void;
    const pending = new Promise<boolean>(resolve => { rejectDelivery = resolve; });
    send.mockReturnValueOnce(pending);
    internals.broadcastToSiblings("a", "old");
    controller.toggleBroadcast(false);
    controller.toggleBroadcast(true);

    rejectDelivery(false);
    await pending;
    expect.soft(toast).not.toHaveBeenCalled();
    toast.mockClear();

    send.mockResolvedValueOnce(false);
    internals.broadcastToSiblings("a", "new");
    await Promise.resolve();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));
  });

  it("warns once when delivery is rejected asynchronously and again after recovery", async () => {
    const { controller, internals, send } = setup();
    const toast = vi.spyOn(controller, "toast");
    const deliver = async (data: string) => {
      internals.broadcastToSiblings("a", data);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    send.mockResolvedValue(false);
    await deliver("one");
    await deliver("two");
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));

    send.mockResolvedValue(true);
    await deliver("recovered");
    send.mockResolvedValue(false);
    await deliver("failed-again");
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("warns once when a sibling cannot receive typed input, then warns again after recovery", () => {
    const { controller, internals, send } = setup();
    const toast = vi.spyOn(controller, "toast");
    const healthy = vi.fn(async () => true);
    const state = useWorkbenchStore.getState();
    const tab = state.tabs[0];
    if (tab.kind !== "terminal" || !tab.root) throw new Error("expected terminal tab");
    useWorkbenchStore.setState({
      panes: { ...state.panes, c: pane("c", "view-c") },
      tabs: [{ ...tab, root: { kind: "split", id: "outer", axis: "row", ratio: 0.5,
        first: tab.root, second: { kind: "leaf", id: "c", session_id: null, view_id: "view-c" } } }],
    });
    internals.pipelines.set("view-c", { sendLargeInput: healthy });
    const setReadOnly = (readOnly: boolean) => useWorkbenchStore.setState((state) => ({
      panes: { ...state.panes, b: { ...state.panes.b, readOnly } },
    }));
    setReadOnly(true);
    internals.broadcastToSiblings("a", "one");
    internals.broadcastToSiblings("a", "two");
    expect(send).not.toHaveBeenCalled();
    expect(healthy).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));

    setReadOnly(false);
    internals.broadcastToSiblings("a", "three");
    expect(send.mock.calls.map((call) => call[0])).toEqual(["three"]);
    setReadOnly(true);
    internals.broadcastToSiblings("a", "four");
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("reports a missing sibling pipeline without interrupting later delivery", () => {
    const { controller, internals, send } = setup();
    const toast = vi.spyOn(controller, "toast");
    internals.pipelines.delete("view-b");
    internals.broadcastToSiblings("a", "first");
    expect(toast).toHaveBeenCalledWith(t("terminal.input.broadcastUnavailable", { n: 1 }));
    internals.pipelines.set("view-b", { sendLargeInput: send });
    internals.broadcastToSiblings("a", "second");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toBe("second");
  });
});
