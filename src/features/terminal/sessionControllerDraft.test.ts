import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import type { DaemonClient } from "../daemon/client";
import type { InputParams } from "../../generated/InputParams";
import { base64ToBytes } from "../daemon/base64";
import { useWorkbenchStore } from "../../store/workbenchStore";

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

describe("SessionController summary draft insertion", () => {
  afterEach(() => useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [] }));

  it("takes control when needed and inserts without a trailing Enter or broadcast", async () => {
    const inputs: InputParams[] = [];
    const client = {
      workloadLaunch: async () => ({ workload_id: "workload", session_id: "session", state: "RUNNING" as const,
        effective_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe" as const }, missing_capabilities: [] }),
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionInput: async (params: InputParams) => { inputs.push(params); return { input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length }; },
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

    expect(await controller.insertDraft(pane.leafId, "echo safe\r\n")).toBe(true);
    await flush();
    expect(client.sessionTakeControl).toHaveBeenCalledWith(expect.objectContaining({ expected_owner: "other-view" }));
    expect(inputs).toHaveLength(1);
    expect(new TextDecoder().decode(base64ToBytes(inputs[0].data_b64))).toBe("echo safe");
    controller.scheduleDispose();
  });
});
