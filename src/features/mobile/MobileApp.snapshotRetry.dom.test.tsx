import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));

it.each([
  ["offline", false], ["", false], ["offline", true],
] as const)("앱 복귀 후 호스트 조회를 재시도하면 로딩을 알린다 (오류: '%s', 기존 세션: %s)", async (message, cached) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finish!: () => void;
  const systemSnapshot = vi.fn()
    .mockResolvedValueOnce({ workloads: cached ? [{ workload_id: "old", session_id: "old", title: "Existing", state: "RUNNING" }] : [] })
    .mockRejectedValueOnce(message ? new Error(message) : message)
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ workloads: [{ workload_id: "w", session_id: "s", title: "Recovered", state: "RUNNING" }] });
    }));
  const remote = { systemSnapshot };
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true }];
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["remote"], get: () => remote,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    const status = () => host.querySelector('.mobile-session-list [role="status"]')?.textContent;
    if (cached) {
      expect(host.querySelector(".mobile-session-open")?.textContent).toContain("Existing");
    } else {
      expect(status()).toContain(t("mobile.noSessions"));
      expect(status()).toContain(t("mobile.newTerminal"));
    }
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message || t("agentSessions.error"));
    expect(status()).toBeUndefined();
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === t("terminal.overlay.retry"))!;
    await act(async () => retry.click());
    if (cached) expect(host.querySelector(".mobile-session-open")?.textContent).toContain("Existing");
    expect(status()).toBe(t("mobile.loadingSessions"));
    expect(host.textContent).not.toContain(t("mobile.noSessions"));
    await act(async () => finish());
    expect(host.querySelector(".mobile-session-open")?.textContent).toContain("Recovered");
    expect(status()).toBeUndefined();
    expect(systemSnapshot).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("retries only the failed host and keeps the other host's terminal list available", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finish!: (value: { workloads: never[] }) => void;
  const systemSnapshot = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const remote = { systemSnapshot };
  const readState = vi.fn(() => "RUNNING");
  const workloads = Array.from({ length: 300 }, (_, i) => ({
    workload_id: `w${i}`, session_id: `s${i}`, title: "Shell", get state() { return readState(); },
  }));
  const other = { systemSnapshot: vi.fn()
    .mockResolvedValueOnce({ workloads })
    .mockRejectedValue(new Error("unrelated refresh")) };
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "remote", direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true }];
  hosts.push({ ...hosts[0], host_id: "other", name: "other" });
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote", "other"],
    get: (id: string) => id === "remote" ? remote : id === "other" ? other : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("offline");
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === t("terminal.overlay.retry"))!;
    const heading = retry.closest(".mobile-host-card")!.querySelector("h2")!;
    retry.focus();
    expect(document.activeElement).toBe(retry);
    expect(host.querySelectorAll(".mobile-session-open")).toHaveLength(300);
    expect(readState).toHaveBeenCalled();
    readState.mockClear();
    await act(async () => retry.click());
    expect(systemSnapshot).toHaveBeenCalledTimes(2);
    expect(other.systemSnapshot).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".mobile-session-open")?.textContent).toContain("Shell");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(heading.closest(".mobile-host-card")?.querySelector('.mobile-session-list [role="status"]')?.textContent).toBe(t("mobile.loadingSessions"));
    expect(document.activeElement).toBe(heading);
    const otherSession = host.querySelector<HTMLButtonElement>(".mobile-session-open")!;
    otherSession.focus();
    await act(async () => finish({ workloads: [] }));
    expect(readState).toHaveBeenCalledTimes(0);
    expect(document.activeElement).toBe(otherSession);
    expect(host.textContent).toContain(t("mobile.noSessions"));
    expect(host.textContent).not.toContain(t("mobile.loadingSessions"));
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("drops the removed host's sessions, wait notice and errors before a new registration loads", async () => {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const snapshot = (title: string) => ({ workloads: [
    { workload_id: title, session_id: title, title, state: "RUNNING" },
  ] });
  const original = {
    systemSnapshot: vi.fn().mockResolvedValueOnce(snapshot("previous")).mockRejectedValue(new Error("old snapshot error")),
    hostInfo: async () => ({ mission_wait_v1: { reason: "WAIT_CONCURRENCY", active: 2, need_bytes: "536870912" } }),
  };
  const kept = { systemSnapshot: async () => snapshot("kept shell") };
  const clients = new Map<string, unknown>([["remote", original], ["kept", kept]]);
  const list = (): HostDescriptor[] => [...clients.keys()].map(id => ({
    host_id: id, name: id, direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true,
  }));
  let hosts = list();
  const listeners = new Set<() => void>();
  const refresh = () => act(async () => {
    hosts = list();
    listeners.forEach(listener => listener());
  });
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => [...clients.keys()],
    get: (id: string) => clients.get(id) ?? local,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    await refresh();
    expect(container.textContent).toContain("previous");
    expect(container.textContent).toContain("old snapshot error");
    expect(container.querySelector('[data-testid="mobile-host-wait"]')).not.toBeNull();
    clients.delete("remote");
    await refresh();
    let finish!: () => void;
    clients.set("remote", { systemSnapshot: () => new Promise(resolve => {
      finish = () => resolve(snapshot("replacement"));
    }) });
    await refresh();
    expect(container.textContent).toContain("kept shell");
    expect(container.textContent).not.toContain("previous");
    expect(container.textContent).not.toContain("old snapshot error");
    expect(container.querySelector('[data-testid="mobile-host-wait"]')).toBeNull();
    expect(container.textContent).toContain(t("mobile.loadingSessions"));
    await act(async () => finish());
    expect(container.textContent).toContain("replacement");
    expect(container.textContent).not.toContain(t("mobile.loadingSessions"));
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
  }
});
