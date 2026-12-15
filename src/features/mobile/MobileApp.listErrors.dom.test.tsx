import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));

it("keeps list errors separate and allows one launch at a time, including retries", async () => {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let failLaunch!: (error: Error) => void;
  const offline = {
    systemSnapshot: async () => { throw new Error("snapshot offline"); },
    hostInfo: () => new Promise<never>((_resolve, reject) => { failLaunch = reject; }),
  };
  const empty = {
    systemSnapshot: async () => ({ workloads: [] }),
    hostInfo: async () => ({ home_dir: "/home/test", os: "linux" }),
    workloadLaunch: vi.fn(async () => { throw new Error("launch failed"); }),
  };
  const hosts: HostDescriptor[] = ["offline", "empty"].map((id) => ({
    host_id: id, name: id, direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "offline", "empty"],
    get: (id: string) => id === "offline" ? offline : id === "empty" ? empty : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    const [offlineCard, emptyCard] = [...container.querySelectorAll<HTMLElement>(".mobile-host-card")];
    expect(offlineCard.textContent).toContain("snapshot offline");
    expect(emptyCard.textContent).toContain(t("mobile.noSessions"));

    act(() => { offlineCard.querySelector("button")!.click(); });
    const launching = offlineCard.querySelector("button")!;
    expect(launching.textContent).toBe(t("mobile.creatingTerminal"));
    expect(launching.getAttribute("aria-busy")).toBe("true");
    expect(offlineCard.textContent).toContain("snapshot offline");
    expect(offlineCard.textContent).not.toContain(t("mobile.loadingSessions"));
    await act(async () => { failLaunch(new Error("launch offline")); });
    expect([...offlineCard.querySelectorAll('[role="alert"]')].map((node) => node.textContent))
      .toEqual(["snapshot offline", "launch offline"]);
    expect(launching.textContent).toBe(t("mobile.newTerminal"));
    expect(launching.getAttribute("aria-busy")).toBe("false");

    const create = emptyCard.querySelector<HTMLButtonElement>("button.primary")!;
    let rejectCreation!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { rejectCreation = reject; });
    empty.workloadLaunch.mockReturnValueOnce(pending);
    await act(async () => { create.click(); create.click(); });
    expect(empty.workloadLaunch).toHaveBeenCalledTimes(1);
    expect(create.getAttribute("aria-disabled")).toBe("true");
    expect(launching.disabled).toBe(true);
    await act(async () => { create.click(); launching.click(); });
    expect(empty.workloadLaunch).toHaveBeenCalledTimes(1);
    expect(create.getAttribute("aria-busy")).toBe("true");
    await act(async () => rejectCreation(new Error("launch failed")));
    expect(emptyCard.textContent).toContain("launch failed");
    expect(emptyCard.textContent).toContain(t("mobile.noSessions"));
    expect(create.disabled).toBe(false);
    expect(create.getAttribute("aria-disabled")).toBe("false");
    expect(launching.disabled).toBe(false);
    await act(async () => { create.click(); });
    expect(empty.workloadLaunch).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});
