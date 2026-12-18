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

it("distinguishes loading and failed host snapshots from an empty terminal list", async () => {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  let finish!: (snapshot: { workloads: never[] }) => void;
  let fail!: (error: Error) => void;
  const remoteA = { systemSnapshot: () => new Promise<{ workloads: never[] }>((resolve) => { finish = resolve; }) };
  const remoteB = { systemSnapshot: () => new Promise<never>((_resolve, reject) => { fail = reject; }) };
  const hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: "127.0.0.1:1234", color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = {
    local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "a", "b"],
    get: (id: string) => id === "a" ? remoteA : id === "b" ? remoteB : local,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    const cards = [...container.querySelectorAll(".mobile-host-card")];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.textContent).toContain(t("mobile.loadingSessions"));
      expect(card.textContent).not.toContain(t("mobile.noSessions"));
    }
    const status = '.mobile-session-list [role="status"]';
    const loading = cards[0].querySelector(status);
    expect(loading?.textContent).toBe(t("mobile.loadingSessions"));
    await act(async () => {
      finish({ workloads: [] });
      fail(new Error("host offline"));
    });
    expect(cards[0].querySelector(status)).toBe(loading);
    expect(loading?.textContent).toContain(t("mobile.noSessions"));
    expect(loading?.textContent).toContain(t("mobile.newTerminal"));
    expect(cards[1].querySelector(status)).toBeNull();
    expect(cards[0].textContent).not.toContain(t("mobile.loadingSessions"));
    expect(cards[1].querySelector('[role="alert"]')?.textContent).toBe("host offline");
    expect(cards[1].textContent).not.toContain(t("mobile.noSessions"));
    expect(cards[1].textContent).not.toContain(t("mobile.loadingSessions"));
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});
