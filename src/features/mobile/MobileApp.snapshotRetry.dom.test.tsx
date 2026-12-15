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

it("retries only the failed host and keeps the other host's terminal list available", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finish!: (value: { workloads: never[] }) => void;
  const systemSnapshot = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const remote = { systemSnapshot };
  const other = { systemSnapshot: vi.fn()
    .mockResolvedValueOnce({ workloads: [{ workload_id: "w1", session_id: "s1", title: "Shell", state: "RUNNING" }] })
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
    await act(async () => retry.click());
    expect(systemSnapshot).toHaveBeenCalledTimes(2);
    expect(other.systemSnapshot).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".mobile-session-open")?.textContent).toContain("Shell");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("mobile.loadingSessions"));
    expect(document.activeElement).toBe(heading);
    const otherSession = host.querySelector<HTMLButtonElement>(".mobile-session-open")!;
    otherSession.focus();
    await act(async () => finish({ workloads: [] }));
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
