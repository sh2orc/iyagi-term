import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor, HostTransportStatus } from "../bridge/hostClients";
import { HostStatusBar } from "./HostStatusBar";

it("does not replace a newer host status with an older polling response", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host: HostDescriptor = {
    host_id: "host-a", name: "Server", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  };
  const hosts = [host];
  const pending: Array<(status: HostTransportStatus[]) => void> = [];
  const manager = {
    hosts: () => hosts,
    subscribe: () => () => {},
    statuses: () => new Promise<HostTransportStatus[]>((resolve) => pending.push(resolve)),
  } as unknown as HostClientManager;
  const status = (connected: boolean): HostTransportStatus => ({
    hostId: "host-a", controlAlive: connected, dataAlive: connected,
    daemonOutdated: false, error: null,
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostStatusBar manager={manager} />));
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(pending).toHaveLength(2);
    expect(container.textContent).toContain(`Server · ${t("hosts.loading")}`);
    expect(container.querySelector(".host-connected, .host-disconnected")).toBeNull();
    await act(async () => { pending[1]([status(true)]); });
    expect(container.textContent).not.toContain(t("hosts.loading"));
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    await act(async () => { pending[0]([status(false)]); });
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    expect(container.querySelector(".host-disconnected")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(container.querySelector(".host-connected")?.textContent).toContain("Server");
    await act(async () => { pending[2]([status(false)]); });
    expect(container.querySelector(".host-disconnected")?.textContent).toContain("Server");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
