import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor, HostTransportStatus } from "../bridge/hostClients";
import { HostStatusBar } from "./HostStatusBar";

it.each(["ko", "en"] as const)("%s 같은 이름의 서버와 로컬 컴퓨터의 연결 상태를 구분한다", async language => {
  const previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = t("hosts.local");
  const hosts: HostDescriptor[] = [
    { host_id: "a", name: "build", direct_addr: "build-1:1234" },
    { host_id: "b", name: "build", direct_addr: "build-2:1234" },
    { host_id: "c", name: "build", direct_addr: "build-2:1234" },
    { host_id: "d", name: local, direct_addr: "remote:1234" },
  ].map(host => ({ ...host, color: "#123456", control_alive: true, data_alive: true }));
  const statuses: HostTransportStatus[] = ["local", "c", "b", "a"].map(hostId => ({
    hostId, controlAlive: true, dataAlive: hostId !== "b", daemonOutdated: false, error: null,
  }));
  const manager = {
    hosts: () => hosts, subscribe: () => () => {}, statuses: async () => statuses,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<HostStatusBar manager={manager} />); });
    const items = [...container.querySelectorAll(".hosts-status > span")];
    expect(items.map(item => item.textContent)).toEqual([
      `${local} · ${t("hosts.connected")}`,
      `build — build-1:1234 · ${t("hosts.connected")}`,
      `build — build-2:1234 (b) · ${t("hosts.notConnected")}`,
      `build — build-2:1234 (c) · ${t("hosts.connected")}`,
      `${local} — remote:1234 · ${t("hosts.loading")}`,
    ]);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    useI18nStore.setState({ language: previousLanguage });
  }
});

it.each([
  ["ko", "연결됨", "상태 조회 실패", "데몬 업데이트 필요"],
  ["en", "Connected", "Status check failed", "Daemon update needed"],
] as const)("%s shows each host's connection state as text", async (language, connected, failed, updateRequired) => {
  const previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const hosts: HostDescriptor[] = ["online", "offline", "outdated"].map((name) => ({
    host_id: name, name, direct_addr: `${name}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  const statuses: HostTransportStatus[] = [
    { hostId: "online", controlAlive: true, dataAlive: true, daemonOutdated: false, error: null },
    { hostId: "offline", controlAlive: true, dataAlive: false, daemonOutdated: false, error: "connection lost" },
    { hostId: "outdated", controlAlive: true, dataAlive: true, daemonOutdated: true, error: null },
  ];
  const manager = {
    hosts: () => hosts,
    subscribe: () => () => {},
    statuses: async () => statuses,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<HostStatusBar manager={manager} />); });
    const items = [...container.querySelectorAll<HTMLElement>(".hosts-status > span")];
    expect(items.map((item) => item.textContent)).toEqual([
      `online · ${connected}`,
      `offline · ${failed}`,
      `outdated · ${connected} · ${updateRequired}`,
    ]);
    expect(items[1].title).toBe("connection lost");
    expect(items[2].title).toBe(updateRequired);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    useI18nStore.setState({ language: previousLanguage });
  }
});
