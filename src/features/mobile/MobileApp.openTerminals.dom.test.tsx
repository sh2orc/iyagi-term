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

vi.mock("./MobileTerminal", () => ({
  MobileTerminal: ({ title, onClose }: { title: string; onClose: () => void }) => (
    <section data-testid="terminal"><span>{title}</span><button onClick={onClose}>home</button></section>
  ),
}));

it("keeps mobile terminals available after returning home and switches between them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [
    { workload_id: "w1", session_id: "s1", title: "one", state: "RUNNING", agent: null },
    { workload_id: "w2", session_id: "s2", title: "two", state: "RUNNING", agent: null },
  ] }) };
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local, subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    const open = (index: number) => act(() => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[index].click());
    const back = async () => act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    open(0);
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("one");
    container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.focus();
    await back();
    const reopened = container.querySelector<HTMLButtonElement>(".mobile-open-terminal")!;
    expect(document.activeElement).toBe(reopened);
    expect(container.querySelector(".mobile-open-tabs")?.textContent).toContain("one");
    open(1);
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("two");
    await back();
    expect(container.querySelectorAll(".mobile-open-terminal")).toHaveLength(2);
    act(() => container.querySelectorAll<HTMLButtonElement>(".mobile-open-terminal")[1].click());
    const touch = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", { value: [{ clientX: x }] });
      container.querySelector(".mobile-app")!.dispatchEvent(event);
    };
    act(() => touch("touchstart", 100));
    act(() => touch("touchend", 180));
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("one");
    await back();
    const remove = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t("mobile.removeOpenTerminal", { name: "Remote · one" })}"]`,
    )!;
    act(() => remove.click());
    expect(container.querySelectorAll(".mobile-open-terminal")).toHaveLength(1);
    expect(document.activeElement).toBe(container.querySelector(".mobile-open-terminal"));
    expect(container.querySelector(".mobile-open-tabs")?.textContent).toContain("two");
    expect(container.querySelectorAll(".mobile-session-open")).toHaveLength(2);
  } finally {
    await act(async () => { root.unmount(); });
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("closes the terminals of a removed host instead of going blank", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const host = (id: string): HostDescriptor => ({ host_id: id, name: id, direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true });
  let hosts = [host("removed"), host("kept")];
  let changed = () => undefined as void;
  const remote = (session: string) => ({ systemSnapshot: async () => ({ workloads: [
    { workload_id: `w-${session}`, session_id: session, title: session, state: "RUNNING", agent: null },
  ] }) });
  const clients = new Map<string, unknown>([["local", local], ["removed", remote("gone")], ["kept", remote("here")]]);
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => [...clients.keys()],
    get: (id: string) => { if (!clients.has(id)) throw new Error(`Unknown host: ${id}`); return clients.get(id); },
    subscribe: (listener: () => void) => { changed = listener; return () => undefined; },
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    const sessions = () => [...container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")];
    act(() => sessions().find((button) => button.textContent?.includes("here"))!.click());
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    act(() => sessions().find((button) => button.textContent?.includes("gone"))!.click());
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("gone");
    await act(async () => { clients.delete("removed"); hosts = [host("kept")]; changed(); });
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    const open = [...container.querySelectorAll(".mobile-open-terminal")].map((button) => button.textContent);
    expect(open).toEqual(["kept · here"]);
    const kept = container.querySelector(".mobile-open-terminal");
    expect(document.activeElement).toBe(kept);
    await act(async () => {
      clients.set("removed", remote("gone"));
      hosts = [host("removed"), host("kept")];
      changed();
    });
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    expect(container.querySelectorAll(".mobile-open-terminal")).toHaveLength(1);
    expect(document.activeElement).toBe(kept);
  } finally {
    await act(async () => { root.unmount(); });
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});
