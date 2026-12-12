import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { HostSample } from "../../generated/HostSample";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { HostClientManager } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { AUTO_HOST_ID } from "../hosts/HostSelect";
import { TerminalRegistry } from "./registry";
import { SessionController } from "./sessionController";
import { ShellPicker } from "./ShellPicker";
import { makeLeaf, MAX_PANES_PER_TAB, type SplitNode } from "./splitTree";

vi.mock("../hosts/HostSelect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hosts/HostSelect")>();
  return {
    ...actual,
    HostSelect: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
      <select className="host-select" value={value} onChange={event => onChange(event.target.value)}>
        <option value="local">local</option><option value={actual.AUTO_HOST_ID}>auto</option>
      </select>
    ),
  };
});

it("keeps the tab limit message when automatic placement cannot create a pane", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = useWorkbenchStore.getState();
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const GiB = 1024 ** 3;
  const sample = {
    disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)),
    cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL",
    disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }],
  } as HostSample;
  let tree: SplitNode = makeLeaf("pane-0", "view-0");
  const panes: Record<string, PaneMeta> = {};
  for (let index = 0; index < MAX_PANES_PER_TAB; index += 1) {
    const leafId = `pane-${index}`;
    panes[leafId] = { leafId, viewId: `view-${index}`, hostId: "local", sessionId: null, workloadId: null,
      title: "shell", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false };
    if (index > 0) tree = { kind: "split", id: `split-${index}`, axis: "row", ratio: 0.5, first: tree, second: makeLeaf(leafId, `view-${index}`) };
  }
  const tab = { kind: "terminal" as const, id: "tab", title: "tab", root: tree };
  const remote = {
    systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }),
    hostInfo: async () => ({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }),
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }],
  };
  const hosts = {
    hosts: () => [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }],
    subscribe: () => () => {}, get: () => remote,
    statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }],
  } as unknown as HostClientManager;
  const registry = new TerminalRegistry({ createTerminal: () => { throw new Error("must not create a terminal"); } });
  const controller = new SessionController({ client: {} as DaemonClient, registry, hosts, platform: "darwin" });
  const onNewTerminal = vi.fn((...args: Parameters<SessionController["newTerminal"]>) => controller.newTerminal(...args));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  useWorkbenchStore.setState({ tabs: [tab], panes, activeTabId: "tab", focusedLeafId: "pane-0", toast: null,
    remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => { root.render(<ControllerContext.Provider value={controller}><ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} /></ControllerContext.Provider>); });
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    await act(async () => { select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const button = host.querySelector<HTMLButtonElement>(".shell-picker > button.primary")!;
    await act(async () => { button.click(); });
    expect(onNewTerminal).toHaveBeenCalledOnce();
    expect(onNewTerminal.mock.results[0].value).toBe(false);
    const state = useWorkbenchStore.getState();
    expect(state.tabs).toEqual([tab]);
    expect(state.panes).toEqual(panes);
    expect(state.toast).toBe(t("monitor.pane.limit", { count: MAX_PANES_PER_TAB }));
    expect(host.querySelector('[role="status"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    controller.dispose();
    useWorkbenchStore.setState({ tabs: saved.tabs, panes: saved.panes, activeTabId: saved.activeTabId, focusedLeafId: saved.focusedLeafId,
      toast: saved.toast, remoteHostSamples: saved.remoteHostSamples, remoteHostSampleReceivedAt: saved.remoteHostSampleReceivedAt });
    host.remove();
    vi.unstubAllGlobals();
  }
});
