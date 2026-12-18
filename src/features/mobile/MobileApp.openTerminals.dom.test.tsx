import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { MockDaemonClient } from "../daemon/mockClient";
import { currentPlatform } from "../terminal/shortcuts";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: vi.fn(() => "android"),
}));

vi.mock("./MobileTerminal", () => ({
  MobileTerminal: ({ displayTitle, onClose }: { displayTitle: string; onClose: () => void }) => (
    <section data-testid="terminal"><span>{displayTitle}</span><button onClick={onClose}>home</button></section>
  ),
}));

it.each(["two", "one"])("keeps open terminals distinguishable after returning home (second title: %s)", async second => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  const remote = { systemSnapshot: async () => ({ workloads: [
    { workload_id: "w1", session_id: "s1", title: "one", state: "RUNNING", agent: null },
    { workload_id: "w2", session_id: "s2", title: second, state: "RUNNING", agent: null },
  ] }) };
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local, subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const originalTitle = document.title;
  const checkPage = (name: string) => {
    expect(document.title).toBe(`${name} — IYAGI Terminal`);
    const main = container.querySelectorAll('main, [role="main"]');
    expect(main).toHaveLength(1);
    expect(main[0].getAttribute("aria-label")).toBe(name);
  };
  try {
    document.title = "Previous tab — IYAGI Terminal";
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    checkPage(t("mobile.homeHint"));
    const open = (index: number) => act(async () => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")[index].click());
    const back = async () => act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    await open(0);
    checkPage("Remote · one");
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("one");
    container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.focus();
    await back();
    checkPage(t("mobile.homeHint"));
    const rows = () => container.querySelectorAll<HTMLButtonElement>(".mobile-session-open");
    expect(document.activeElement).toBe(rows()[0]);
    expect(container.querySelector(".mobile-open-tabs")?.textContent).toContain("one");
    await open(1);
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain(second);
    await back();
    const nav = container.querySelector("nav.mobile-open-tabs")!;
    expect(nav.getAttribute("aria-label")).toBe(t("mobile.openTerminals"));
    const tabs = [...nav.querySelectorAll<HTMLButtonElement>(".mobile-open-terminal")];
    const names = tabs.map(tab => tab.textContent!);
    expect(names).toEqual(second === "one" ? ["Remote · #1 one", "Remote · #2 one"] : ["Remote · one", "Remote · two"]);
    expect(document.activeElement).toBe(rows()[1]);
    for (const tab of tabs) {
      expect(tab.tabIndex).toBe(0);
      expect(tab.nextElementSibling?.getAttribute("aria-label")).toBe(t("mobile.removeOpenTerminal", { name: tab.textContent! }));
    }
    // happy-dom does not synthesize a native button click on Enter.
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { if (tabs[1].dispatchEvent(enter)) tabs[1].click(); });
    expect(container.querySelector(".mobile-open-tabs")).toBeNull();
    checkPage(names[1]);
    expect(container.querySelector('[data-testid="terminal"] span')?.textContent).toBe(names[1].slice("Remote · ".length));
    const touch = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", { value: [{ clientX: x }] });
      container.querySelector(".mobile-app")!.dispatchEvent(event);
    };
    act(() => touch("touchstart", 100));
    act(() => touch("touchend", 180));
    checkPage(names[0]);
    expect(container.querySelector('[data-testid="terminal"] span')?.textContent).toBe(names[0].slice("Remote · ".length));
    await back();
    checkPage(t("mobile.homeHint"));
    expect(document.activeElement).toBe(container.querySelector(".mobile-open-terminal"));
    const remove = container.querySelector<HTMLButtonElement>(
      `[aria-label="${t("mobile.removeOpenTerminal", { name: names[0] })}"]`,
    )!;
    act(() => remove.click());
    expect(container.querySelectorAll(".mobile-open-terminal")).toHaveLength(1);
    expect(document.activeElement).toBe(container.querySelector(".mobile-open-terminal"));
    expect(container.querySelector(".mobile-open-terminal")?.textContent).toBe(`Remote · ${second}`);
    expect(container.querySelectorAll(".mobile-session-open")).toHaveLength(2);
  } finally {
    await act(async () => { root.unmount(); });
    document.title = originalTitle;
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["terminal", "home"] as const)("returns focus to the remaining terminal when a host is removed from %s", async screen => {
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
    refresh: async () => undefined,
    get: (id: string) => { if (!clients.has(id)) throw new Error(`Unknown host: ${id}`); return clients.get(id); },
    subscribe: (listener: () => void) => { changed = listener; return () => undefined; },
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<MobileApp manager={manager} />); });
    const sessions = () => [...container.querySelectorAll<HTMLButtonElement>(".mobile-session-open")];
    await act(async () => sessions().find((button) => button.textContent?.includes("here"))!.click());
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
    act(() => sessions().find((button) => button.textContent?.includes("gone"))!.click());
    expect(container.querySelector('[data-testid="terminal"]')?.textContent).toContain("gone");
    if (screen === "home") {
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click(); });
      const remove = container.querySelector<HTMLButtonElement>(".mobile-open-tab:last-child button:last-child")!;
      remove.focus();
      expect(document.activeElement).toBe(remove);
    }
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
    await act(async () => {
      hosts = [];
      changed();
      // 마지막 호스트가 사라지면 지연 로드되는 관리 패널까지 렌더링한다.
      await import("../hosts/HostsPanel");
    });
    expect(document.activeElement).toBe(container.querySelector(".mobile-home-header h1"));
  } finally {
    await act(async () => { root.unmount(); });
    local.dispose();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a local launch pending across a home round trip and allows retry after failure", async () => {
  vi.mocked(currentPlatform).mockReturnValue("linux");
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts: HostDescriptor[] = [];
  let fail!: (error: Error) => void;
  const client = {
    systemSnapshot: async () => ({ workloads: [
      { workload_id: "work", session_id: "existing", title: "existing shell", state: "RUNNING", agent: null },
    ] }),
    hostInfo: vi.fn().mockResolvedValue({ home_dir: "/home/test", os: "linux" }),
    hostListShells: () => local.hostListShells(),
    workloadLaunch: vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue({ session_id: "new" }),
  };
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local"],
    get: () => client, subscribe: () => () => undefined, subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const create = () => container.querySelector<HTMLButtonElement>(".mobile-host-card button.primary")!;
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    client.hostInfo.mockResolvedValueOnce({ home_dir: "", os: "linux" });
    await act(async () => create().click());
    expect(container.textContent).toContain(t("mobile.launchUnavailable"));
    expect(client.workloadLaunch).not.toHaveBeenCalled();
    await act(async () => create().click());
    expect(create().getAttribute("aria-busy")).toBe("true");
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-session-open")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="terminal"] button')!.click());
    expect(create().getAttribute("aria-busy")).toBe("true");
    await act(async () => create().click());
    expect(client.workloadLaunch).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("launch failed")));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("launch failed");
    expect(create().getAttribute("aria-disabled")).toBe("false");
    await act(async () => create().click());
    expect(client.workloadLaunch).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="terminal"] span')?.textContent).toContain("bash");
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
    vi.mocked(currentPlatform).mockReturnValue("android");
  }
});

it("keeps the chosen session active when a mobile terminal launch finishes late", async () => {
  const local = new MockDaemonClient({ resourceIntervalMs: 0 });
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  let finish!: (result: { session_id: string }) => void;
  const remote = {
    systemSnapshot: async () => ({ workloads: [
      { workload_id: "work", session_id: "existing", title: "existing shell", state: "RUNNING", agent: null },
    ] }),
    hostInfo: async () => ({ home_dir: "/home/test", os: "linux" }),
    workloadLaunch: vi.fn(() => new Promise<{ session_id: string }>(resolve => { finish = resolve; })),
  };
  const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
    get: (id: string) => id === "remote" ? remote : local, subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MobileApp manager={manager} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-host-card button.primary")!.click());
    expect(remote.workloadLaunch).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLButtonElement>(".mobile-session-open")!.click());
    const terminal = container.querySelector('[data-testid="terminal"]')!;
    expect(terminal.textContent).toContain("existing shell");
    await act(async () => finish({ session_id: "new" }));
    expect(container.querySelector('[data-testid="terminal"]')).toBe(terminal);
    await act(async () => terminal.querySelector("button")!.click());
    const tabs = container.querySelectorAll<HTMLButtonElement>(".mobile-open-terminal");
    expect(tabs).toHaveLength(2);
    act(() => tabs[1].click());
    expect(container.querySelector('[data-testid="terminal"] span')!.textContent).not.toBe("existing shell");
    expect(remote.workloadLaunch).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    local.dispose();
    container.remove();
  }
});

it.each(["removed", "replaced", "late error"] as const)(
  "discards a mobile launch when the original host client is gone (%s)", async scenario => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const host: HostDescriptor = { host_id: "remote", name: "Remote", direct_addr: "host:1234",
      color: "#123456", control_alive: true, data_alive: true };
    let hosts = [host];
    let finish!: () => void;
    const original = {
      systemSnapshot: async () => ({ workloads: [] }),
      hostInfo: async () => ({ home_dir: "/home/test", os: "linux" }),
      hostListShells: vi.fn(() => new Promise<never[]>((resolve, reject) => {
        finish = () => scenario === "late error" ? reject(new Error("old client failed")) : resolve([]);
      })),
      workloadLaunch: vi.fn(async () => ({ session_id: "old" })),
    };
    const replacement = { ...original, workloadLaunch: vi.fn(async () => ({ session_id: "new" })) };
    const clients = new Map<string, unknown>([["local", local], ["remote", original]]);
    const listeners = new Set<() => void>();
    const manager = { local, ready: Promise.resolve(), refresh: async () => {}, hosts: () => hosts, hostIds: () => [...clients.keys()],
      get: (id: string) => { if (!clients.has(id)) throw new Error("Unknown host"); return clients.get(id); },
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      subscribeEvents: () => () => undefined } as unknown as HostClientManager;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => root.render(<MobileApp manager={manager} />));
      const create = () => container.querySelector<HTMLButtonElement>(".mobile-host-card button.primary")!;
      await act(async () => create().click());
      expect(original.hostListShells).toHaveBeenCalledTimes(1);
      await act(async () => {
        clients.delete("remote");
        hosts = [];
        listeners.forEach(listener => listener());
      });
      if (scenario !== "removed") {
        await act(async () => {
          clients.set("remote", replacement);
          hosts = [host];
          listeners.forEach(listener => listener());
        });
      }
      await act(async () => finish());
      expect(original.workloadLaunch).not.toHaveBeenCalled();
      expect(replacement.workloadLaunch).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
      expect(container.textContent).not.toContain("old client failed");
      if (scenario !== "removed") expect(create().getAttribute("aria-busy")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  },
);

it.each(["shell discovery", "launch success", "launch failure"] as const)(
  "isolates mobile launch across same-client re-registration during %s", async phase => {
    const local = new MockDaemonClient({ resourceIntervalMs: 0 });
    const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
      color: "#123456", control_alive: true, data_alive: true }];
    let registration = Symbol();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const remote = {
      systemSnapshot: async () => ({ workloads: [] }),
      hostInfo: async () => ({ home_dir: "/home/test", os: "linux" }),
      hostListShells: vi.fn(async () => [] as string[]),
      workloadLaunch: vi.fn(async () => ({ session_id: "new" })),
    };
    if (phase === "shell discovery") {
      remote.hostListShells.mockImplementationOnce(async () => { await pending; return []; });
    } else {
      remote.workloadLaunch.mockImplementationOnce(async () => {
        await pending;
        if (phase === "launch failure") throw new Error("old launch failed");
        return { session_id: "old" };
      });
    }
    const manager = { local, ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["local", "remote"],
      get: (id: string) => id === "remote" ? remote : local, registrationToken: () => registration,
      subscribe: () => () => undefined, subscribeEvents: () => () => undefined } as unknown as HostClientManager;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const create = () => container.querySelector<HTMLButtonElement>(".mobile-host-card button.primary")!;
    try {
      await act(async () => root.render(<MobileApp manager={manager} />));
      await act(async () => create().click());
      const sent = phase === "shell discovery" ? 0 : 1;
      expect(remote.hostListShells).toHaveBeenCalledOnce();
      expect(remote.workloadLaunch).toHaveBeenCalledTimes(sent);
      registration = Symbol();
      await act(async () => finish());
      expect(remote.workloadLaunch).toHaveBeenCalledTimes(sent);
      expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
      expect(container.textContent).not.toContain("old launch failed");
      expect(create().disabled).toBe(false);
      await act(async () => create().click());
      expect(remote.workloadLaunch).toHaveBeenCalledTimes(sent + 1);
      expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      local.dispose();
      container.remove();
    }
  },
);
