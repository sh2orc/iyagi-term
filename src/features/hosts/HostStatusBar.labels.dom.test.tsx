import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor, HostTransportStatus } from "../bridge/hostClients";
import { HostStatusBar } from "./HostStatusBar";

it.each([
  ["ko", "연결됨", "연결 대기", "데몬 업데이트 필요"],
  ["en", "Connected", "Not connected", "Daemon update needed"],
] as const)("%s shows each host's connection state as text", async (language, connected, disconnected, updateRequired) => {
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
      `offline · ${disconnected}`,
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
