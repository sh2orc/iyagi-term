import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor, HostTransportStatus } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostsPanel } from "./HostsPanel";

it("호스트 100개의 연결 상태는 한 번만 색인하고 제거 확인을 열 때 다시 읽지 않는다", async () => {
  const hosts = Array.from({ length: 100 }, (_, i): HostDescriptor => ({
    host_id: "host-" + i, name: "Server " + i, direct_addr: "127.0.0.1:" + (10000 + i),
    color: "blue", control_alive: true, data_alive: true,
  }));
  let reads = 0;
  const statuses = hosts.map(({ host_id }, i): HostTransportStatus => ({
    get hostId() { reads++; return host_id; },
    controlAlive: i !== 2, dataAlive: i !== 0 && i !== 2, daemonOutdated: i === 1,
    error: i === 2 ? "Host status timed out" : null,
  })).reverse();
  const listeners = new Set<() => void>();
  const manager = {
    hosts: () => hosts,
    has: (id: string) => hosts.some(host => host.host_id === id),
    refresh: async () => {},
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    statuses: vi.fn().mockResolvedValueOnce(statuses).mockResolvedValue([]),
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const state = (i: number) => container.querySelector(`[data-host-id="host-${i}"] .host-state`)?.textContent;
    expect(state(0)).toBe(t("hosts.notConnected"));
    expect(state(1)).toBe(t("hosts.updateRequired"));
    expect(state(2)).toBe(t("hosts.statusFailed"));
    expect(state(99)).toBe(t("hosts.connected"));
    const initialReads = reads;
    reads = 0;
    act(() => container.querySelector<HTMLButtonElement>('.host-row > button:last-child')!.click());
    expect(container.querySelector(".host-row .danger")).not.toBeNull();
    expect({ initialReads, confirmationReads: reads }).toEqual({ initialReads: hosts.length, confirmationReads: 0 });

    // 새 응답에서 상태가 빠지면 등록 정보의 연결 상태로 돌아간다.
    await act(async () => { listeners.forEach(listener => listener()); });
    expect(state(0)).toBe(t("hosts.connected"));
    expect(state(1)).toBe(t("hosts.connected"));
    expect(state(2)).toBe(t("hosts.connected"));
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
