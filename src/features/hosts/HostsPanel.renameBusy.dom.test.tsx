import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostsPanel } from "./HostsPanel";

it("prevents a second host name edit from being silently dropped while a save is pending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: `${id}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  const listeners = new Set<() => void>();
  const pending: Array<{ succeed(): void; fail(): void }> = [];
  const rename = vi.fn((id: string, name: string) => new Promise<void>((resolve, reject) => {
    pending.push({
      succeed() {
        hosts = hosts.map((host) => host.host_id === id ? { ...host, name } : host);
        listeners.forEach((listener) => listener());
        resolve();
      },
      fail() { reject(new Error("rename failed")); },
    });
  }));
  const manager = {
    hosts: () => hosts,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh: async () => {}, rename,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const input = (id: string) => container.querySelector<HTMLInputElement>(`[data-host-id="${id}"] input`)!;
    const editAndBlur = (value: string) => {
      const field = input("a");
      act(() => {
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => field.blur());
    };

    editAndBlur("first name");
    expect(rename).toHaveBeenCalledWith("a", "first name");
    expect(input("a").disabled).toBe(true);
    expect(input("b").disabled).toBe(true);
    await act(async () => pending[0].succeed());
    expect(input("a").disabled).toBe(false);
    expect(input("a").value).toBe("first name");
    expect(input("b").disabled).toBe(false);

    editAndBlur("second name");
    expect(input("a").disabled).toBe(true);
    await act(async () => pending[1].fail());
    expect(input("a").disabled).toBe(false);
    expect(input("a").value).toBe("second name");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("rename failed");
    editAndBlur("second name");
    expect(rename).toHaveBeenCalledTimes(3);
    await act(async () => pending[2].succeed());
    expect(input("a").value).toBe("second name");
    expect(input("a").disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
