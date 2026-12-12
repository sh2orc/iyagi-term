/**
 * App half of the reserved launch wire contract
 * (crates/iyagi-termd/tests/fixtures/reserved_shell_launch_contract.json; the
 * daemon half runs it against a real daemon in atomic_shell_placement.rs).
 * Each choice, made in the real shell picker and launched by the real
 * controller and bridge client, must reach the bridge as exactly the
 * contract's params, and the daemon's recorded answer must be accepted as is.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import contract from "../../../crates/iyagi-termd/tests/fixtures/reserved_shell_launch_contract.json";
import { ControllerContext } from "../../app/controllerContext";
import type { HostSample } from "../../generated/HostSample";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { HostClientManager } from "../bridge/hostClients";
import type { IpcAdapter } from "../bridge/ipc";
import { RealDaemonClient } from "../bridge/realClient";
import { MockDaemonClient } from "../daemon/mockClient";
import { isAutoHostId } from "../hosts/HostSelect";
import { TerminalRegistry, type RegistryDom, type TerminalLike } from "./registry";
import { SessionController } from "./sessionController";
import { ShellPicker } from "./ShellPicker";

const GiB = 1024 ** 3;
const CONNECTION = "00000000-0000-4000-8000-00000000c0de";
/** The per-launch params the contract leaves open, and what the app must send there. */
const perLaunch: Record<string, (value: unknown) => boolean> = {
  request_id: (value) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value),
  cwd: (value) => typeof value === "string",
  program: (value) => typeof value === "string" && value.length > 0,
  argv: (value) => Array.isArray(value) && value.every((arg) => typeof arg === "string"),
  expected_connection_id: (value) => value === CONNECTION,
};

function registry(): TerminalRegistry {
  const terminal = (): TerminalLike => ({
    open: () => undefined, write: (_data, callback) => callback?.(), resize: () => undefined, reset: () => undefined,
    dispose: () => undefined, onData: () => ({ dispose: () => undefined }), hasSelection: () => false, getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined, loadAddon: () => undefined, element: null,
  });
  return new TerminalRegistry({ createTerminal: terminal, createDom: () => ({ className: "", parentElement: null, remove: () => undefined } satisfies RegistryDom) });
}

/** A bridge that records every RPC and answers a reserved launch with `answer`. */
function bridge(answer: unknown) {
  const rpc: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc: IpcAdapter = {
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "bridge_connect") return { daemon_id: "d", protocol: 1, connection_id: CONNECTION, data_token: "t", capabilities: {} } as T;
      if (command === "bridge_connection_status") return { control_alive: true, data_alive: true, connection_id: CONNECTION } as T;
      if (command !== "bridge_rpc") return null as T;
      const method = String(args?.method);
      rpc.push({ method, params: args?.params as Record<string, unknown> });
      if (method.startsWith("workload.launch")) return answer as T;
      throw new Error(`unexpected RPC ${method}`);
    },
    channel: () => ({}),
  };
  return { ipc, rpc };
}

it.each(contract.cases.map((entry) => [entry.choice, entry] as const))("%s reaches the bridge as the contract's request and accepts its answer", async (_choice, entry) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = useWorkbenchStore.getState();
  const answer: unknown = JSON.parse(JSON.stringify(entry.response)
    .replaceAll("<workload_id>", "w-contract").replaceAll("<session_id>", "s-contract")
    .replaceAll("<gpu_device_id>", "GPU-0").replaceAll("<mount>", "/data"));
  const { ipc, rpc } = bridge(answer);
  const real = new RealDaemonClient(ipc, () => crypto.randomUUID(), "remote");
  const { generation } = await real.transportStatus();
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = {
    disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(12 * GiB)),
    cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL",
    disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }],
  } as HostSample;
  const remote = {
    systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }),
    hostInfo: async () => ({
      os: "linux", home_dir: "/home/remote", journal_disk_mount: "/",
      arch: "required_architecture" in entry.params ? entry.params.required_architecture : "aarch64",
      reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0, active: 0, concurrency: 2, cpu_slot_capacity: 4 },
      journal_disk_placement_v1: { mount: "/", available_bytes: String(8 * GiB) },
      gpu_placement_v1: { total: 1, available: 1 },
    }),
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }],
    transportStatus: () => real.transportStatus(),
    sessionAttach: async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    workloadLaunchReservedShell: real.workloadLaunchReservedShell.bind(real),
    workloadLaunchReservedShellArch: real.workloadLaunchReservedShellArch.bind(real),
    workloadLaunchReservedShellGpu: real.workloadLaunchReservedShellGpu.bind(real),
    workloadLaunchReservedShellResources: real.workloadLaunchReservedShellResources.bind(real),
    workloadCancel: real.workloadCancel.bind(real),
  };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = {
    hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote,
    statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null, generation }],
  } as unknown as HostClientManager;
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const controller = new SessionController({ client: local, hosts, registry: registry(), platform: "darwin" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    // Wired like the workbench toolbar.
    await act(async () => root.render(
      <ControllerContext.Provider value={controller}>
        <ShellPicker platform="darwin" hosts={hosts} onNewTerminal={(...args: Parameters<SessionController["newTerminal"]>) => controller.newTerminal(...args)} />
      </ControllerContext.Provider>,
    ));
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    // A new automatic choice needs its case in the contract.
    expect([...select.options].map((option) => option.value).filter(isAutoHostId).sort()).toEqual(contract.cases.map((item) => item.choice).sort());
    await act(async () => { select.value = entry.choice; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(select.value).toBe(entry.choice);
    const { inputs } = entry;
    if (inputs) {
      const fields = [...host.querySelectorAll<HTMLInputElement>('.shell-resource-fields input[type="text"]')];
      for (const [field, value] of [[fields[0], inputs.cpu], [fields[1], inputs.memory], [fields[2], inputs.disk]] as const) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      if (inputs.gpu) await act(async () => host.querySelector<HTMLInputElement>('.shell-resource-fields input[type="checkbox"]')!.click());
    }
    await act(async () => host.querySelector<HTMLButtonElement>(".shell-picker > button.primary")!.click());
    await vi.waitFor(() => expect(Object.values(useWorkbenchStore.getState().panes)[0]?.workloadId).toBe("w-contract"), { timeout: 3_000 });

    // One launch and nothing else: a mismatch would have sent workload.cancel.
    expect(rpc.map((call) => call.method)).toEqual([entry.method]);
    const sent = { ...rpc[0].params };
    for (const [key, valid] of Object.entries(perLaunch)) {
      expect(valid(sent[key]), `${key}: ${JSON.stringify(sent[key])}`).toBe(true);
      sent[key] = (entry.params as Record<string, unknown>)[key];
    }
    expect(sent).toEqual(entry.params);
    expect(Object.values(useWorkbenchStore.getState().panes)[0]).toMatchObject({ hostId: "remote", reservedLaunchUncertain: false });
  } finally {
    act(() => root.unmount());
    controller.dispose();
    real.dispose();
    local.dispose();
    host.remove();
    useWorkbenchStore.setState({ tabs: saved.tabs, panes: saved.panes, activeTabId: saved.activeTabId, focusedLeafId: saved.focusedLeafId,
      toast: saved.toast, remoteHostSamples: saved.remoteHostSamples, remoteHostSampleReceivedAt: saved.remoteHostSampleReceivedAt });
    vi.unstubAllGlobals();
  }
});
