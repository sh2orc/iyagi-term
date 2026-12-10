import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionController } from "./sessionController";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import type { DaemonClient } from "../daemon/client";
import type { HostClientManager } from "../bridge/hostClients";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import { useWorkbenchStore } from "../../store/workbenchStore";

function terminalLike(): TerminalLike {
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

function registry(): TerminalRegistry {
  return new TerminalRegistry({
    createTerminal: () => terminalLike(),
    createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom),
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe("SessionController multi-host routing", () => {
  afterEach(() => {
    useWorkbenchStore.setState({ tabs: [], panes: {}, activeTabId: null, focusedLeafId: null, workloads: [], queue: [] });
  });

  it("launches and attaches a remote pane only through that host client", async () => {
    const localLaunch = vi.fn();
    const local = { workloadLaunch: localLaunch } as unknown as DaemonClient;
    const remoteLaunch = vi.fn(async (_request: LaunchRequest) => ({
      workload_id: "workload-remote", session_id: "session-remote", state: "RUNNING" as const,
      effective_policy: { reservation_bytes: "1", cpu_slots: 1, enforcement: "observe" as const },
      missing_capabilities: [],
    }));
    const remoteAttach = vi.fn(async () => ({ epoch: "epoch-remote", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }));
    const remote = {
      hostInfo: async () => ({ host_name: "linux", os: "linux", arch: "x86_64", home_dir: "/home/ec2", daemon_build: "test" }),
      workloadLaunch: remoteLaunch,
      sessionAttach: remoteAttach,
      sessionUnsubscribe: vi.fn(),
      sessionDetach: vi.fn(async () => ({ detached: true as const })),
      sessionAck: vi.fn(),
    } as unknown as DaemonClient;
    const hosts = {
      get: (hostId: string) => {
        if (hostId !== "remote") throw new Error("unknown host");
        return remote;
      },
    } as HostClientManager;
    const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin", uuid: () => crypto.randomUUID() });

    expect(controller.newTerminal({ program: "/bin/sh", argv: [], label: "sh" }, "remote")).toBe(true);
    await flush();
    expect(localLaunch).not.toHaveBeenCalled();
    expect(remoteLaunch).toHaveBeenCalledTimes(1);
    expect(remoteLaunch.mock.calls[0][0]).toMatchObject({ cwd: "/home/ec2", executor: { kind: "local" } });
    expect(remoteAttach).toHaveBeenCalledWith(expect.objectContaining({ session_id: "session-remote" }));
    const pane = Object.values(useWorkbenchStore.getState().panes)[0];
    expect(pane).toMatchObject({ hostId: "remote", sessionId: "session-remote", phase: "live" });
    controller.scheduleDispose();
  });
});
