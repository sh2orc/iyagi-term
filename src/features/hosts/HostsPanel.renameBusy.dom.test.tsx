import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HostClientManager, type HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostsPanel } from "./HostsPanel";

it.each(["before edit listener", "before render", "after render", "after a late input"])("discards an old name edit on re-registration when blur fires %s", async timing => {
  const mini = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const rename = vi.fn();
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "hosts_list") return [mini] as T;
      if (command === "hosts_add") return { ...mini, host_id: args?.hostId } as T;
      if (command === "hosts_rename") {
        rename(args);
        return { ...mini, name: args?.name } as T;
      }
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => ({} as DaemonClient));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const field = () => container.querySelector<HTMLInputElement>('[data-host-id="mini"] input')!;
  const edit = (text: string) => act(() => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const register = (id: string) => act(async () => {
    await manager.add({ host_id: id, direct_addr: mini.direct_addr, pairing_code: "code" });
  });
  try {
    await manager.ready;
    if (timing === "before edit listener") {
      manager.subscribe(id => {
        if (id === "mini") field().blur();
      });
    }
    await act(async () => root.render(<HostsPanel manager={manager} client={manager.local} allowLocalRemote={false} />));
    edit("old edit");
    await register("other");
    expect(field().value).toBe("old edit");
    if (timing === "after a late input") {
      manager.subscribe(id => {
        if (id !== "mini") return;
        const input = field();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "late edit");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    if (timing === "before render") {
      const unsubscribe = manager.subscribe(() => field().blur());
      await register("mini");
      unsubscribe();
    } else {
      await register("mini");
      await act(async () => field().blur());
    }
    expect(rename).not.toHaveBeenCalled();
    expect(field().value).toBe("Mini");
    edit("new name");
    await act(async () => field().blur());
    expect(rename.mock.calls).toEqual([[{ hostId: "mini", name: "new name" }]]);
  } finally {
    act(() => root.unmount());
    container.remove();
    manager.dispose();
  }
});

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
    has: (id: string) => hosts.some(host => host.host_id === id),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh: async () => {}, rename,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const input = (id: string) => container.querySelector<HTMLInputElement>(`[data-host-id="${id}"] input`)!;
    const editAndBlur = (value: string, id = "a") => {
      const field = input(id);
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
    editAndBlur("other host", "b");
    await act(async () => pending[2].succeed());
    expect(input("a").value).toBe("second name");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("rename failed");
    expect(input("a").getAttribute("aria-describedby")).toBe(container.querySelector('[role="alert"]')!.id);
    expect(input("b").hasAttribute("aria-describedby")).toBe(false);
    editAndBlur("corrected name");
    expect(rename).toHaveBeenCalledTimes(4);
    expect(rename).toHaveBeenLastCalledWith("a", "corrected name");
    await act(async () => pending[3].succeed());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(input("a").hasAttribute("aria-describedby")).toBe(false);
    expect(input("a").value).toBe("corrected name");
    expect(input("a").disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
