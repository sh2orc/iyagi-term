import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MockDaemonClient } from "../daemon/mockClient";
import { RpcClientError } from "../daemon/client";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { AutomationProviderRequest } from "../../generated/AutomationProviderRequest";
import { currentPlatform } from "../terminal/shortcuts";
import * as statusStrings from "../monitor/statusStrings";
import { MobileApp } from "./MobileApp";
import { useSummaryStore } from "../summary/summaryStore";
import { t } from "../../i18n";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: vi.fn(() => "linux"),
}));

describe("mobile host list", () => {
  it.each(["linux", "android"] as const)("shows local host on %s only when available", async (platform) => {
    vi.mocked(currentPlatform).mockReturnValue(platform);
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const hosts: HostDescriptor[] = [];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts,
      hostIds: () => ["local"], get: () => local,
      refresh: async () => undefined,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      expect(container.querySelectorAll(".mobile-host-card")).toHaveLength(platform === "android" ? 0 : 1);
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  });

  it("shows a remote host's session summary on the mobile home screen", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    useSummaryStore.setState({ records: {} });
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const remote = {
      systemSnapshot: async () => ({ workloads: [{ workload_id: "work", session_id: "session", title: "remote shell", state: "RUNNING", agent: null }] }),
      summaryList: async () => ({ items: [{ session_id: "session", enabled: true, status: "working", summary: "Remote progress", needs_attention: false, source_seq: "4", updated_at_ms: 10, stale: false }] }),
    };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "EC2", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      expect(container.querySelector(".mobile-host-card")?.textContent).toContain("Remote progress");
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      useSummaryStore.setState({ records: {} });
      container.remove();
    }
  });

  it("keeps 300 session rows stable on idle host info, touch scrolling and a single summary update", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    useSummaryStore.setState({ records: {} });
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const workloads = Array.from({ length: 300 }, (_, i) => ({
      workload_id: `work-${i}`, session_id: `session-${i}`, title: `shell ${i}`, state: "RUNNING", agent: null,
    }));
    let finishInfo!: (info: { host_name: string }) => void;
    const remote = {
      systemSnapshot: async () => ({ workloads }),
      hostInfo: () => new Promise(resolve => { finishInfo = resolve; }),
    };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "EC2", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const format = vi.spyOn(statusStrings, "workloadStateText");
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      expect(container.querySelectorAll(".mobile-session")).toHaveLength(300);
      expect(format.mock.calls.length).toBeGreaterThanOrEqual(300);
      format.mockClear();
      await act(async () => finishInfo({ host_name: "EC2" }));
      expect(format.mock.calls.length).toBe(0);
      const session = container.querySelector(".mobile-session-open")!;
      for (const type of ["touchstart", "touchend"]) {
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, "changedTouches", {
          value: [{ clientX: 150, clientY: type === "touchstart" ? 475 : 175 }],
        });
        act(() => { session.dispatchEvent(event); });
      }
      expect(format.mock.calls.length).toBe(0);

      act(() => useSummaryStore.getState().upsert("remote", {
        session_id: "session-150", enabled: true, status: "working", summary: "Updated progress",
        needs_attention: false, source_seq: "4", updated_at_ms: 10, stale: false,
      }));
      const row = container.querySelector('[data-session-key="remote:session-150"]')?.closest(".mobile-session");
      expect(row?.querySelector(".mobile-summary")?.textContent).toContain("Updated progress");
      expect(format).not.toHaveBeenCalled();
    } finally {
      format.mockRestore();
      await act(async () => root.unmount());
      local.dispose();
      useSummaryStore.setState({ records: {} });
      container.remove();
    }
  });

  it("shows why a remote summary was skipped, even before the first summary", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    useSummaryStore.setState({ records: {} });
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const skipped = { enabled: true, status: "error", summary: "", needs_attention: false, source_seq: "0", updated_at_ms: 0, stale: false };
    const remote = {
      systemSnapshot: async () => ({ workloads: [
        { workload_id: "work-a", session_id: "limited", title: "limited shell", state: "RUNNING", agent: null },
        { workload_id: "work-b", session_id: "failed", title: "failed shell", state: "RUNNING", agent: null },
      ] }),
      summaryList: async () => ({ items: [
        { ...skipped, session_id: "limited", error: "hourly summary call limit reached" },
        { ...skipped, session_id: "failed", error: "provider refused the request" },
      ] }),
    };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "EC2", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      const card = container.querySelector(".mobile-host-card")?.textContent ?? "";
      expect(card).toContain(t("summary.errorLimit"));
      expect(card).not.toContain("hourly summary call limit reached");
      expect(card).toContain("provider refused the request");
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      useSummaryStore.setState({ records: {} });
      container.remove();
    }
  });

  it("reconnects remote hosts without trying a nonexistent Android local daemon", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const localReconnect = vi.fn(async () => undefined);
    const remoteReconnect = vi.fn(async () => undefined);
    Object.assign(local, { reconnectTransport: localReconnect });
    const remote = { systemSnapshot: async () => ({ workloads: [] }), reconnectTransport: remoteReconnect };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(remoteReconnect).toHaveBeenCalledTimes(1);
      expect(localReconnect).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  });

  it("keeps the person's intent and uses the daemon's latest revision when the visible state is stale", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    let report = { revision: 1, paused: false, providers: [], recent: [] };
    const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
      if (request.action !== "read") {
        expect(request.revision).toBe(report.revision);
        report = { ...report, revision: report.revision + 1, paused: request.action === "pause" };
      }
      return structuredClone(report);
    });
    const remote = { systemSnapshot: async () => ({ workloads: [] }), automationProviders };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "EC2", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      report = { ...report, revision: 2, paused: true };
      await act(async () => { container.querySelector<HTMLButtonElement>(".mobile-automation button")!.click(); });
      expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "read", "pause"]);
      expect(report.paused).toBe(true);
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  });

  it("shows the conflict message and no generic failure when the daemon rejects with provider_conflict", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const report = { revision: 1, paused: false, providers: [], recent: [] };
    const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
      if (request.action === "read") return structuredClone(report);
      throw new RpcClientError("REQUEST_CONFLICT", "refresh provider status", false, { reason_code: "provider_conflict" });
    });
    const remote = { systemSnapshot: async () => ({ workloads: [] }), automationProviders };
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "EC2", direct_addr: "100.64.0.1:47391", color: "#5b8def", control_alive: true, data_alive: true }];
    const manager = {
      local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
    } as unknown as HostClientManager;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<MobileApp manager={manager} />); });
      await act(async () => { container.querySelector<HTMLButtonElement>(".mobile-automation button")!.click(); });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("mobile.automation.conflict"));
      expect(container.textContent).not.toContain(t("mobile.automation.failed", { reason: "refresh provider status" }));
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  });
});
