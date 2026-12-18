import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { mockSystemProbe } from "../bridge/systemProbe";
import { makeLeaf } from "./splitTree";
import type { SessionController } from "./sessionController";
import { ShellPicker } from "./ShellPicker";
import { detectShellProfiles, setShellProbe } from "./shellDeps";
import { customProfile, type DetectedShell } from "./shellProfiles";
import { HostClientManager } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import type { HostSample } from "../../generated/HostSample";
import { AUTO_HOST_ID, AUTO_TWO_CPU_HOST_ID, AUTO_GPU_HOST_ID, AUTO_FOUR_GIB_HOST_ID, AUTO_JOURNAL_GIB_HOST_ID, AUTO_CUSTOM_HOST_ID } from "../hosts/HostSelect";

let host: HTMLDivElement;
let root: Root;
const onNewTerminal = vi.fn();
const shell = customProfile("작업 셸", "/opt/old/shell", ["--old"]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  onNewTerminal.mockClear();
  useShellProfileStore.setState({ custom: [shell], defaultProfileId: shell.id });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setShellProbe(null);
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  vi.unstubAllGlobals();
});

function mount() {
  return act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={onNewTerminal} />));
}

function button(selector: string) {
  return host.querySelector<HTMLButtonElement>(selector)!;
}

it("메뉴를 열어 둔 채 기본 셸을 삭제하고 같은 이름으로 다시 등록하면 새 실행 파일과 인자를 사용한다", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] });
  await mount();
  act(() => button(".shell-picker-toggle").click());
  const settings = useShellProfileStore.getState();
  act(() => settings.removeCustom(shell.id));
  expect(host.querySelectorAll(".shell-picker-start")).toHaveLength(1);
  act(() => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenLastCalledWith({ program: "/bin/bash", argv: ["-l", "-i"], label: "bash" }, "local");

  const updated = customProfile(shell.label, "/opt/new/shell", ["--config", "work profile"]);
  act(() => { settings.addCustom(updated); });
  act(() => button(".shell-picker-toggle").click());
  const choices = [...host.querySelectorAll<HTMLButtonElement>(".shell-picker-start")];
  expect(choices.map(choice => choice.querySelector(".shell-picker-label")?.textContent)).toEqual(["bash", shell.label]);
  const row = choices[1].closest(".shell-picker-item")!;
  act(() => row.querySelector<HTMLButtonElement>(".shell-picker-setdefault")!.click());
  act(() => choices[1].click());
  act(() => button(".shell-picker > button").click());
  const expected = { program: updated.program, argv: updated.argv, label: updated.label };
  expect(onNewTerminal.mock.calls.slice(1)).toEqual([[expected, "local"], [expected, "local"]]);
});

it("로컬 셸 탐지 중에는 빈 목록 안내 대신 진행 상태를 표시하고 탐지된 셸로 한 번만 시작한다", async () => {
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  let finish!: (shells: DetectedShell[]) => void;
  setShellProbe({ ...mockSystemProbe(), listShells: () => new Promise<DetectedShell[]>(resolve => { finish = resolve; }) });
  await mount();
  act(() => button(".shell-picker-toggle").click());
  const menu = host.querySelector(".shell-picker-menu")!;
  expect(menu.textContent).not.toContain(t("terminal.noneDetected"));
  expect(menu.querySelector('[role="status"]')?.textContent).toBe(t("terminal.localShellListLoading"));
  expect(button(".shell-picker > button").disabled).toBe(true);
  await act(async () => finish([{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }]));
  expect(menu.querySelector('[role="status"]')).toBeNull();
  expect(button(".shell-picker > button").disabled).toBe(false);
  expect(onNewTerminal).not.toHaveBeenCalled();
  act(() => button(".shell-picker-start").click());
  expect(onNewTerminal).toHaveBeenCalledTimes(1);
  expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "local");
});

it("내장 셸 탐지가 늦게 끝나도 그사이 추가하거나 삭제한 사용자 셸을 현재 설정대로 표시한다", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const listShells = vi.fn(() => new Promise<DetectedShell[]>(resolve => { finish = resolve; }));
  setShellProbe({ ...mockSystemProbe(), listShells });
  const startup = detectShellProfiles("darwin");
  await mount();
  expect(listShells).toHaveBeenCalledTimes(1);
  const added = customProfile("새 셸", "/opt/tools/nu", []);
  const settings = useShellProfileStore.getState();
  act(() => {
    settings.removeCustom(shell.id);
    settings.addCustom(added);
  });
  expect(button(".shell-picker > button").disabled).toBe(true);
  act(() => settings.setDefault(added.id));
  expect(button(".shell-picker > button").disabled).toBe(false);
  act(() => button(".shell-picker-toggle").click());
  expect(button(".shell-picker-start").disabled).toBe(false);
  expect(host.querySelector(".shell-picker-label")?.textContent).toBe(added.label);
  await act(async () => finish([{ program: "/bin/zsh", kind: "unix", distro: null }]));
  expect((await startup).map(profile => profile.program)).toEqual(["/bin/zsh"]);
  expect([...host.querySelectorAll(".shell-picker-label")].map(el => el.textContent)).toEqual(["zsh", added.label]);
  expect(listShells).toHaveBeenCalledTimes(1);
  act(() => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith({ program: added.program, argv: [], label: added.label }, "local");
});

it("원격 창에 초점이 있어도 로컬을 선택하면 기본 버튼과 셸 목록 모두 로컬에서 시작한다", async () => {
  const { panes, focusedLeafId } = useWorkbenchStore.getState();
  const descriptors = [{ host_id: "remote", name: "remote", control_alive: true, data_alive: true }];
  const remote = { hostInfo: async () => ({ os: "linux" }), hostListShells: async () => [] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({
    focusedLeafId: "r",
    panes: { r: { leafId: "r", viewId: "v", hostId: "remote", sessionId: "s", workloadId: null,
      title: "remote", cwd: null, phase: "live", error: null, usage: null, flowBlocked: false } },
  });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    expect(select.value).toBe("remote");
    await act(async () => {
      select.value = "local";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => button(".shell-picker > button").click());
    act(() => button(".shell-picker-toggle").click());
    act(() => button(".shell-picker-start").click());
    expect(onNewTerminal.mock.calls).toEqual([
      [expect.objectContaining({ program: shell.program }), "local"],
      [expect.objectContaining({ program: "/bin/zsh" }), "local"],
    ]);
  } finally {
    await act(async () => { useWorkbenchStore.setState({ panes, focusedLeafId }); });
  }
});

it("방향키로 연 원격 메뉴는 조회가 끝나면 요청한 마지막 셸로 이동한다", async () => {
  let finish!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>(resolve => { finish = resolve; });
  const remote = { hostInfo: async () => ({ os: "linux" }), hostListShells: () => pending };
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1" }];
  const hosts = {
    hosts: () => descriptors, get: () => remote, subscribe: () => () => {},
  } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
  const select = host.querySelector<HTMLSelectElement>(".host-select")!;
  await act(async () => {
    select.value = "remote";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const toggle = button(".shell-picker-toggle");
  toggle.focus();
  act(() => { toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(host.querySelector(".shell-picker-menu [role=status]")?.textContent).toBe(t("terminal.shellListLoading"));
  expect(document.activeElement).toBe(toggle);
  await act(async () => finish([
    { program: "/bin/bash", kind: "unix", distro: null },
    { program: "/bin/zsh", kind: "unix", distro: null },
  ]));
  const items = host.querySelectorAll(".shell-picker-start");
  expect(items).toHaveLength(2);
  expect(document.activeElement).toBe(items[1]);
  expect(onNewTerminal).not.toHaveBeenCalled();
});

it("원격 셸 목록 조회 실패를 빈 목록과 구분하고 같은 호스트에서 다시 조회한다", async () => {
  const hostListShells = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }]);
  const remote = { hostInfo: async () => ({ os: "linux" }), hostListShells };
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1" }];
  const hosts = {
    hosts: () => descriptors,
    get: () => remote,
    subscribe: () => () => {},
  } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
  const select = host.querySelector<HTMLSelectElement>(".host-select")!;
  await act(async () => {
    select.value = "remote";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => button(".shell-picker-toggle").click());
  const menu = host.querySelector(".shell-picker-menu")!;
  expect(menu.textContent).not.toContain(t("terminal.noneDetected"));
  expect(menu.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.shellListFailed"));
  expect(button(".shell-picker > button").disabled).toBe(true);
  const retry = button(".shell-picker-menu button");
  expect(retry.textContent).toBe(t("terminal.retryShellList"));
  act(() => retry.click());
  expect(menu.querySelector('[role="status"]')?.textContent).toBe(t("terminal.shellListLoading"));
  await act(async () => {});
  expect(hostListShells).toHaveBeenCalledTimes(2);
  expect(select.value).toBe("remote");
  expect(menu.querySelector('[role="alert"]')).toBeNull();
  expect(button(".shell-picker-start").title).toContain("/bin/bash");
  expect(button(".shell-picker > button").disabled).toBe(false);
  expect(onNewTerminal).not.toHaveBeenCalled();
});

it("선택한 원격 호스트가 사라지면 실행을 막고 같은 ID로 재등록하면 새 연결의 셸만 실행한다", async () => {
  const descriptor = { host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1" };
  const client = (program: string) => ({
    hostInfo: async () => ({ os: "linux" }),
    hostListShells: async () => [{ program, kind: "unix", distro: null, isDefault: true }],
  });
  let remote = client("/bin/bash");
  let descriptors = [descriptor];
  const listeners = new Set<() => void>();
  const hosts = {
    hosts: () => descriptors,
    get: () => remote,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
  const select = host.querySelector<HTMLSelectElement>(".host-select")!;
  const launch = button(".shell-picker > button");
  await act(async () => {
    select.value = "remote";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(launch.disabled).toBe(false);
  act(() => button(".shell-picker-toggle").click());
  expect(button(".shell-picker-start").title).toContain("/bin/bash");
  await act(async () => {
    descriptors = [];
    listeners.forEach(listener => listener());
  });
  expect(launch.disabled).toBe(true);
  expect(select.value).toBe("remote");
  expect(select.selectedOptions[0].textContent).toContain(t("hosts.notConnected"));
  expect(button(".shell-picker-toggle").disabled).toBe(true);
  expect(host.querySelector(".shell-picker-menu")).toBeNull();
  act(() => launch.click());
  expect(onNewTerminal).not.toHaveBeenCalled();
  await act(async () => {
    remote = client("/bin/zsh");
    descriptors = [descriptor];
    listeners.forEach(listener => listener());
  });
  expect(select.value).toBe("remote");
  act(() => launch.click());
  expect(onNewTerminal.mock.calls).toEqual([[expect.objectContaining({ program: "/bin/zsh" }), "remote"]]);
});

it.each(["loaded", "open menu", "pending"])("refreshes %s shells when re-registration reuses the remote client", async state => {
  const descriptor = { host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1" };
  const shells = (program: string) => [{ program, kind: "unix", distro: null, isDefault: true }];
  let finishOld!: () => void;
  let finishNew!: () => void;
  const old = new Promise(resolve => { finishOld = () => resolve(shells("/bin/bash")); });
  const fresh = new Promise(resolve => { finishNew = () => resolve(shells("/bin/zsh")); });
  if (state !== "pending") finishOld();
  const hostListShells = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh);
  const hostInfo = vi.fn()
    .mockReturnValueOnce(old.then(() => ({ os: "linux" })))
    .mockResolvedValue({ os: "linux" });
  const remote = { hostInfo, hostListShells } as unknown as DaemonClient;
  const hosts = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string) => (command === "hosts_list" ? [descriptor] : descriptor) as T,
    channel: () => { throw new Error("unused"); },
  }, () => remote);
  try {
    await hosts.ready;
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const launch = button(".shell-picker > button");
    expect(launch.disabled).toBe(state === "pending");
    if (state === "open menu") act(() => button(".shell-picker-toggle").click());
    const previous = state === "open menu" ? button(".shell-picker-start") : launch;
    await act(async () => {
      await hosts.add({ ...descriptor, pairing_code: "code" });
      // 등록은 바뀌었지만 화면에는 이전 셸 실행 버튼이 남아 있다.
      previous.click();
    });
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(hosts.get("remote")).toBe(remote);
    expect(launch.disabled).toBe(true);
    expect(hostListShells).toHaveBeenCalledTimes(2);
    expect(hostInfo).toHaveBeenCalledTimes(2);
    await act(async () => finishNew());
    expect(launch.disabled).toBe(false);
    await act(async () => finishOld());
    act(() => launch.click());
    expect(onNewTerminal.mock.calls).toEqual([[expect.objectContaining({ program: "/bin/zsh" }), "remote"]]);
  } finally {
    finishOld();
    finishNew();
    hosts.dispose();
  }
});

it("uses the selected remote host's shells and keeps that host when opening the menu", async () => {
  useWorkbenchStore.setState({ focusedLeafId: null });
  const remote = {
    hostInfo: async () => ({ os: "windows", home_dir: "C:\\Users\\remote" }),
    hostListShells: async () => [{ program: "D:\\Tools\\pwsh.exe", kind: "pwsh", distro: null, isDefault: true }],
  };
  const descriptors = [{ host_id: "remote", name: "Remote Windows", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = {
    get: () => remote,
    hosts: () => descriptors,
    subscribe: () => () => undefined,
  } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    select.value = "remote";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => button(".shell-picker-toggle").click());
  expect(host.querySelector<HTMLSelectElement>(".host-select")!.value).toBe("remote");
  expect([...host.querySelectorAll(".shell-picker-label")].map((label) => label.textContent)).not.toContain(shell.label);
  act(() => button(".shell-picker-start").click());
  expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "D:\\Tools\\pwsh.exe", argv: ["-NoLogo"] }), "remote");
});

it("places an opted-in new shell on the eligible remote host using its own shell", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample);
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: vi.fn(async () => ({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } })), hostListShells: vi.fn(async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }]) };
  const statuses = vi.fn(async () => [
    { hostId: "local", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null },
    { hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null },
  ]);
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, host: sample(7), localHostSampleReceivedAt: Date.now(), remoteHostSamples: { remote: sample(1) }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(statuses).toHaveBeenCalledTimes(2);
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("remote");
  } finally {
    useWorkbenchStore.setState({ host: null, localHostSampleReceivedAt: null, remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("waits for a terminated shell's retained ledger reservation to be released", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(12 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  let held = true;
  const remote = {
    systemSnapshot: async () => ({ workloads: [{ workload_id: "shell", mode: "shell", state: "SUCCEEDED", reservation_bytes: String(7 * GiB), cpu_slots: 4 }], queue: [], reconciliation_required: false }),
    hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: held ? String(7 * GiB) : "0", cpu_slots: held ? 4 : 0 } }),
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }],
  };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    held = false;
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("places a combined CPU, memory, GPU and journal request only when every resource fits", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(12 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  let gpu = 1;
  let disk = GiB;
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, gpu_placement_v1: { total: 1, available: gpu }, journal_disk_placement_v1: { mount: "/", available_bytes: String(disk) } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    const combination = "__auto_gpu_cpu_memory_journal_v1__";
    expect([...select.options].some((option) => option.value === combination)).toBe(true);
    await act(async () => { select.value = combination; select.dispatchEvent(new Event("change", { bubbles: true })); });
    gpu = 0;
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    gpu = 1;
    disk = GiB - 1;
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    disk = GiB;
    await act(async () => useWorkbenchStore.setState({ remoteHostSamples: { remote: { ...sample, cpu_cores_used: metric(7) } } }));
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    await act(async () => useWorkbenchStore.setState({ remoteHostSamples: { remote: { ...sample, physical_available_bytes: metric(String(5 * GiB)) } } }));
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    await act(async () => useWorkbenchStore.setState({ remoteHostSamples: { remote: sample } }));
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, 2, true, 4 * GiB, GiB);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each([
  ["1.0000000000000001", 1024 ** 3 + 1],
  ["1.5", 3 * 1024 ** 3 / 2],
  ["0.0000000001", 1],
  ["0.000000000931322574615478515625", 1],
  ["0.000000000931322574615478515626", 2],
] as const)("rounds memory and disk GiB requests up exactly: %s", async (input, expectedBytes) => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(12 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }),
    hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, journal_disk_placement_v1: { mount: "/", available_bytes: String(5 * GiB) } }),
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_CUSTOM_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const fields = [...host.querySelectorAll<HTMLInputElement>('.shell-resource-fields input[type="text"]')];
    for (const field of [fields[1], fields[2]]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, input);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, 1, undefined, expectedBytes, expectedBytes);
    if (input === "1.5") {
      onNewTerminal.mockClear();
      for (const field of [fields[1], fields[2]]) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "1." + "0".repeat(127));
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => button(".shell-picker > button").click());
        expect(onNewTerminal).not.toHaveBeenCalled();
        expect(host.querySelector('[role="status"]')?.textContent).toContain(t("hosts.resourceInvalid"));
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, input);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
    }
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("allows custom resource combinations and explains unavailable or insufficient resources", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(12 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  let gpu: { total: number; available: number } | undefined;
  let disk: { mount: string; available_bytes: string } | undefined;
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, gpu_placement_v1: gpu, journal_disk_placement_v1: disk }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_CUSTOM_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const fields = [...host.querySelectorAll<HTMLInputElement>('.shell-resource-fields input[type="text"]')];
    expect(fields).toHaveLength(3);
    const change = async (field: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await change(fields[0], "3");
    await change(fields[1], "3.5");
    await change(fields[2], "1.25");
    await act(async () => host.querySelector<HTMLInputElement>('.shell-resource-fields input[type="checkbox"]')!.click());
    const start = () => act(async () => button(".shell-picker > button").click());
    const notice = () => host.querySelector('[role="status"]')?.textContent;
    await start();
    expect(notice()).toContain(t("hosts.reasonGpuUnknown"));
    gpu = { total: 1, available: 0 };
    await start();
    expect(notice()).toContain(t("hosts.reasonGpuFull"));
    gpu = { total: 1, available: 1 };
    await start();
    expect(notice()).toContain(t("hosts.reasonDiskUnknown"));
    disk = { mount: "/", available_bytes: String(GiB) };
    await start();
    expect(notice()).toContain(t("hosts.reasonDiskFull"));
    expect(onNewTerminal).not.toHaveBeenCalled();
    disk = { mount: "/", available_bytes: String(2 * GiB) };
    await start();
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, 3, true, 3.5 * GiB, 1.25 * GiB);
    onNewTerminal.mockClear();
    await change(fields[2], "not-a-number");
    const settings = host.querySelector<HTMLDetailsElement>(".shell-resource-settings")!;
    settings.open = false;
    button(".shell-picker > button").focus();
    await start();
    expect(notice()).toContain(t("hosts.resourceInvalid"));
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(settings.open).toBe(true);
    expect(document.activeElement).toBe(fields[2]);
    expect(fields.map(field => field.value)).toEqual(["3", "3.5", "not-a-number"]);
    await change(fields[2], "1.25");
    await start();
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("routes a GPU requirement only to a host advertising available GPU reservations", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  let available = 1;
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, gpu_placement_v1: { total: 1, available } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_GPU_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, undefined, true);
    onNewTerminal.mockClear();
    available = 0;
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("places a two-slot shell only on a host with enough CPU headroom", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(6.5), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_TWO_CPU_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    useWorkbenchStore.setState({ remoteHostSamples: { remote: { ...sample, cpu_cores_used: metric(6) } } });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, 2);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["preset", "non-enumerable requirement"])("uses the requested memory for host selection and the reserved launch (%s)", async source => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (available: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(available * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample);
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample(5) }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    const requirements = source === "preset" ? undefined :
      Object.defineProperty({}, "memoryBytes", { value: 4 * 1024 ** 3, enumerable: false });
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={requirements} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = source === "preset" ? AUTO_FOUR_GIB_HOST_ID : AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    useWorkbenchStore.setState({ remoteHostSamples: { remote: sample(12) }, remoteHostSampleReceivedAt: { remote: Date.now() } });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, undefined, undefined, 4 * 1024 ** 3);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("uses journal disk reservation capacity for selection and execution", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  let available = 0;
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, journal_disk_placement_v1: { mount: "/", available_bytes: String(available) } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_JOURNAL_GIB_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    available = 1024 ** 3;
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, undefined, undefined, undefined, 1024 ** 3);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("does not launch or fall back when all placement samples are stale", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL" } as HostSample;
  const descriptors: never[] = [];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses: async () => [{ hostId: "local", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, host: sample, localHostSampleReceivedAt: Date.now() - 11_000 });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ host: null, localHostSampleReceivedAt: null });
  }
});

it("does not guess the journal disk for an older daemon", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote" }) };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("cancels pending automatic placement when the user changes the selection", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  let finish!: (info: { os: string; home_dir: string; journal_disk_mount?: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number } }) => void;
  const hostInfo = vi.fn(() => new Promise<{ os: string; home_dir: string; journal_disk_mount?: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number } }>((resolve) => { finish = resolve; })).mockResolvedValueOnce({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } });
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(hostInfo).toHaveBeenCalledTimes(2);
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "local";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button(".shell-picker > button").disabled).toBe(false);
    await act(async () => finish({ os: "linux", home_dir: "/home/remote" }));
    expect(onNewTerminal).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["hostInfo", "snapshot"] as const)("skips a host with a stalled %s probe without duplicating it", async (stalledMethod) => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let release!: () => void;
  let recovered = false;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const slow = {
    hostInfo: vi.fn(async () => { if (stalledMethod === "hostInfo" && !recovered) await pending; return info; }),
    systemSnapshot: vi.fn(async () => { if (stalledMethod === "snapshot" && !recovered) await pending; return snapshot; }),
    hostListShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null, isDefault: true }],
  };
  const healthy = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const ids = ["slow", "healthy"] as const;
  const descriptors = ids.map((id) => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const statuses = ids.map((hostId) => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: (id: string) => id === "slow" ? slow : healthy, statuses: async () => statuses } as unknown as HostClientManager;
  vi.useFakeTimers();
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { slow: sample(0), healthy: sample(1) }, remoteHostSampleReceivedAt: { slow: Date.now(), healthy: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "healthy", true);
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(2);
    expect(stalledMethod === "hostInfo" ? slow.hostInfo : slow.systemSnapshot).toHaveBeenCalledTimes(1);
    recovered = true;
    await act(async () => { release(); await Promise.resolve(); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(3);
    expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/zsh" }), "slow", true);
  } finally {
    vi.useRealTimers();
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("skips failed local shell discovery and retries locally after recovery", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  const listShells = vi.fn().mockRejectedValueOnce(new Error("shell discovery unavailable"))
    .mockResolvedValue([{ program: "/bin/zsh", kind: "unix", distro: null, isDefault: true }]);
  setShellProbe({ ...mockSystemProbe(), listShells });
  const remote = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const statuses = ["local", "remote"].map((hostId) => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => statuses } as unknown as HostClientManager;
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  useWorkbenchStore.setState({ focusedLeafId: null, host: sample(0), localHostSampleReceivedAt: Date.now(), remoteHostSamples: { remote: sample(1) }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
    expect(listShells).toHaveBeenCalledTimes(1);
    await act(async () => button(".shell-picker > button").click());
    expect(listShells).toHaveBeenCalledTimes(2);
    expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/zsh" }), "local", true);
  } finally {
    useWorkbenchStore.setState({ host: null, localHostSampleReceivedAt: null, remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("skips stalled local shell discovery and retries locally after recovery", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let release!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { release = resolve; });
  const listShells = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([{ program: "/bin/zsh", kind: "unix", distro: null, isDefault: true }]);
  setShellProbe({ ...mockSystemProbe(), listShells });
  const remote = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const ids = ["local", "remote"] as const;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const statuses = ids.map((hostId) => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => statuses } as unknown as HostClientManager;
  vi.useFakeTimers();
  useShellProfileStore.setState({ custom: [], defaultProfileId: null });
  useWorkbenchStore.setState({ focusedLeafId: null, host: sample(0), localHostSampleReceivedAt: Date.now(), remoteHostSamples: { remote: sample(1) }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(2);
    expect(listShells).toHaveBeenCalledTimes(1);
    await act(async () => { release([{ program: "/bin/old", kind: "unix", distro: null }]); await Promise.resolve(); });
    await act(async () => button(".shell-picker > button").click());
    expect(listShells).toHaveBeenCalledTimes(2);
    expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/zsh" }), "local", true);
  } finally {
    vi.useRealTimers();
    useWorkbenchStore.setState({ host: null, localHostSampleReceivedAt: null, remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("skips a host with stalled shell discovery and avoids duplicating the pending call", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let release!: () => void;
  let recovered = false;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const slow = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: vi.fn(async () => { if (!recovered) await pending; return [{ program: "/bin/zsh", kind: "unix", distro: null, isDefault: true }]; }) };
  const healthy = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const ids = ["slow", "healthy"] as const;
  const descriptors = ids.map((id) => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const statuses = ids.map((hostId) => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: (id: string) => id === "slow" ? slow : healthy, statuses: async () => statuses } as unknown as HostClientManager;
  vi.useFakeTimers();
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { slow: sample(0), healthy: sample(1) }, remoteHostSampleReceivedAt: { slow: Date.now(), healthy: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "healthy", true);
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(2);
    expect(slow.hostListShells).toHaveBeenCalledTimes(1);
    recovered = true;
    await act(async () => { release(); await Promise.resolve(); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(3);
    expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/zsh" }), "slow", true);
  } finally {
    vi.useRealTimers();
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("shares a stalled host info request between manual discovery and automatic placement", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  let release!: () => void;
  let recovered = false;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const remote = { hostInfo: vi.fn(async () => { if (!recovered) await pending; return info; }),
    systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }),
    hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote,
    statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  vi.useFakeTimers();
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = "remote"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(remote.hostInfo).toHaveBeenCalledTimes(1);
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(remote.hostInfo).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).not.toHaveBeenCalled();
    recovered = true;
    await act(async () => { release(); await Promise.resolve(); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
  } finally {
    vi.useRealTimers();
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["discovery", "final-status", "registration during discovery", "registration during transport"] as const)(
  "does not use a stale shell after a connection change (%s)", async (phase) => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let generation = 0;
  let registration = Symbol();
  const delayed = phase === "discovery" || phase === "registration during discovery";
  let finish!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { finish = resolve; });
  const oldShell = [{ program: "/opt/old-shell", kind: "unix" as const, distro: null, isDefault: true }];
  const newShell = [{ program: "/bin/bash", kind: "unix" as const, distro: null, isDefault: true }];
  const list = vi.fn().mockReturnValueOnce(delayed ? pending : Promise.resolve(oldShell)).mockResolvedValue(newShell);
  const client = { hostInfo: async () => info, systemSnapshot: async () => snapshot, hostListShells: list,
    transportStatus: async () => {
      if (phase === "registration during transport" && list.mock.calls.length === 1) registration = Symbol();
      return { controlAlive: true, dataAlive: true, daemonOutdated: false, generation };
    } };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  let calls = 0;
  const statuses = async () => {
    calls += 1;
    const observed = generation;
    if (phase === "final-status" && calls === 2) generation = 1;
    return [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null, generation: observed }];
  };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => client, statuses,
    registrationToken: () => registration } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    if (delayed) {
      expect(list).toHaveBeenCalledTimes(1);
      if (phase === "discovery") generation = 1;
      else registration = Symbol();
      await act(async () => finish(oldShell));
    }
    expect(onNewTerminal).not.toHaveBeenCalled();
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, undefined, undefined, undefined, undefined, generation);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("discards candidate data from a client replaced under the same host ID", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let finish!: (value: typeof info) => void;
  const pending = new Promise<typeof info>((resolve) => { finish = resolve; });
  const oldClient = { hostInfo: vi.fn(() => pending), systemSnapshot: async () => snapshot,
    hostListShells: vi.fn(async () => [{ program: "/bin/zsh", kind: "unix" as const, distro: null }]) };
  const newClient = { hostInfo: vi.fn(async () => info), systemSnapshot: async () => snapshot,
    hostListShells: vi.fn(async () => [{ program: "/bin/bash", kind: "unix" as const, distro: null, isDefault: true }]) };
  let current: typeof oldClient | typeof newClient = oldClient;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => current,
    statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(oldClient.hostInfo).toHaveBeenCalledTimes(1);
    current = newClient;
    await act(async () => finish(info));
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(newClient.hostListShells).not.toHaveBeenCalled();
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("does not launch a shell discovered before the same host ID was replaced", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let finish!: (shells: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { finish = resolve; });
  const oldClient = { hostInfo: async () => info, systemSnapshot: async () => snapshot, hostListShells: vi.fn(() => pending) };
  const newClient = { hostInfo: async () => info, systemSnapshot: async () => snapshot,
    hostListShells: vi.fn(async () => [{ program: "/bin/bash", kind: "unix" as const, distro: null, isDefault: true }]) };
  let current = oldClient as typeof oldClient | typeof newClient;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => current,
    statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(oldClient.hostListShells).toHaveBeenCalledTimes(1);
    current = newClient;
    await act(async () => finish([{ program: "/opt/old-shell", kind: "unix", distro: null, isDefault: true }]));
    expect(onNewTerminal).not.toHaveBeenCalled();
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("cancels placement when the host manager changes and allows a fresh request", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  const status = [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }];
  let finish!: (value: typeof status) => void;
  const pending = new Promise<typeof status>((resolve) => { finish = resolve; });
  let finishNew!: (value: typeof status) => void;
  const pendingNew = new Promise<typeof status>((resolve) => { finishNew = resolve; });
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const makeClient = (program: string) => ({
    systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }),
    hostInfo: vi.fn(async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } })),
    hostListShells: async () => [{ program, kind: "unix", distro: null, isDefault: true }],
  });
  const oldClient = makeClient("/bin/zsh");
  const newClient = makeClient("/bin/bash");
  const makeManager = (client: typeof oldClient, statuses: () => Promise<typeof status>) => ({ hosts: () => descriptors, subscribe: () => () => undefined, get: () => client, statuses }) as unknown as HostClientManager;
  const oldManager = makeManager(oldClient, () => pending);
  const newManager = makeManager(newClient, vi.fn().mockReturnValueOnce(pendingNew).mockResolvedValue(status));
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={oldManager} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={newManager} onNewTerminal={onNewTerminal} />));
    expect(button(".shell-picker > button").disabled).toBe(false);
    await act(async () => button(".shell-picker > button").click());
    expect(button(".shell-picker > button").disabled).toBe(true);
    await act(async () => finish(status));
    expect(button(".shell-picker > button").disabled).toBe(true);
    expect(onNewTerminal).not.toHaveBeenCalled();
    await act(async () => finishNew(status));
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true);
    expect(oldClient.hostInfo).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("cancels pending placement when a custom resource value changes", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample;
  let finish!: (info: { os: string; home_dir: string; journal_disk_mount: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number } }) => void;
  const hostInfo = vi.fn(() => new Promise<{ os: string; home_dir: string; journal_disk_mount: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number } }>((resolve) => { finish = resolve; }));
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_CUSTOM_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(hostInfo).toHaveBeenCalled();
    const cpu = host.querySelector<HTMLInputElement>('.shell-resource-fields input[type="text"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cpu, "2"); cpu.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(button(".shell-picker > button").disabled).toBe(false);
    await act(async () => finish({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }));
    expect(onNewTerminal).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("tries another eligible host when the first becomes ineligible during shell discovery", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const snapshot = { workloads: [], queue: [], reconciliation_required: false };
  let release!: (value: DetectedShell[]) => void;
  const pending = new Promise<DetectedShell[]>((resolve) => { release = resolve; });
  const first = { hostInfo: async () => info, systemSnapshot: async () => snapshot, hostListShells: vi.fn(() => pending) };
  const second = { hostInfo: async () => info, systemSnapshot: async () => snapshot, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const ids = ["first", "second"] as const;
  const descriptors = ids.map((id) => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const statuses = ids.map((hostId) => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: (id: string) => id === "first" ? first : second, statuses: async () => statuses } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { first: sample(0), second: sample(1) }, remoteHostSampleReceivedAt: { first: Date.now(), second: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(first.hostListShells).toHaveBeenCalledTimes(1);
    useWorkbenchStore.setState({ remoteHostSamples: { first: { ...sample(0), cpu_pressure: "CRITICAL" }, second: sample(1) } });
    await act(async () => release([{ program: "/bin/zsh", kind: "unix", distro: null, isDefault: true }]));
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "second", true);
  } finally {
    release([]);
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each([
  { controlAlive: false },
  { controlAlive: "false" },
  { dataAlive: "false" },
  { daemonOutdated: null },
])("tries another host when the selected transport fails its final check (%j)", async invalid => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, gpu_placement_v1: { total: 1, available: 1 }, journal_disk_placement_v1: { mount: "/", available_bytes: String(10 * GiB) } };
  const client = (alive: boolean) => ({ hostInfo: async () => info, systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }], transportStatus: vi.fn(async () => ({ controlAlive: alive, dataAlive: alive, generation: 1, daemonOutdated: false })) });
  const first = client(true);
  first.transportStatus.mockResolvedValueOnce({
    controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false, ...invalid,
  } as never);
  const second = client(true);
  const ids = ["first", "second"] as const;
  const descriptors = ids.map(id => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const statuses = ids.map(hostId => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null, generation: 1 }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, get: (id: string) => id === "first" ? first : second, statuses: async () => statuses } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { first: sample(0), second: sample(1) }, remoteHostSampleReceivedAt: { first: Date.now(), second: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ cpuSlots: 2, memoryBytes: 3 * GiB, diskBytes: GiB, requireGpu: true }} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 30; i++) await Promise.resolve(); });
    expect(first.transportStatus).toHaveBeenCalledTimes(1);
    expect(second.transportStatus).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "second", true, undefined, 2, true, 3 * GiB, GiB, 1);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("does not choose another host when the launch callback throws", async () => {
  const GiB = 1024 ** 3;
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * GiB)), physical_available_bytes: metric(String(10 * GiB)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * GiB)), free_bytes: metric(String(20 * GiB)) }] } as HostSample);
  const info = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const client = () => ({ hostInfo: async () => info, systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostListShells: vi.fn(async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }]), transportStatus: async () => ({ controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false }) });
  const first = client(), second = client();
  const ids = ["first", "second"] as const;
  const descriptors = ids.map(id => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const statuses = ids.map(hostId => ({ hostId, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null, generation: 1 }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, get: (id: string) => id === "first" ? first : second, statuses: async () => statuses } as unknown as HostClientManager;
  const launch = vi.fn(() => { throw new Error("launch callback failed"); });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { first: sample(0), second: sample(1) }, remoteHostSampleReceivedAt: { first: Date.now(), second: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={launch} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 30; i++) await Promise.resolve(); });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "first", true, undefined, undefined, undefined, undefined, undefined, 1);
    expect(second.hostListShells).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["cpu", "cpuHeadroom", "disk", "diskAge", "architecture"] as const)("rechecks %s eligibility after shell discovery before launching", async (resource) => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  let finish!: (info: { os: string; home_dir: string; journal_disk_mount?: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number }; arch?: string }) => void;
  const hostInfo = vi.fn(() => new Promise<{ os: string; home_dir: string; journal_disk_mount?: string; reservation_placement_v1?: { reservation_bytes: string; cpu_slots: number }; arch?: string }>((resolve) => { finish = resolve; })).mockResolvedValueOnce({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, arch: "x86_64" }).mockResolvedValueOnce({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, arch: "x86_64" });
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={resource === "architecture" ? { architecture: "x86_64" } : undefined} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(hostInfo).toHaveBeenCalledTimes(3);
    const changed = resource === "cpu"
      ? { ...sample, cpu_pressure: "CRITICAL" as const }
      : resource === "cpuHeadroom" ? { ...sample, cpu_cores_used: metric(7.5) }
      : resource === "disk" ? { ...sample, disks: [{ ...sample.disks[0], free_bytes: metric(String(1024 ** 3)) }] }
      : resource === "diskAge" ? { ...sample, disk_sample_age_ms: 10_000 } : sample;
    useWorkbenchStore.setState({ remoteHostSamples: { remote: changed } });
    await act(async () => finish({ os: "linux", home_dir: "/home/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, arch: resource === "architecture" ? "aarch64" : "x86_64" }));
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["reservation", "queue"] as const)("does not launch when a managed %s appears during placement", async (change) => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const snapshot = vi.fn().mockResolvedValueOnce({ workloads: [], queue: [], reconciliation_required: false }).mockResolvedValueOnce({
    workloads: change === "reservation" ? [{ mode: "managed", state: "STARTING", reservation_bytes: String(6 * 1024 ** 3), cpu_slots: 1 }] : [],
    queue: change === "queue" ? [{ workload_id: "queued" }] : [],
    reconciliation_required: false,
  });
  const remote = { systemSnapshot: snapshot, hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("passes an explicit architecture requirement through automatic host selection", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample);
  const client = (arch: string) => ({ systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", arch, home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] });
  const arm = client("aarch64");
  const x86 = client("x86_64");
  const descriptors = ["arm", "x86"].map((id) => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: (id: string) => id === "arm" ? arm : x86, statuses: async () => descriptors.map((item) => ({ hostId: item.host_id, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null })) } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { arm: sample(1), x86: sample(2) }, remoteHostSampleReceivedAt: { arm: Date.now(), x86: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ architecture: "amd64" }} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "x86", true, "x86_64");
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each(["aarch64", "x86_64"])("uses the user's %s automatic selection for host filtering", async (required) => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = (cpu: number) => ({ disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(cpu), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample);
  const descriptors = ["arm", "x86"].map((id) => ({ host_id: id, name: id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }));
  const client = (arch: string) => ({ systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", arch, home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] });
  const clients = { arm: client("aarch64"), x86: client("x86_64") };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: (id: keyof typeof clients) => clients[id], statuses: async () => descriptors.map((item) => ({ hostId: item.host_id, controlAlive: true, dataAlive: true, daemonOutdated: false, error: null })) } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { arm: sample(1), x86: sample(2) }, remoteHostSampleReceivedAt: { arm: Date.now(), x86: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    const selection = `__auto_${required}__`;
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    expect([...select.options].some((option) => option.value === selection)).toBe(true);
    await act(async () => { select.value = selection; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), required === "aarch64" ? "arm" : "x86", true, required);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it.each([undefined, "unknown", "x86_64"])("does not launch an ARM selection on an unverified or mismatched host (%s)", async (arch) => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", arch, home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    expect([...select.options].some((option) => option.value === "__auto_aarch64__")).toBe(true);
    await act(async () => { select.value = "__auto_aarch64__"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("rechecks a user-selected architecture after shell discovery", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const base = { os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } };
  const hostInfo = vi.fn().mockResolvedValueOnce({ ...base, arch: "aarch64" }).mockResolvedValueOnce({ ...base, arch: "aarch64" }).mockResolvedValue({ ...base, arch: "x86_64" });
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = "__auto_aarch64__"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    expect(hostInfo).toHaveBeenCalledTimes(3);
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("rejects an automatic architecture selection that conflicts with a caller requirement", async () => {
  const statuses = vi.fn(async () => []);
  const descriptors: never[] = [];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ architecture: "amd64" }} />));
  await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = "__auto_aarch64__"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => button(".shell-picker > button").click());
  expect(statuses).not.toHaveBeenCalled();
  expect(onNewTerminal).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
});

it("does not launch when no host can satisfy a GPU requirement", async () => {
  const descriptors: never[] = [];
  const statuses = vi.fn(async () => []);
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ requireGpu: true }} />));
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>(".host-select")!;
    select.value = AUTO_HOST_ID;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button(".shell-picker > button").click());
  expect(statuses).toHaveBeenCalled();
  expect(onNewTerminal).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
});

it("does not discard a GPU requirement when starting a shell on a manually chosen host", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  const remote = { hostInfo: async () => ({ os: "linux" }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ requireGpu: true }} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: shell.program }), "local", true, undefined, undefined, true);
  await act(async () => button(".shell-picker-toggle").click());
  await act(async () => button(".shell-picker-start").click());
  expect(onNewTerminal).toHaveBeenLastCalledWith(expect.anything(), "local", true, undefined, undefined, true);
  await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = "remote"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenLastCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote", true, undefined, undefined, true);
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ requireGpu: false }} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/bash" }), "remote");
});

it("rejects unsupported resource fields for manual and automatic starts", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  const statuses = vi.fn(async () => []);
  const descriptors: never[] = [];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ gpuCount: 1 } as never} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).not.toHaveBeenCalled();
  const accessor = Object.defineProperty({}, "architecture", { get: () => { throw new Error("unexpected getter"); } });
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={accessor as never} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).not.toHaveBeenCalled();
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ gpuCount: 1 } as never} />));
  await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => button(".shell-picker > button").click());
  expect(statuses).not.toHaveBeenCalled();
  expect(onNewTerminal).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
});

it("keeps an explicit CPU requirement when a host is selected manually", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  await act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={onNewTerminal} placementRequirements={{ cpuSlots: 2, architecture: "arm64" }} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: shell.program }), "local", true, "aarch64", 2);
});

it("keeps an architecture-only requirement for a manually selected host", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  await act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={onNewTerminal} placementRequirements={{ architecture: "arm64" }} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).toHaveBeenCalledWith(expect.objectContaining({ program: shell.program }), "local", true, "aarch64");
});

it("rejects an unknown architecture for a manually selected host", async () => {
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null });
  await act(async () => root.render(<ShellPicker platform="darwin" onNewTerminal={onNewTerminal} placementRequirements={{ architecture: "unknown" }} />));
  await act(async () => button(".shell-picker > button").click());
  expect(onNewTerminal).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
});

it("cancels pending automatic placement when an unsupported resource requirement appears", async () => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const status = [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }];
  let finish!: (value: typeof status) => void;
  const pending = new Promise<typeof status>((resolve) => { finish = resolve; });
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo: async () => ({ os: "linux", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 } }), hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: () => pending } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{}} />));
    await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(".shell-picker > button").click());
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ gpuCount: 1 } as never} />));
    await act(async () => finish(status));
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(button(".shell-picker > button").disabled).toBe(false);
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

it("does not launch when a connected host has only an unverified GPU claim", async () => {
  const descriptors = [{ host_id: "remote", name: "GPU host", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const statuses = vi.fn(async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }]);
  const get = vi.fn(() => ({ hostInfo: async () => ({ arch: "aarch64", gpu: { count: 8 } }) }));
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses, get } as unknown as HostClientManager;
  useWorkbenchStore.setState({ focusedLeafId: null });
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={{ requireGpu: true }} />));
  await act(async () => { const select = host.querySelector<HTMLSelectElement>(".host-select")!; select.value = AUTO_HOST_ID; select.dispatchEvent(new Event("change", { bubbles: true })); });
  get.mockClear();
  await act(async () => button(".shell-picker > button").click());
  expect(statuses).toHaveBeenCalled();
  expect(get).toHaveBeenCalled();
  expect(onNewTerminal).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBeTruthy();
});

it.each(["architecture", "cpu", "memory", "disk"] as const)("cancels pending placement when the %s requirement changes", async (resource) => {
  const metric = <T,>(value: T) => ({ value, quality: "measured" as const, source: "test", reason: null });
  const sample = { disk_sample_age_ms: 0, physical_total_bytes: metric(String(16 * 1024 ** 3)), physical_available_bytes: metric(String(10 * 1024 ** 3)), cpu_cores_used: metric(1), logical_cpu_count: 8, pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [{ mount: "/", capacity_bytes: metric(String(100 * 1024 ** 3)), free_bytes: metric(String(20 * 1024 ** 3)) }] } as HostSample;
  const info = { os: "linux", arch: "x86_64", home_dir: "/remote", journal_disk_mount: "/", reservation_placement_v1: { reservation_bytes: "0", cpu_slots: 0 }, journal_disk_placement_v1: { mount: "/", available_bytes: String(4 * 1024 ** 3) } };
  let finish!: (value: typeof info) => void;
  const hostInfo = vi.fn(() => new Promise<typeof info>((resolve) => { finish = resolve; })).mockResolvedValueOnce(info);
  const remote = { systemSnapshot: async () => ({ workloads: [], queue: [], reconciliation_required: false }), hostInfo, hostListShells: async () => [{ program: "/bin/bash", kind: "unix", distro: null, isDefault: true }] };
  const descriptors = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, get: () => remote, statuses: async () => [{ hostId: "remote", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null }] } as unknown as HostClientManager;
  setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }] });
  useWorkbenchStore.setState({ focusedLeafId: null, remoteHostSamples: { remote: sample }, remoteHostSampleReceivedAt: { remote: Date.now() } });
  try {
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={resource === "architecture" ? { architecture: "x86_64" } : resource === "memory" ? { memoryBytes: 2 * 1024 ** 3 } : resource === "disk" ? { diskBytes: 1024 ** 3 } : { cpuSlots: 1 }} />));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = AUTO_HOST_ID;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { button(".shell-picker > button").click(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(hostInfo).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} placementRequirements={resource === "architecture" ? { architecture: "aarch64" } : resource === "memory" ? { memoryBytes: 4 * 1024 ** 3 } : resource === "disk" ? { diskBytes: 2 * 1024 ** 3 } : { cpuSlots: 2 }} />));
    expect(button(".shell-picker > button").disabled).toBe(false);
    await act(async () => finish(info));
    expect(onNewTerminal).not.toHaveBeenCalled();
  } finally {
    useWorkbenchStore.setState({ remoteHostSamples: {}, remoteHostSampleReceivedAt: {} });
  }
});

describe("ShellPicker 초점", () => {
  const focusPaneTerminal = vi.fn();

  /** 워크벤치 안에서: 보고 있는 터미널("a")이 있고 감지된 셸이 두 개다. */
  async function mountInWorkbench() {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    useI18nStore.setState({ language: "ko" });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: {
        a: {
          leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "zsh", cwd: null,
          phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
        } as PaneMeta,
      },
      activeTabId: "tab-1",
      focusedLeafId: "a",
      page: "terminal",
      modal: null,
      renamingTabId: null,
    });
    focusPaneTerminal.mockClear();
    setShellProbe({
      ...mockSystemProbe(),
      listShells: async () => [{ program: "/bin/zsh", kind: "unix", distro: null }, { program: "/bin/bash", kind: "unix", distro: null }],
    });
    await act(async () => root.render(
      <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
        <ShellPicker platform="darwin" onNewTerminal={onNewTerminal} />
      </ControllerContext.Provider>,
    ));
    // 탐지가 끝나 항목이 갖춰질 때까지(목록은 메뉴를 열어야 그려진다).
    for (let i = 0; i < 20 && button(".shell-picker > button").textContent?.includes(shell.label) === false; i++) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(button(".shell-picker > button").textContent).toContain(shell.label);
  }

  const menuOpen = () => host.querySelector(".shell-picker-menu") !== null;
  const firstItem = () => host.querySelector<HTMLButtonElement>(".shell-picker-start");
  const escape = () => {
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  };

  it("▾는 마우스로 눌러도 초점을 가져가지 않는다", async () => {
    await mountInWorkbench();
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { button(".shell-picker-toggle").dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });

  it("마우스로 열면 초점이 첫 항목으로 가고, Esc로 닫으면 보고 있는 터미널로 돌아간다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    expect(menuOpen()).toBe(true);
    expect(host.querySelectorAll(".shell-picker-start")).toHaveLength(3);
    expect(document.activeElement).toBe(firstItem());
    escape();
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("'기본으로 저장'을 누르면 그 단추가 표시로 바뀌고 초점은 메뉴 틀로 — 메뉴는 그대로 열려 있다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    const setDefault = host.querySelector<HTMLButtonElement>(".shell-picker-setdefault")!;
    const id = useShellProfileStore.getState().defaultProfileId;
    act(() => setDefault.click());
    expect(useShellProfileStore.getState().defaultProfileId).not.toBe(id);
    expect(menuOpen()).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".shell-picker-menu"));
    expect(onNewTerminal).not.toHaveBeenCalled();
    escape();
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("항목을 골라 메뉴가 닫히면(그 단추가 사라진다) 보고 있는 터미널로 돌아간다", async () => {
    await mountInWorkbench();
    act(() => button(".shell-picker-toggle").click());
    act(() => firstItem()!.click());
    expect(onNewTerminal).toHaveBeenCalledTimes(1);
    expect(menuOpen()).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it.each(["ArrowDown", "ArrowUp"])("닫힌 메뉴에서 %s로 바로 셸을 탐색하고 Esc로 돌아온다", async key => {
    await mountInWorkbench();
    const toggle = button(".shell-picker-toggle");
    toggle.focus();
    const press = (options: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { toggle.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(press({ isComposing: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(menuOpen()).toBe(false);
    expect(press({})).toBe(true);
    const items = host.querySelectorAll<HTMLButtonElement>(".shell-picker-start");
    expect(items).toHaveLength(3);
    expect(document.activeElement).toBe(items[key === "ArrowDown" ? 0 : items.length - 1]);
    escape();
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    expect(onNewTerminal).not.toHaveBeenCalled();
  });

  it("열린 셸 메뉴에서 방향키와 Home·End로 셸을 탐색하고 Esc로 열기 단추에 돌아온다", async () => {
    await mountInWorkbench();
    const toggle = button(".shell-picker-toggle");
    toggle.focus();
    act(() => toggle.click());
    const items = host.querySelectorAll<HTMLButtonElement>(".shell-picker-start");
    const press = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(press("ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    expect(press("ArrowDown", { ctrlKey: true })).toBe(false);
    expect(press("ArrowDown", { isComposing: true })).toBe(false);
    expect(document.activeElement).toBe(items[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("End");
    expect(document.activeElement).toBe(items[2]);
    press("Home");
    expect(document.activeElement).toBe(items[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(items[2]);
    press("Escape");
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    expect(onNewTerminal).not.toHaveBeenCalled();
    expect(useShellProfileStore.getState().defaultProfileId).toBe(shell.id);
  });

  it("키보드로 열면 ▾에 초점이 머물고, 안의 단추를 두고 Esc로 닫으면 ▾로 돌아온다", async () => {
    await mountInWorkbench();
    const toggle = button(".shell-picker-toggle");
    act(() => toggle.focus());
    act(() => toggle.click());
    expect(menuOpen()).toBe(true);
    expect(document.activeElement).toBe(toggle);
    act(() => firstItem()!.focus());
    escape();
    expect(menuOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});

it("checks custom resource boundaries before placement and distinguishes overflow from malformed input", async () => {
  const statuses = vi.fn(async () => []);
  const descriptors: never[] = [];
  const hosts = { hosts: () => descriptors, subscribe: () => () => undefined, statuses } as unknown as HostClientManager;
  await act(async () => root.render(<ShellPicker platform="darwin" hosts={hosts} onNewTerminal={onNewTerminal} />));
  const select = host.querySelector<HTMLSelectElement>(".host-select")!;
  act(() => {
    select.value = AUTO_CUSTOM_HOST_ID;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const check = async (name: string, value: string, valid: boolean) => {
    const field = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    statuses.mockClear();
    await act(async () => button(".shell-picker > button").click());
    expect(statuses).toHaveBeenCalledTimes(valid ? 1 : 0);
    if (!valid) {
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      return document.getElementById(field.getAttribute("aria-describedby")!)?.textContent;
    }
  };
  for (const value of ["0", "1025", "1.5", "1e2"]) {
    expect(await check("cpu", value, false)).toBe(t("hosts.resourceInvalid"));
  }
  await check("cpu", "1024", true);
  await check("cpu", "1", true);
  for (const name of ["memory", "disk"]) {
    for (const value of ["0", "-1", "1,5", "1e2"]) {
      expect(await check(name, value, false)).toBe(t("hosts.resourceInvalid"));
    }
    await check(name, "0.0000000001", true);
    // (2^53 - 1) bytes in GiB. Any fraction of a byte above it rounds up.
    await check(name, "8388607.999999999068677425384521484375", true);
    expect(await check(name, "8388607.999999999068677425384521484376", false)).toContain("8,388,608 GiB");
    await check(name, name === "disk" ? "" : "2", true);
  }
});
