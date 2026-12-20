import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import type { DaemonClient } from "../daemon/client";
import type { InputParams } from "../../generated/InputParams";
import { base64ToBytes } from "../daemon/base64";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useAutomationStore } from "../automation/automationStore";
import { useDraftStore } from "../summary/draftStore";
import { t } from "../../i18n";
import type { SummaryDraftSendParams } from "../../generated/SummaryDraftSendParams";

function terminalLike(): TerminalLike {
  return {
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined,
    reset: () => undefined, dispose: () => undefined, onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined, element: null,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

it("알림에서 요청한 초안 재생성은 응답 시점에도 같은 연결일 때만 목록을 갱신한다", async () => {
  const before = useAutomationStore.getState();
  const automationList = vi.fn(async () => ({ rules: [], history: [] }));
  const automationUpdate = vi.fn().mockResolvedValue({});
  const client = { automationList, automationUpdate } as unknown as DaemonClient;
  const registry = new TerminalRegistry({
    createTerminal: terminalLike,
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined }),
  });
  const controller = new SessionController({ client, registry, platform: "linux" });
  try {
    await before.refresh(client);
    automationList.mockClear();
    await controller.regenerateAutomationDraft("r", "s");
    expect(automationList).toHaveBeenCalledTimes(1);

    let finish!: () => void;
    automationUpdate.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const pending = controller.regenerateAutomationDraft("r", "s");
    const latest = { rule_id: "r", change: "paused" as const, at_ms: 2, reason_code: "cli-draft", text: "latest" };
    await before.refresh({ automationList: async () => ({ rules: [], history: [latest] }) });
    finish();
    await pending;
    expect(useAutomationStore.getState().history).toEqual([latest]);
    expect(automationList).toHaveBeenCalledTimes(1);
  } finally {
    controller.dispose();
    useAutomationStore.setState(before);
  }
});

describe("SessionController summary draft insertion", () => {
  afterEach(() => useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [] }));

  it("stages without PTY input and sends a reviewed draft only through the guarded RPC", async () => {
    const inputs: InputParams[] = [];
    const client = {
      workloadLaunch: async () => ({ workload_id: "workload", session_id: "session", state: "RUNNING" as const,
        effective_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe" as const }, missing_capabilities: [] }),
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: async (params: InputParams) => { inputs.push(params); return { input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length }; },
      summaryDraftSend: vi.fn(async (params: SummaryDraftSendParams) => ({ input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length, queued: false })),
      sessionTakeControl: async () => ({ epoch: "epoch-2", owner_view_id: "" }),
      sessionAck: () => undefined,
      sessionUnsubscribe: vi.fn(), sessionDetach: vi.fn(async () => ({ detached: true as const })),
    } as unknown as DaemonClient;
    client.sessionTakeControl = vi.fn(async (params) => ({
      epoch: "epoch-2", owner_view_id: (params as { view_id: string }).view_id,
    })) as DaemonClient["sessionTakeControl"];
    const registry = new TerminalRegistry({
      createTerminal: () => terminalLike(),
      createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
    });
    const controller = new SessionController({ client, registry, platform: "linux", config: { home: "/tmp" } });
    controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" });
    await flush();
    const pane = Object.values(useWorkbenchStore.getState().panes)[0];
    expect(pane.phase).toBe("live");
    useWorkbenchStore.setState((state) => ({ panes: { ...state.panes, [pane.leafId]: { ...pane, ownerViewId: "other-view" } } }));

    expect(await controller.insertDraft(pane.leafId, "echo safe\r\nnext\tvalue\n")).toBe(true);
    await flush();
    expect(inputs).toHaveLength(0);
    expect(client.sessionTakeControl).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts.session).toBe("echo safe\r\nnext\tvalue\n");
    // Another device owns input: refused here, without an RPC or taking control.
    await expect(controller.sendDraft(pane.leafId, "echo safe\r\nnext\tvalue\n", () => true, "1")).rejects.toThrow(t("summary.sendNotOwner"));
    await flush();
    expect(client.summaryDraftSend).not.toHaveBeenCalled();
    expect(client.sessionTakeControl).not.toHaveBeenCalled();
    expect(inputs).toHaveLength(0);

    // This view owns input: one guarded draft RPC, never session.input. The
    // reviewed seq is capped at what this view has shown (nothing yet).
    useWorkbenchStore.setState((state) => ({ panes: { ...state.panes, [pane.leafId]: { ...pane, ownerViewId: pane.viewId } } }));
    const oneReviewedWrite = controller.draftInputGuard(pane.viewId, 1);
    expect(oneReviewedWrite()).toBe(false);
    await controller.sendDraft(pane.leafId, "echo safe\r\nnext\tvalue\n", () => true, "1");
    expect(oneReviewedWrite()).toBe(true);
    expect(client.summaryDraftSend).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(client.summaryDraftSend!).mock.calls[0][0];
    expect(sent).toMatchObject({ session_id: "session", epoch: "epoch", expected_output_seq: "0" });
    expect(new TextDecoder().decode(base64ToBytes(sent.data_b64))).toBe("echo safe next value\r");
    expect(inputs).toHaveLength(0);

    // A review that went stale before the send leaves the PTY untouched.
    await expect(controller.sendDraft(pane.leafId, "late", () => false, "1")).rejects.toThrow(t("summary.stale"));
    expect(client.summaryDraftSend).toHaveBeenCalledTimes(1);
    const sameInput = controller.draftInputGuard(pane.viewId);
    expect(sameInput()).toBe(true);
    controller.pasteText("x", pane.leafId);
    await flush();
    expect(inputs).toHaveLength(1);
    expect(sameInput()).toBe(false);
    expect(oneReviewedWrite()).toBe(false);
    await expect(controller.sendDraft(pane.leafId, "late", sameInput, "1")).rejects.toThrow(t("summary.stale"));
    expect(client.summaryDraftSend).toHaveBeenCalledTimes(1);
    controller.scheduleDispose();
  });
});
