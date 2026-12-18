import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { HostClientManager } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostDiagnostics } from "./HostDiagnostics";

it.each([false, true])("보고서 복사 실패 시 복사 버튼에 남은 초점만 수동 복사 칸으로 옮긴다 (다른 곳으로 이동: %s)", async moved => {
  const host = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const client = {
    hostInfo: async () => ({ os: "macos", arch: "aarch64", daemon_build: "test" }),
    transportStatus: async () => ({ controlAlive: true, dataAlive: true, daemonOutdated: false }),
  };
  const manager = {
    get: () => client, has: () => true, subscribe: () => () => undefined, refresh: async () => undefined,
  } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let deny!: () => void;
  const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementationOnce(() =>
    new Promise<void>((_, reject) => { deny = () => reject(new Error("denied")); })
  ).mockResolvedValue(undefined);
  try {
    await act(async () => root.render(<HostDiagnostics manager={manager} host={host} disabled={false} />));
    const probe = container.querySelector("button")!;
    await act(async () => probe.click());
    const copy = [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.copyReport"))!;
    copy.focus();
    act(() => copy.click());
    if (moved) probe.focus();
    await act(async () => deny());
    const manual = container.querySelector("textarea")!;
    expect(manual.readOnly).toBe(true);
    expect(manual.value).toBe(write.mock.calls[0][0]);
    expect(document.activeElement).toBe(moved ? probe : manual);
    if (moved) manual.focus();
    expect([manual.selectionStart, manual.selectionEnd]).toEqual([0, manual.value.length]);
    expect(document.getElementById(manual.getAttribute("aria-describedby")!)?.textContent).toBe(t("hosts.reportCopy.failed"));
    copy.focus();
    await act(async () => copy.click());
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).toContain(t("hosts.reportCopy.copied"));
    expect(document.activeElement).toBe(copy);
  } finally {
    write.mockRestore();
    act(() => root.unmount());
    container.remove();
  }
});

it("재등록 직후 이전 진단 화면의 재접속·조회·보고서 복사를 차단하고 새 진단을 허용한다", async () => {
  const host = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const client = {
    hostInfo: vi.fn().mockResolvedValue({ os: "macos", arch: "aarch64", daemon_build: "test" }),
    transportStatus: vi.fn().mockResolvedValue({ controlAlive: true, dataAlive: false, daemonOutdated: false }),
    reconnectTransport: vi.fn(),
  };
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string) => {
      if (command === "hosts_list") return [host] as T;
      if (command === "hosts_add") return host as T;
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => client as unknown as DaemonClient);
  const container = document.createElement("div");
  const root = createRoot(container);
  const retry = () => [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.redial"))!;
  const copy = () => [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.copyReport"))!;
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await manager.ready;
    manager.subscribe(id => {
      if (id !== host.host_id) return;
      copy().click();
      retry().click();
      container.querySelector("button")!.click();
    });
    await act(async () => root.render(<HostDiagnostics manager={manager} host={host} disabled={false} />));
    await act(async () => container.querySelector("button")!.click());
    await act(async () => { await manager.add({ host_id: host.host_id, direct_addr: host.direct_addr, pairing_code: "code" }); });
    expect(client.reconnectTransport).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(client.hostInfo).toHaveBeenCalledOnce();
    expect(container.querySelector(".host-probe")).toBeNull();
    client.hostInfo.mockResolvedValue({ os: "macos", arch: "aarch64", daemon_build: "new-build" });
    await act(async () => container.querySelector("button")!.click());
    await act(async () => retry().click());
    expect(client.reconnectTransport).toHaveBeenCalledOnce();
    expect(client.hostInfo).toHaveBeenCalledTimes(3);
    await act(async () => copy().click());
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("new-build"));
  } finally {
    writeText.mockRestore();
    act(() => root.unmount());
    manager.dispose();
  }
});

it.each([
  ["직접 등록", "진행 중"], ["직접 등록", "완료"],
  ["목록 복원", "진행 중"], ["목록 복원", "완료"],
])("같은 주소로 재등록하면 이전 연결의 진단을 폐기한다 (%s, %s)", async (mode, phase) => {
  const mini = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const info = { os: "macos", arch: "aarch64", daemon_build: "old-build" };
  let finish!: () => void;
  const pending = new Promise<typeof info>(resolve => { finish = () => resolve(info); });
  const transportStatus = vi.fn().mockResolvedValue({ controlAlive: true, dataAlive: true, daemonOutdated: false });
  const client = {
    hostInfo: vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ...info, daemon_build: "new-build" }),
    transportStatus,
  } as unknown as DaemonClient;
  let listed = true;
  const manager = new HostClientManager({} as DaemonClient, {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "hosts_list") return (listed ? [mini] : []) as T;
      if (command === "hosts_add") return { ...mini, host_id: args?.hostId } as T;
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => client);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const register = (id: string) => act(async () => {
    await manager.add({ host_id: id, direct_addr: mini.direct_addr, pairing_code: "code" });
  });
  try {
    await manager.ready;
    await act(async () => root.render(<HostDiagnostics manager={manager} host={mini} disabled={false} />));
    const probe = container.querySelector("button")!;
    await act(async () => probe.click());
    if (phase === "완료") {
      await act(async () => finish());
      await register("other");
      expect(container.textContent).toContain("old-build");
    }
    if (mode === "목록 복원") {
      await act(async () => { await manager.refresh(); });
      if (phase === "완료") expect(container.textContent).toContain("old-build");
      else expect(probe.disabled).toBe(true);
      await act(async () => {
        listed = false;
        await manager.refresh();
        listed = true;
        await manager.refresh();
      });
      expect(manager.get("mini")).toBe(client);
    } else {
      await register("mini");
    }
    expect(container.querySelector(".host-probe")).toBeNull();
    expect(probe.disabled).toBe(false);
    await act(async () => probe.click());
    expect(container.textContent).toContain("new-build");
    await act(async () => finish());
    // 이전 등록의 hostInfo가 뒤늦게 끝나도 새 연결의 상태를 추가로 조회하지 않는다.
    expect(transportStatus).toHaveBeenCalledTimes(phase === "완료" ? 2 : 1);
    expect(container.textContent).not.toContain("old-build");
    expect(container.textContent).toContain("new-build");
  } finally {
    finish();
    act(() => root.unmount());
    container.remove();
    manager.dispose();
  }
});

it.each(["진단", "재접속"])("%s 중 호스트 전환 시 새 진단을 즉시 허용하고 이전 응답을 무시한다", async phase => {
  const host = { host_id: "a", name: "A", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const healthy = { controlAlive: true, dataAlive: true, daemonOutdated: false };
  const info = { os: "macos", arch: "aarch64", daemon_build: "old-build" };
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  const previous = {
    hostInfo: vi.fn(async () => info),
    transportStatus: vi.fn(async () => {
      if (phase === "진단") await delayed;
      return { ...healthy, dataAlive: false };
    }),
    reconnectTransport: vi.fn(() => delayed),
  };
  const current = { hostInfo: async () => ({ ...info, daemon_build: "new-build" }), transportStatus: async () => healthy };
  const refresh = vi.fn().mockResolvedValue(undefined);
  const manager = {
    get: (id: string) => id === "a" ? previous : current, has: () => true, subscribe: () => () => undefined, refresh,
  } as unknown as HostClientManager;
  const container = document.createElement("div");
  const root = createRoot(container);
  const probe = () => container.querySelector("button")!;
  try {
    await act(async () => root.render(<HostDiagnostics manager={manager} host={host} disabled={false} />));
    await act(async () => probe().click());
    if (phase === "재접속") {
      const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.redial"))!;
      await act(async () => retry.click());
      expect(previous.reconnectTransport).toHaveBeenCalledOnce();
    }
    expect(probe().disabled).toBe(true);
    await act(async () => root.render(<HostDiagnostics manager={manager} host={{ ...host, host_id: "b", name: "B" }} disabled={false} />));
    expect(probe().disabled).toBe(false);
    expect(container.querySelector(".host-probe")).toBeNull();
    await act(async () => probe().click());
    expect(container.textContent).toContain("new-build");
    refresh.mockClear();
    await act(async () => finish());
    expect(previous.hostInfo).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
    expect(container.textContent).toContain("new-build");
    expect(container.querySelector(".host-probe [role=status]")?.textContent).toBe(t("hosts.probeOk"));
  } finally {
    finish();
    act(() => root.unmount());
  }
});

it.each(["재접속 성공", "재접속 실패", "상태 조회 성공", "상태 조회 실패"])(
  "같은 클라이언트 재등록 후 늦은 %s 응답은 새 진단을 변경하지 않는다", async phase => {
    const host = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
      color: "blue", control_alive: true, data_alive: true };
    const healthy = { controlAlive: true, dataAlive: true, daemonOutdated: false };
    const partial = { ...healthy, dataAlive: false };
    const reconnect = phase.startsWith("재접속");
    let finish!: () => void;
    const delayed = new Promise<void>((resolve, reject) => {
      finish = () => phase.endsWith("실패") ? reject(new Error("offline")) : resolve();
    });
    const client = {
      hostInfo: vi.fn().mockResolvedValueOnce({ os: "macos", arch: "aarch64", daemon_build: "old-build" })
        .mockResolvedValue({ os: "macos", arch: "aarch64", daemon_build: "new-build" }),
      transportStatus: vi.fn().mockImplementationOnce(() => reconnect ? partial : delayed.then(() => partial))
        .mockResolvedValue(healthy),
      reconnectTransport: vi.fn(() => delayed),
    };
    const manager = new HostClientManager({} as DaemonClient, {
      invoke: async <T,>(command: string) => {
        if (command === "hosts_list") return [host] as T;
        if (command === "hosts_add") return host as T;
        throw new Error(command);
      },
      channel: () => { throw new Error("unused"); },
    }, () => client as unknown as DaemonClient);
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await manager.ready;
      const refresh = vi.spyOn(manager, "refresh");
      await act(async () => root.render(<HostDiagnostics manager={manager} host={host} disabled={false} />));
      const probe = container.querySelector("button")!;
      await act(async () => probe.click());
      if (reconnect) {
        const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.redial"))!;
        await act(async () => retry.click());
        expect(client.reconnectTransport).toHaveBeenCalledOnce();
      }
      expect(probe.disabled).toBe(true);
      await act(async () => { await manager.add({ host_id: host.host_id, direct_addr: host.direct_addr, pairing_code: "code" }); });
      expect(manager.get(host.host_id)).toBe(client);
      expect(probe.disabled).toBe(false);
      await act(async () => probe.click());
      expect(container.textContent).toContain("new-build");
      refresh.mockClear();
      await act(async () => finish());
      expect(client.hostInfo).toHaveBeenCalledTimes(2);
      expect(client.transportStatus).toHaveBeenCalledTimes(2);
      expect(refresh).not.toHaveBeenCalled();
      expect(container.querySelector(".host-probe [role=status]")?.textContent).toBe(t("hosts.probeOk"));
      expect(container.textContent).toContain("new-build");
      expect(probe.disabled).toBe(false);
    } finally {
      act(() => root.unmount());
      manager.dispose();
    }
  },
);

it.each([
  ["controlAlive", "false"], ["dataAlive", 1], ["daemonOutdated", null],
  ["os", undefined], ["arch", "  "], ["daemon_build", { message: "unexpected" }],
] as const)("진단 응답의 %s가 잘못되면 성공으로 표시하지 않고 재접속을 허용한다", async (field, value) => {
  const host = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  const healthy = { controlAlive: true, dataAlive: true, daemonOutdated: false, generation: 1 };
  const info = { os: "macos", arch: "aarch64", daemon_build: "test" };
  const client = {
    hostInfo: vi.fn().mockResolvedValue(info),
    transportStatus: vi.fn().mockResolvedValue(healthy),
    reconnectTransport: vi.fn(),
  };
  if (field in info) client.hostInfo.mockResolvedValueOnce({ ...info, [field]: value });
  else client.transportStatus.mockResolvedValueOnce({ ...healthy, [field]: value });
  const manager = {
    get: () => client, has: () => true, subscribe: () => () => undefined, refresh: async () => undefined,
  } as unknown as HostClientManager;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostDiagnostics manager={manager} host={host} disabled={false} />));
    await act(async () => container.querySelector("button")!.click());
    const status = () => container.querySelector(".host-probe [role=status]")?.textContent;
    expect(status()).toBe(t("hosts.probeFailed"));
    expect(container.querySelector(".host-probe small")).toBeNull();
    const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("hosts.redial"));
    await act(async () => retry!.click());
    expect(client.reconnectTransport).toHaveBeenCalledTimes(1);
    expect(status()).toBe(t("hosts.probeOk"));
  } finally {
    act(() => root.unmount());
  }
});
