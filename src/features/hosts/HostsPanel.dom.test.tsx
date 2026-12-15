import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostsPanel } from "./HostsPanel";

it.each(["ko", "en"] as const)("%s 호스트 제거 버튼과 확인 단계의 대상을 구분한다", async (language) => {
  const hosts: HostDescriptor[] = [
    { host_id: "first", name: "Server", direct_addr: "10.0.0.1:47391", color: "red", control_alive: true, data_alive: true },
    { host_id: "second", name: "Server", direct_addr: "10.0.0.2:47391", color: "blue", control_alive: true, data_alive: true },
  ];
  const remove = vi.fn().mockResolvedValue(undefined);
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, remove } as unknown as HostClientManager;
  const client = {} as DaemonClient;
  const previousLanguage = useI18nStore.getState().language;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => useI18nStore.setState({ language }));
    await act(async () => root.render(<HostsPanel manager={manager} client={client} allowLocalRemote={false} />));
    const byName = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.getAttribute("aria-label") === name)!;
    const label = (key: string, item: HostDescriptor) => `${t(key)}: ${item.name} — ${item.direct_addr}`;
    expect(byName(label("hosts.remove", hosts[0]))).toBeDefined();
    expect(byName(label("hosts.remove", hosts[1]))).toBeDefined();
    act(() => byName(label("hosts.remove", hosts[1])).click());
    expect(remove).not.toHaveBeenCalled();
    expect(byName(label("settings.cancel", hosts[1]))).toBeDefined();
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeDefined();
    expect(byName(label("hosts.remove", hosts[0]))).toBeDefined();
    await act(async () => byName(label("hosts.confirmRemove", hosts[1])).click());
    expect(remove.mock.calls).toEqual([["second"]]);
  } finally {
    act(() => root.unmount());
    host.remove();
    act(() => useI18nStore.setState({ language: previousLanguage }));
    vi.unstubAllGlobals();
  }
});

it("빈 호스트 목록의 조회 실패에서 새로고침으로 기존 호스트를 복구한다", async () => {
  let hosts: HostDescriptor[] = [];
  const listeners = new Set<() => void>();
  const refresh = vi.fn()
    .mockRejectedValueOnce(new Error("daemon unavailable"))
    .mockImplementationOnce(async () => {
      hosts = [{ host_id: "server", name: "Server", direct_addr: "100.64.0.1:47391", color: "blue", control_alive: true, data_alive: true }];
      listeners.forEach(listener => listener());
    });
  const manager = {
    hosts: () => hosts, refresh,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
    expect(host.textContent).toContain(t("hosts.empty"));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === t("hosts.refresh"));
    expect(button).not.toBeUndefined();

    await act(async () => button!.click());
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain(t("hosts.empty"));
    expect(host.querySelectorAll(".host-row")).toHaveLength(1);
    expect(host.querySelector<HTMLInputElement>(".host-row input")?.value).toBe("Server");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("allows an already paired host to be added without another code", async () => {
  const add = vi.fn().mockResolvedValue(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const setInput = (label: string, value: string) => {
      const input = [...host.querySelectorAll("label")].find((item) => item.textContent?.includes(label))!.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => { setInput(t("hosts.endpointId"), "existing-host"); setInput(t("hosts.directAddress"), "127.0.0.1:47391"); });
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === t("hosts.add"))!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ host_id: "existing-host", pairing_code: "" }));
    // Tauri rejects with the plain error object, which is not an Error.
    add.mockRejectedValueOnce({ code: "DAEMON_UNAVAILABLE", message: "iroh connect failed: timeout", retryable: true });
    await act(async () => { setInput(t("hosts.endpointId"), "other-host"); setInput(t("hosts.directAddress"), "127.0.0.1:47391"); });
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("previews one invitation and sends only the connection fields on confirmation", async () => {
  const add = vi.fn().mockResolvedValue(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    const hostId = "AB".repeat(32);
    const enter = (end: number) => act(() => {
      const value = `IYAGI1/${hostId}/100.64.4.5:47391/ABCDEF23/${end}`;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    enter(Date.now() - 1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.expired"));
    expect(host.querySelector(".host-preview")).toBeNull();
    enter(Date.now() + 60000);
    expect(host.querySelector(".host-preview")?.textContent).toContain("100.64.4.5:47391");
    expect(add).not.toHaveBeenCalled();
    const connect = [...host.querySelectorAll("button")].find((button) => button.textContent === t("hosts.connect"))!;
    await act(async () => connect.click());
    expect(add.mock.calls).toEqual([[{ host_id: hostId.toLowerCase(), direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23" }]]);
    expect(input.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("copies the invitation for the bound port and clears it on cancellation", async () => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const expires = Date.now() + 300000;
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const invite = `IYAGI1/${host_id.toUpperCase()}/${address}/ABCDE234/${expires}`;
  let pending: number | null = null;
  const remotePairCancel = vi.fn(async () => { pending = null; });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id, host_name: "server", listen: "100.100.10.8:0",
      listener: { state: "open", address }, pairing_expires_at_ms: pending, connected_devices: [],
    }),
    remotePairBegin: async () => {
      pending = expires;
      return { code: "ABCDE234", host_id, host_name: "server", expires_at_ms: expires, listen: address, invite };
    },
    remotePairCancel,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    const press = async (key: string) => {
      const button = [...host.querySelectorAll("button")].find((item) => item.textContent === t(key))!;
      await act(async () => button.click());
    };
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await press("hosts.newPairing");
    await press("hosts.copyInvite");
    expect(writeText).toHaveBeenCalledWith(invite);
    await press("hosts.cancelInvite");
    expect(remotePairCancel).toHaveBeenCalledWith(expires);
    expect(host.querySelector(".pairing-offer")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
