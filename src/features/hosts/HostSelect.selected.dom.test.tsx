import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { HostSelect } from "./HostSelect";

it("exposes the full selected host label when the select is narrow", async () => {
  const hosts: HostDescriptor[] = ["host-a", "host-b"].map((host_id) => ({
    host_id, name: "Long shared host name", direct_addr: "127.0.0.1:1234",
    color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = { hosts: () => hosts, subscribe: () => () => {} } as unknown as HostClientManager;
  function Picker() {
    const [value, setValue] = useState("host-a");
    return <HostSelect manager={manager} value={value} onChange={setValue} />;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<Picker />));
    const select = host.querySelector("select")!;
    const detail = () => document.getElementById(select.getAttribute("aria-describedby") ?? "");
    expect(select.title).toBe("Long shared host name — 127.0.0.1:1234 (host-a)");
    expect(detail()?.textContent).toBe("Long shared host name · 127.0.0.1:1234 · host-a");
    expect(detail()?.hasAttribute("hidden")).toBe(false);
    select.focus();
    expect(document.activeElement).toBe(select);
    await act(async () => {
      select.value = "host-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.title).toBe("Long shared host name — 127.0.0.1:1234 (host-b)");
    expect(detail()?.textContent).toBe("Long shared host name · 127.0.0.1:1234 · host-b");
    await act(async () => {
      select.value = "local";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.hasAttribute("title")).toBe(false);
    expect(select.hasAttribute("aria-describedby")).toBe(false);
    expect(host.querySelector(".host-select-detail")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
