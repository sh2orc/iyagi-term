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
