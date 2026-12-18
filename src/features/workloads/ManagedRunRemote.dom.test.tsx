import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { Capabilities } from "../../generated/Capabilities";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import type { HostClientManager } from "../bridge/hostClients";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import type { LaunchProfile } from "../profiles/types";
import { defaultProfilePolicy } from "../profiles/types";
import type { SessionController } from "../terminal/sessionController";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { ManagedRunDialog } from "./ManagedRunDialog";

const profile: LaunchProfile = {
  id: "p1", label: "build", descriptor: { kind: "codex", program: "/usr/bin/agent", argv_prefix: [], detected_version: null, transport: "pty", capabilities: { turn_events: false, resume: false, concurrency_control: false } },
  cwd: "/work", policy: defaultProfilePolicy(), env: [], notes: "", interpreter: null,
};
const capabilities = {
  memory_limit_kind: { support: "supported" }, cpu_quota: { support: "supported" }, process_count_limit: { support: "supported" },
  tree_accounting: { support: "supported" }, reattach: { support: "supported" }, resume: { support: "supported" },
  scheduling_yield: { support: "supported" }, suspend_resume: { support: "supported" }, platform: "linux", claude_provider_routing: true, claude_minimax_routing: true,
} as Capabilities;

it("retries a failed local environment check without losing edits or launching", async () => {
  let failRetry!: (error: Error) => void;
  const systemSnapshot = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { failRetry = reject; }))
    .mockResolvedValue({ capabilities });
  const workloadLaunch = vi.fn();
  const local = { systemSnapshot, workloadLaunch } as unknown as DaemonClient;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} platform="darwin" profiles={[profile]} />));
    const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work/edited");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const retry = [...element.querySelectorAll("button")].find(button => button.textContent === t("managed.retryCapabilities"))!;
    expect(retry).toBeDefined();
    const alert = element.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(t("managed.errorCapabilities"));
    expect(alert?.textContent).toContain("offline");
    retry.focus();
    await act(async () => retry.click());
    await act(async () => retry.click());
    expect(systemSnapshot).toHaveBeenCalledTimes(2);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(element.querySelector('[role="status"]')?.textContent).toBe(t("library.loading"));
    expect(element.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(retry);
    await act(async () => failRetry(new Error("offline again")));
    expect(element.querySelector('[role="alert"]')?.textContent).toContain("offline again");
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");
    expect(retry.getAttribute("aria-busy")).not.toBe("true");
    expect(cwd.value).toBe("/work/edited");
    await act(async () => retry.click());
    expect(systemSnapshot).toHaveBeenCalledTimes(3);
    expect(workloadLaunch).not.toHaveBeenCalled();
    expect(element.textContent).not.toContain("offline");
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement).toBe(cwd);
    expect(cwd.value).toBe("/work/edited");
  } finally {
    act(() => root.unmount());
    element.remove();
  }
});

it("prevents another managed launch after an ambiguous remote response", async () => {
  const snapshot = vi.fn(async () => ({ capabilities }));
  const launch = vi.fn(async () => { throw new RpcClientError("DAEMON_UNAVAILABLE", "reply lost", true); });
  const local = { systemSnapshot: snapshot } as unknown as DaemonClient;
  const remote = { systemSnapshot: snapshot, workloadLaunch: launch } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: (id: string) => id === "remote", get: () => remote } as unknown as HostClientManager;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} />));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = element.querySelector<HTMLFormElement>("form.managed-run")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(t("managed.launchOutcomeUnknown", { host: "Remote (remote)" }));
    expect(element.querySelector<HTMLSelectElement>(".host-select")?.disabled).toBe(true);
    const submit = [...element.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find((button) => button.form === form);
    expect(submit?.disabled).toBe(true);
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("allows retry after an explicit managed admission rejection", async () => {
  const launch = vi.fn(async () => { throw new RpcClientError("RESOURCE_UNSCHEDULABLE", "insufficient resources"); });
  const client = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={client} platform="darwin" profiles={[profile]} />));
    const form = element.querySelector<HTMLFormElement>("form.managed-run")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
    const submit = [...element.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find((button) => button.form === form);
    expect(submit?.disabled).toBe(false);
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["SPAWN_FAILED", "GROUP_ATTACH_FAILED", "JOURNAL_LIMIT", "REQUEST_CONFLICT", "PROTOCOL_MISMATCH", "INVALID_ARGUMENT"] as const)("blocks a second managed launch when %s may follow acceptance", async (code) => {
  const launch = vi.fn(async () => { throw new RpcClientError(code, "launch outcome unclear"); });
  const client = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={client} platform="darwin" profiles={[profile]} />));
    const form = element.querySelector<HTMLFormElement>("form.managed-run")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(t("managed.launchOutcomeUnknown", { host: t("hosts.local") }));
    const button = [...element.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find((candidate) => candidate.form === form);
    expect(button?.disabled).toBe(true);
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it.each([undefined, "   "])("keeps a malformed managed launch response uncertain and blocks another request (id: %j)", async id => {
  const launch = vi.fn(async () => id === undefined ? { state: "RUNNING" } : { state: "RUNNING", workload_id: id });
  const close = vi.fn();
  const client = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={client} platform="darwin" profiles={[profile]} onClose={close} />));
    const form = element.querySelector<HTMLFormElement>("form.managed-run")!;
    const cwd = form.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work/edited");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(close).not.toHaveBeenCalled();
    expect(cwd.value).toBe("/work/edited");
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(t("managed.launchOutcomeUnknown", { host: t("hosts.local") }));
    const submit = [...element.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(button => button.form === form);
    expect(submit?.disabled).toBe(true);
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("reports an ambiguous result even if the managed dialog has closed", async () => {
  let rejectLaunch!: (error: Error) => void;
  const launch = vi.fn(() => new Promise<never>((_, reject) => { rejectLaunch = reject; }));
  const client = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const oldToast = useWorkbenchStore.getState().toast;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  let mounted = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={client} platform="darwin" profiles={[profile]} />));
    await act(async () => element.querySelector<HTMLFormElement>("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
    act(() => root.unmount());
    mounted = false;
    await act(async () => rejectLaunch(new Error("connection lost")));
    expect(useWorkbenchStore.getState().toast).toBe(t("managed.launchOutcomeUnknown", { host: t("hosts.local") }));
  } finally {
    if (mounted) act(() => root.unmount());
    element.remove();
    useWorkbenchStore.setState({ toast: oldToast });
    vi.unstubAllGlobals();
  }
});

it.each(["lost reply", "accepted on previous client"] as const)("names the original remote host after the dialog closes: %s", async (result) => {
  let resolveLaunch!: (value: { workload_id: string; session_id: string; state: "RUNNING" }) => void;
  let rejectLaunch!: (error: Error) => void;
  const launch = vi.fn(() => new Promise<{ workload_id: string; session_id: string; state: "RUNNING" }>((resolve, reject) => {
    resolveLaunch = resolve;
    rejectLaunch = reject;
  }));
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const remote = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const replacement = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  let current = remote;
  let listed = true;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => listed ? descriptors : [], subscribe: () => () => {}, has: () => true, get: () => current } as unknown as HostClientManager;
  const oldToast = useWorkbenchStore.getState().toast;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  let mounted = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} />));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => element.querySelector<HTMLFormElement>("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
    act(() => root.unmount());
    mounted = false;
    listed = false;
    current = replacement;
    await act(async () => {
      if (result === "lost reply") rejectLaunch(new Error("connection lost"));
      else resolveLaunch({ workload_id: "w", session_id: "s", state: "RUNNING" });
    });
    const key = result === "lost reply" ? "managed.launchOutcomeUnknown" : "managed.acceptedHostChanged";
    expect(useWorkbenchStore.getState().toast).toBe(t(key, { host: "Remote (remote)" }));
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    if (mounted) act(() => root.unmount());
    element.remove();
    useWorkbenchStore.setState({ toast: oldToast });
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("launches a managed task only on the chosen host and routes its session there (network retry: %s)", async (retry) => {
  const snapshot = vi.fn(async () => ({ capabilities }));
  const localLaunch = vi.fn();
  const remoteLaunch = vi.fn(async (request: LaunchRequest) => ({ workload_id: "remote-work", session_id: "remote-session", state: "RUNNING", effective_policy: request.policy, missing_capabilities: [] }));
  const local = { systemSnapshot: snapshot, workloadLaunch: localLaunch } as unknown as DaemonClient;
  const remote = { systemSnapshot: snapshot, workloadLaunch: remoteLaunch } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: (id: string) => id === "remote", get: () => remote } as unknown as HostClientManager;
  const controller = { hostManager: hosts, registerWorkloadHost: vi.fn(), attachSessionToNewPane: vi.fn(), toast: vi.fn() } as unknown as SessionController;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} /></ControllerContext.Provider>));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!.value).toBe("");
    await act(async () => element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(remoteLaunch).not.toHaveBeenCalled();
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    if (retry) {
      const checks = snapshot.mock.calls.length;
      snapshot.mockRejectedValueOnce(new RpcClientError("DAEMON_UNAVAILABLE", "connection lost", true));
      await act(async () => { submit(); submit(); });
      expect(snapshot).toHaveBeenCalledTimes(checks + 1);
      expect(remoteLaunch).not.toHaveBeenCalled();
      expect(element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!.value).toBe("/remote/work");
      expect(element.querySelector<HTMLSelectElement>(".host-select")!.value).toBe("remote");
      expect(element.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
      const alert = element.querySelector('[role="alert"]')?.textContent;
      expect(alert).toContain(t("managed.errorCapabilities"));
      expect(alert).toContain(t("managed.retryBeforeLaunch"));
    }
    await act(async () => { submit(); submit(); });
    expect(localLaunch).not.toHaveBeenCalled();
    expect(remoteLaunch).toHaveBeenCalledTimes(1);
    expect(remoteLaunch.mock.calls[0][0]).toMatchObject({ mode: "managed", cwd: "/remote/work", executor: { kind: "local" } });
    expect(controller.registerWorkloadHost).toHaveBeenCalledWith("remote-work", "remote-session", "remote");
    expect(controller.attachSessionToNewPane).toHaveBeenCalledWith("remote-session", "remote-work", "remote");
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("times out initial remote capability loading and allows switching back to local", async () => {
  let finish!: (value: { capabilities: Capabilities }) => void;
  const pending = new Promise<{ capabilities: Capabilities }>((resolve) => { finish = resolve; });
  const remoteSnapshot = vi.fn(() => pending);
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const remote = { systemSnapshot: remoteSnapshot } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: () => true, get: () => remote } as unknown as HostClientManager;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} />));
    const select = element.querySelector<HTMLSelectElement>(".host-select")!;
    await act(async () => { select.value = "remote"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(element.textContent).toMatch(/timed out/i);
    expect(remoteSnapshot).toHaveBeenCalledOnce();
    await act(async () => { select.value = "local"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(select.value).toBe("local");
    expect(element.textContent).not.toMatch(/timed out/i);
    await act(async () => finish({ capabilities: { ...capabilities, platform: "windows" } }));
    expect(select.value).toBe("local");
  } finally {
    finish({ capabilities });
    act(() => root.unmount());
    element.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("times out a stalled remote capability check without duplicating it and recovers after it settles", async () => {
  let finish!: (value: { capabilities: Capabilities }) => void;
  const pending = new Promise<{ capabilities: Capabilities }>((resolve) => { finish = resolve; });
  const snapshot = vi.fn().mockResolvedValueOnce({ capabilities }).mockReturnValueOnce(pending).mockResolvedValue({ capabilities });
  const launch = vi.fn(async () => ({ workload_id: "w", session_id: null, state: "QUEUED" }));
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const remote = { systemSnapshot: snapshot, workloadLaunch: launch } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: () => true, get: () => remote } as unknown as HostClientManager;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  const onLaunched = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} onLaunched={onLaunched} />));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await act(async () => { submit(); });
    expect(snapshot).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(element.querySelector('[role="alert"]')?.textContent).toMatch(/timed out/i);
    expect(launch).not.toHaveBeenCalled();
    await act(async () => { submit(); });
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(launch).not.toHaveBeenCalled();
    await act(async () => { finish({ capabilities }); });
    await act(async () => { submit(); });
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(launch).toHaveBeenCalledOnce();
    expect(onLaunched).toHaveBeenCalledOnce();
  } finally {
    finish({ capabilities });
    act(() => root.unmount());
    element.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("does not launch when the selected remote host changes platform during revalidation", async () => {
  const localLaunch = vi.fn();
  const remoteLaunch = vi.fn();
  const local = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: localLaunch } as unknown as DaemonClient;
  const remoteSnapshot = vi.fn().mockResolvedValueOnce({ capabilities }).mockResolvedValueOnce({ capabilities: { ...capabilities, platform: "windows" } });
  const remote = { systemSnapshot: remoteSnapshot, workloadLaunch: remoteLaunch } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: (id: string) => id === "remote", get: () => remote } as unknown as HostClientManager;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} />));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(remoteSnapshot).toHaveBeenCalledTimes(2);
    expect(remoteLaunch).not.toHaveBeenCalled();
    expect(localLaunch).not.toHaveBeenCalled();
    expect(element.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["host", "registration", "directory"])("reports a changed %s during remote validation without launching the stale request", async change => {
  let finish!: (value: { capabilities: Capabilities }) => void;
  const pending = new Promise<{ capabilities: Capabilities }>((resolve) => { finish = resolve; });
  const oldLaunch = vi.fn();
  const newLaunch = vi.fn();
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const old = { systemSnapshot: vi.fn().mockResolvedValueOnce({ capabilities }).mockReturnValue(pending), workloadLaunch: oldLaunch } as unknown as DaemonClient;
  const replacement = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: newLaunch } as unknown as DaemonClient;
  let current = old;
  let registration = Symbol();
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: () => true, get: () => current,
    registrationToken: () => registration } as unknown as HostClientManager;
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} />));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const directory = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
    const editDirectory = (path: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(directory, path);
      directory.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = element.querySelector<HTMLButtonElement>('button[type="submit"][form]')!;
    editDirectory("/remote/work");
    await act(async () => submit.click());
    if (change === "host") current = replacement;
    else if (change === "registration") registration = Symbol();
    else editDirectory("/remote/updated");
    await act(async () => finish({ capabilities }));
    expect(oldLaunch).not.toHaveBeenCalled();
    expect(newLaunch).not.toHaveBeenCalled();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(t("managed.remoteChanged"));
    if (change !== "host") {
      const expectedCwd = change === "directory" ? "/remote/updated" : "/remote/work";
      expect(directory.value).toBe(expectedCwd);
      oldLaunch.mockRejectedValueOnce(new RpcClientError("QUEUE_FULL", "full"));
      expect(submit.disabled).toBe(false);
      await act(async () => submit.click());
      expect(oldLaunch).toHaveBeenCalledOnce();
      expect(oldLaunch.mock.calls[0][0].cwd).toBe(expectedCwd);
    }
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["client", "registration"])("does not route or resend an accepted run when its host %s changes while launch is pending", async change => {
  let finish!: (value: { workload_id: string; session_id: string; state: "RUNNING" }) => void;
  const pending = new Promise<{ workload_id: string; session_id: string; state: "RUNNING" }>((resolve) => { finish = resolve; });
  const launch = vi.fn(() => pending);
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const old = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: launch } as unknown as DaemonClient;
  const replacement = { systemSnapshot: async () => ({ capabilities }), workloadLaunch: vi.fn() } as unknown as DaemonClient;
  let current = old;
  let registration = Symbol();
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: () => true, get: () => current,
    registrationToken: () => registration } as unknown as HostClientManager;
  const controller = { hostManager: hosts, registerWorkloadHost: vi.fn(), attachSessionToNewPane: vi.fn(), toast: vi.fn() } as unknown as SessionController;
  const close = vi.fn();
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={controller}><ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[profile]} onClose={close} /></ControllerContext.Provider>));
    await act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = "remote";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const cwd = element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/remote/work");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(launch).toHaveBeenCalledOnce();
    if (change === "client") current = replacement;
    else registration = Symbol();
    await act(async () => finish({ workload_id: "w", session_id: "s", state: "RUNNING" }));
    expect(close).not.toHaveBeenCalled();
    expect(controller.registerWorkloadHost).not.toHaveBeenCalled();
    expect(controller.attachSessionToNewPane).not.toHaveBeenCalled();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(t("managed.acceptedHostChanged", { host: "Remote (remote)" }));
    expect(element.querySelector<HTMLSelectElement>(".host-select")?.disabled).toBe(true);
    const launchForm = element.querySelector<HTMLFormElement>("form.managed-run")!;
    const launchButton = [...element.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find((button) => button.form === launchForm);
    expect(launchButton).toBeDefined();
    expect(launchButton?.disabled).toBe(true);
    await act(async () => { element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("호스트별 추가 인수를 복원하고 선택한 호스트의 인수만 고정 인수 뒤에 전송한다", async () => {
  const snapshot = async () => ({ capabilities });
  const launch = vi.fn(async (request: LaunchRequest) => ({
    workload_id: "work", session_id: "session", state: "RUNNING", effective_policy: request.policy, missing_capabilities: [],
  }));
  const local = { systemSnapshot: snapshot } as unknown as DaemonClient;
  const remote = { systemSnapshot: snapshot, workloadLaunch: launch } as unknown as DaemonClient;
  const descriptors = ["build", "staging"].map(host_id => ({
    host_id, name: host_id, direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true,
  }));
  const hosts = {
    hosts: () => descriptors, subscribe: () => () => {}, has: () => true, get: () => remote,
  } as unknown as HostClientManager;
  const fixed = { ...profile, descriptor: { ...profile.descriptor, argv_prefix: ["--fixed"] } };
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin"
      profiles={[fixed]} onLaunched={vi.fn()} />));
    const select = element.querySelector<HTMLSelectElement>(".host-select")!;
    const choose = async (id: string) => act(async () => {
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const args = element.querySelector<HTMLTextAreaElement>(".argv-editor textarea")!;
    // 실행 설정에서 붙이는 옵션도 포함해 화면에 표시된 고정 인수를 그대로 유지해야 한다.
    const prefix = element.querySelector(".argv-fixed pre")!.textContent!.split("\n");
    expect(prefix).toContain("--fixed");
    const edit = (field: HTMLTextAreaElement | HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    edit(args, "--config\n/local/config");
    await choose("build");
    expect(args.value).toBe("");
    edit(args, "--output\n/build/results");
    edit(element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!, "/build");
    await choose("staging");
    expect(args.value).toBe("");
    edit(args, "--staging");
    await choose("local");
    expect(args.value).toBe("--config\n/local/config");
    await choose("build");
    expect(args.value).toBe("--output\n/build/results");
    await act(async () => element.querySelector("form.managed-run")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0][0]).toMatchObject({ cwd: "/build", argv: [...prefix, "--output", "/build/results"] });
  } finally {
    act(() => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps working-directory edits per host and does not borrow a different host's pane path", async () => {
  const local = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const remote = { systemSnapshot: async () => ({ capabilities }) } as unknown as DaemonClient;
  const descriptors = [{ host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1", color: "#123456", control_alive: true, data_alive: true }];
  const hosts = { hosts: () => descriptors, subscribe: () => () => {}, has: (id: string) => id === "remote", get: () => remote } as unknown as HostClientManager;
  const previous = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ focusedLeafId: "leaf", panes: { leaf: { leafId: "leaf", hostId: "local", cwd: "/local/project" } as PaneMeta } });
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<ManagedRunDialog client={local} hosts={hosts} platform="darwin" profiles={[{ ...profile, cwd: "" }]} />));
    const cwd = () => element.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
    expect(cwd().value).toBe("/local/project");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd(), "/local/edited");
      cwd().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const choose = async (value: string) => act(async () => {
      const select = element.querySelector<HTMLSelectElement>(".host-select")!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose("remote");
    expect(cwd().value).toBe("");
    act(() => useWorkbenchStore.setState({ panes: { leaf: { leafId: "leaf", hostId: "remote", cwd: "/remote/project" } as PaneMeta } }));
    expect(cwd().value).toBe("/remote/project");
    await choose("local");
    expect(cwd().value).toBe("/local/edited");
  } finally {
    act(() => root.unmount());
    element.remove();
    useWorkbenchStore.setState({ focusedLeafId: previous.focusedLeafId, panes: previous.panes });
    vi.unstubAllGlobals();
  }
});
