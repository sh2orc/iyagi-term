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
import { LANGUAGES, t, translate } from "../../i18n";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: vi.fn(() => "linux"),
}));

describe("mobile host list", () => {
  it.each(["linux", "android"] as const)("shows local host on %s only when available", async (platform) => {
    vi.mocked(currentPlatform).mockReturnValue(platform);
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const snapshot = await local.systemSnapshot();
    vi.spyOn(local, "systemSnapshot").mockResolvedValue({ ...snapshot, workloads: [] });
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
      const managerButton = () => [...container.querySelectorAll<HTMLButtonElement>(".mobile-home > button")]
        .find(button => button.textContent === t("mobile.manageHosts") || button.textContent === t("mobile.hideHosts"));
      if (platform === "android") {
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector(".mobile-home-header span")?.textContent).toBe(t("mobile.homeHint"));
        expect(container.querySelector(".hosts-panel")).not.toBeNull();
        expect(managerButton()).toBeUndefined();
      } else {
        const card = container.querySelector(".mobile-host-card")!;
        expect(card.textContent).toContain(t("mobile.noSessions"));
        expect(card.querySelector("button.primary")?.textContent).toBe(t("mobile.newLocalTerminal"));
        expect(card.querySelector('.mobile-session-list [role="status"]')?.textContent).toContain(t("mobile.newLocalTerminal"));
        expect(container.querySelector(".mobile-home-header span")?.textContent).toBe(t("mobile.hostsHint"));
        expect(container.querySelector(".hosts-panel")).toBeNull();
        await act(async () => managerButton()!.click());
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector(".mobile-host-card")).toBe(card);
        expect(container.querySelector(".hosts-panel")).not.toBeNull();
        await act(async () => managerButton()!.click());
        expect(container.querySelector(".hosts-panel")).toBeNull();
      }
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

  it("retries failed summaries without reloading or hiding the host's sessions", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    useSummaryStore.setState({ records: {} });
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const systemSnapshot = vi.fn().mockResolvedValue({
      workloads: [{ workload_id: "work", session_id: "session", title: "remote shell", state: "RUNNING" }],
    });
    let finish!: () => void;
    const summaryList = vi.fn().mockRejectedValueOnce(new Error("daemon unavailable"))
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ items: [{ session_id: "session", enabled: true, status: "working",
          summary: "Remote progress", needs_attention: false, source_seq: "4", updated_at_ms: 10, stale: false }] });
      }));
    const remote = { systemSnapshot, summaryList };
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
      const session = container.querySelector(".mobile-session-open");
      expect(session?.textContent).toContain("remote shell");
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        t("summary.loadFailed", { reason: t("hosts.errorUnreachable") }),
      );
      const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.retrySummaries"))!;
      await act(async () => retry.click());
      expect(container.textContent).toContain(t("summary.loadingSummaries"));
      expect(container.querySelector(".mobile-session-open")).toBe(session);
      expect(summaryList).toHaveBeenCalledTimes(2);
      expect(summaryList).toHaveBeenLastCalledWith({ session_ids: ["session"] });
      await act(async () => finish());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain(t("summary.loadingSummaries"));
      expect(container.textContent).toContain("Remote progress");
      expect(systemSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      useSummaryStore.setState({ records: {} });
      container.remove();
    }
  });

  it("keeps 300 session rows stable during foreground refresh, idle host info, touch scrolling and a single summary update", async () => {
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

      // 앱 복귀 후 새 목록을 기다리는 동안에는 기존 행을 다시 그릴 필요가 없다.
      const counts: number[] = [];
      for (let i = 0; i < 3; i++) {
        let finish!: () => void;
        remote.systemSnapshot = () => new Promise(resolve => {
          finish = () => resolve({ workloads: workloads.map((work, index) =>
            index === 150 ? { ...work, title: `updated ${i}` } : work) });
        });
        format.mockClear();
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        counts.push(format.mock.calls.length);
        await act(async () => finish());
        expect(row?.querySelector("strong")?.textContent).toBe(`updated ${i}`);
      }
      expect(counts).toEqual([0, 0, 0]);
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
        { workload_id: "work-c", session_id: "empty", title: "empty shell", state: "RUNNING", agent: null },
        { workload_id: "work-d", session_id: "unsaved", title: "unsaved shell", state: "RUNNING", agent: null },
      ] }),
      summaryList: async () => ({ items: [
        { ...skipped, session_id: "limited", error: "hourly summary call limit reached" },
        { ...skipped, session_id: "failed", error: "provider refused the request" },
        { ...skipped, session_id: "empty", error: "summary text is empty" },
        { ...skipped, session_id: "unsaved", error: "summary storage failed: No space left on device (os error 28)" },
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
      // 이 목록에는 다시 요약하는 단추가 없다 — 여기서 누르거나 다시 시도하라고 하지 않고, 실제로 있는 두 경로
      // (데몬의 다음 주기 요약, 컴퓨터 화면의 요약 패널)만 그 자리와 함께 안내한다.
      const labels = (translated: (key: string) => string) => ({
        auto: translated("summary.autoEnabled"), open: translated("summary.open"), action: translated("summary.runNow"),
      });
      const elsewhere = t("summary.errorRetryElsewhere", labels(t));
      expect(card).toContain(`${t("summary.errorInvalidResponseNoAction")} ${elsewhere}`);
      expect(card).toContain(`${t("summary.errorStorageNoAction")} ${elsewhere}`);
      expect(card).not.toContain("summary text is empty");
      expect(card).not.toContain("summary storage failed");
      // 단추가 바로 아래 있는 데스크톱 패널용 문장은 나오지 않는다.
      expect(card).not.toContain(t("summary.errorInvalidResponse", { action: t("summary.runNow") }));
      expect(card).not.toContain(t("summary.errorStorage"));
      for (const language of LANGUAGES) {
        const key = (name: string) => translate(language, name);
        const hint = translate(language, "summary.errorRetryElsewhere", labels(key));
        for (const label of Object.values(labels(key))) expect(hint).toContain(label);
        expect(hint + key("summary.errorStorageNoAction")).not.toMatch(/[{}]|summary\./);
      }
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

  it("reports a failed status read and retries without changing the remote host", async () => {
    vi.mocked(currentPlatform).mockReturnValue("android");
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const automationProviders = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ revision: 1, paused: true, providers: [], recent: [] });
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
      const control = container.querySelector(".mobile-automation")!;
      const button = control.querySelector("button")!;
      expect(control.querySelector('[role="alert"]')?.textContent).toBe(t("mobile.automation.loadFailed", { reason: "offline" }));
      expect(button.textContent).toBe(t("terminal.overlay.retry"));
      expect(button.hasAttribute("title")).toBe(false);
      await act(async () => button.click());
      expect(automationProviders.mock.calls).toEqual([[{ action: "read" }], [{ action: "read" }]]);
      expect(control.querySelector('[role="alert"]')).toBeNull();
      expect(control.querySelector('[role="status"]')?.textContent).toBe(t("mobile.automation.paused"));
      expect(button.textContent).toBe(t("mobile.automation.resume"));
      expect(button.title).toBe(t("automation.provider.resumeHint"));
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
