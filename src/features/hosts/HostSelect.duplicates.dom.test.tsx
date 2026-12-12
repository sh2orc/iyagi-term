import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { HostSelect } from "./HostSelect";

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
    expect(label("host-a")).toBe("Server — 100.64.0.1:1234");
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
