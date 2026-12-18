import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { formatHostLabel, HostSelect } from "./HostSelect";

it("distinguishes identically named hosts without changing their selection values", async () => {
  const makeHost = (host_id: string, name: string, direct_addr: string): HostDescriptor => ({
    host_id, name, direct_addr, color: "#123456", control_alive: true, data_alive: true,
  });
  const hosts = [
    makeHost("host-a", "Server", "100.64.0.1:1234"),
    makeHost("host-b", "Server", "100.64.0.2:1234"),
    makeHost("host-c", "Shared", "127.0.0.1:1234"),
    makeHost("host-d", "Shared", "127.0.0.1:1234"),
    makeHost("host-e", t("hosts.local"), "100.64.0.3:1234"),
    makeHost("host-h", "Server — 100.64.0.1:1234", "100.64.0.8:1234"),
    makeHost("host-f", "Unique", "100.64.0.4:1234"),
    makeHost("host-g", t("hosts.auto"), "100.64.0.5:1234"),
  ];
  const manager = { hosts: () => hosts, subscribe: () => () => {} } as unknown as HostClientManager;
  const onChange = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostSelect manager={manager} value="local" onChange={onChange} allowAuto />));
    const select = container.querySelector("select")!;
    const label = (id: string) => [...select.options].find((option) => option.value === id)?.textContent;
    expect(label("host-a")).not.toBe(label("host-h"));
    expect(label("host-a")).toBe("Server — 100.64.0.1:1234 (host-a)");
    expect(label("host-h")).toBe("Server — 100.64.0.1:1234");
    expect(formatHostLabel(hosts[0], hosts, [t("hosts.local")])).toBe(label("host-a"));
    expect(label("host-b")).toBe("Server — 100.64.0.2:1234");
    expect(label("host-c")).toBe("Shared — 127.0.0.1:1234 (host-c)");
    expect(label("host-d")).toBe("Shared — 127.0.0.1:1234 (host-d)");
    expect(label("host-e")).toBe(`${t("hosts.local")} — 100.64.0.3:1234`);
    expect(label("host-f")).toBe("Unique");
    expect(label("host-g")).toBe(`${t("hosts.auto")} — 100.64.0.5:1234`);
    await act(async () => {
      select.value = "host-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("host-b");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("builds duplicate labels in linear work and reuses them when switching the launch host", () => {
  let reads = 0;
  let hosts: HostDescriptor[] = Array.from({ length: 400 }, (_, i) => ({
    host_id: String(i), get name() { reads++; return "Worker"; },
    direct_addr: "server:" + Math.floor(i / 2), color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = { hosts: () => hosts, subscribe: () => () => {} } as unknown as HostClientManager;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (value: string) => act(() => {
    root.render(<HostSelect manager={manager} value={value} onChange={vi.fn()} allowAuto />);
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    render("local");
    const initial = reads;
    render("399");
    const selection = reads - initial;
    expect(container.querySelector("select")!.title).toBe("Worker — server:199 (399)");
    expect(initial).toBeLessThanOrEqual(4 * hosts.length);
    expect(selection).toBeLessThanOrEqual(2);

    hosts = hosts.slice(-1);
    render("399");
    expect(container.querySelector("select")!.title).toBe("Worker");
    expect(container.querySelector('option[value="398"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
