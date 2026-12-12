import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));

it.each(["ko", "en"] as const)("shows localized workload states on mobile in %s", async (language) => {
  const previousLanguage = useI18nStore.getState().language;
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const remote = { systemSnapshot: async () => ({ workloads: [
    { workload_id: "work-a", session_id: "session-a", title: "one", state: "RUNNING", agent: null },
    { workload_id: "work-b", session_id: "session-b", title: "two", state: "FAILED", agent: null },
  ] }) };
  const hosts: HostDescriptor[] = [{
    host_id: "remote", name: "Remote", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  }];
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => useI18nStore.setState({ language }));
    await act(async () => root.render(<MobileApp manager={manager} />));
    const rows = [...host.querySelectorAll(".mobile-session-open small")];
    expect(rows.map((row) => row.textContent)).toEqual([
      `shell · ${t("monitor.state.running")}`,
      `shell · ${t("monitor.state.failed")}`,
    ]);
  } finally {
    await act(async () => root.unmount());
    act(() => useI18nStore.setState({ language: previousLanguage }));
    local.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});
