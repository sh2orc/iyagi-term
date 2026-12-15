import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { HostsPanel } from "./HostsPanel";

it.each([
  ["isComposing", { isComposing: true }],
  ["keyCode 229", { keyCode: 229 }],
  ["compositionstart", {}],
] as const)("호스트 이름 조합 중 Enter는 편집을 유지하고 조합이 끝난 뒤 Enter만 저장한다 (%s)", async (signal, init) => {
  const hosts: HostDescriptor[] = [
    { host_id: "build", name: "Build", direct_addr: "10.0.0.1:47391", color: "blue", control_alive: true, data_alive: true },
  ];
  const rename = vi.fn().mockResolvedValue(undefined);
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, rename } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const input = host.querySelector<HTMLInputElement>(".host-row input")!;
    const edit = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.focus();
    if (signal === "compositionstart") {
      act(() => { input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    }
    edit("빌ㄷ");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    await act(async () => { input.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(false);
    expect(rename).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("빌ㄷ");

    if (signal === "compositionstart") {
      act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "드" })); });
    }
    edit(" 빌드 서버 ");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(rename.mock.calls).toEqual([["build", "빌드 서버"]]);
    expect(document.activeElement).not.toBe(input);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["ko", "en"] as const)("%s 호스트 제거 버튼과 확인 단계의 대상을 구분한다", async (language) => {
  const hosts: HostDescriptor[] = [
    { host_id: "first", name: "Server", direct_addr: "10.0.0.1:47391", color: "red", control_alive: true, data_alive: true },
    { host_id: "second", name: "Server", direct_addr: "10.0.0.2:47391", color: "blue", control_alive: true, data_alive: true },
  ];
  const remove = vi.fn().mockResolvedValue(undefined);
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, remove } as unknown as HostClientManager;
  const client = {} as DaemonClient;
  const previousLanguage = useI18nStore.getState().language;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    act(() => useI18nStore.setState({ language }));
    await act(async () => root.render(<HostsPanel manager={manager} client={client} allowLocalRemote={false} />));
    const byName = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.getAttribute("aria-label") === name)!;
    const label = (key: string, item: HostDescriptor) => `${t(key)}: ${item.name} — ${item.direct_addr}`;
    expect(byName(label("hosts.remove", hosts[0]))).toBeDefined();
    const removeSecond = byName(label("hosts.remove", hosts[1]));
    removeSecond.focus();
    act(() => removeSecond.click());
    expect(remove).not.toHaveBeenCalled();
    const cancel = byName(label("settings.cancel", hosts[1]));
    expect(document.activeElement).toBe(cancel);
    act(() => cancel.click());
    expect(document.activeElement).toBe(byName(label("hosts.remove", hosts[1])));
    expect(remove).not.toHaveBeenCalled();
    act(() => byName(label("hosts.remove", hosts[1])).click());
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeDefined();
    expect(byName(label("hosts.remove", hosts[0]))).toBeDefined();
    await act(async () => byName(label("hosts.confirmRemove", hosts[1])).click());
    expect(remove.mock.calls).toEqual([["second"]]);
  } finally {
    act(() => root.unmount());
    host.remove();
    act(() => useI18nStore.setState({ language: previousLanguage }));
    vi.unstubAllGlobals();
  }
});

it("빈 호스트 목록의 조회 실패에서 새로고침으로 기존 호스트를 복구한다", async () => {
  let hosts: HostDescriptor[] = [];
  const listeners = new Set<() => void>();
  const refresh = vi.fn()
    .mockRejectedValueOnce(new Error("daemon unavailable"))
    .mockImplementationOnce(async () => {
      hosts = [{ host_id: "server", name: "Server", direct_addr: "100.64.0.1:47391", color: "blue", control_alive: true, data_alive: true }];
      listeners.forEach(listener => listener());
    });
  const manager = {
    hosts: () => hosts, refresh,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
    expect(host.textContent).toContain(t("hosts.empty"));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === t("hosts.refresh"));
    expect(button).not.toBeUndefined();

    await act(async () => button!.click());
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain(t("hosts.empty"));
    expect(host.querySelectorAll(".host-row")).toHaveLength(1);
    expect(host.querySelector<HTMLInputElement>(".host-row input")?.value).toBe("Server");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("allows an already paired host to be added without another code", async () => {
  const add = vi.fn().mockResolvedValue(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const setInput = (label: string, value: string) => {
      const input = [...host.querySelectorAll("label")].find((item) => item.textContent?.includes(label))!.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => { setInput(t("hosts.endpointId"), "existing-host"); setInput(t("hosts.directAddress"), "127.0.0.1:47391"); });
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === t("hosts.add"))!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ host_id: "existing-host", pairing_code: "" }));
    // Tauri rejects with the plain error object, which is not an Error.
    add.mockRejectedValueOnce({ code: "DAEMON_UNAVAILABLE", message: "iroh connect failed: timeout", retryable: true });
    await act(async () => { setInput(t("hosts.endpointId"), "other-host"); setInput(t("hosts.directAddress"), "127.0.0.1:47391"); });
    await act(async () => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("짝짓기가 거절된 뒤 호스트 화면에 돌아오면 일회용 코드만 다시 입력해 연결할 수 있다", async () => {
  const hosts: HostDescriptor[] = [];
  const add = vi.fn()
    .mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message: "pairing failed" })
    .mockResolvedValueOnce(undefined);
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const open = async (target = manager) => {
      await act(async () => root.render(null));
      await act(async () => root.render(<HostsPanel manager={target} client={{} as DaemonClient} allowLocalRemote={false} />));
      const manual = host.querySelector<HTMLDetailsElement>(".host-join details:last-child")!;
      manual.open = true;
      const fields = [...manual.querySelectorAll("input")];
      return {
        values: () => fields.map(field => field.value),
        edit: (index: number, value: string) => act(() => {
          const field = fields[index]!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }),
        submit: () => act(async () => manual.querySelector("button")!.click()),
      };
    };
    const id = "ab".repeat(32);
    const address = "100.64.4.5:47391";
    const form = await open();
    form.edit(0, id);
    form.edit(1, address);
    form.edit(2, "ABCDEF23");
    form.edit(3, "빌드 서버");
    await form.submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorPairing"));
    expect(form.values()).toEqual([id, address, "ABCDEF23", "빌드 서버"]);

    form.edit(3, "원격 빌드");
    const otherManager = { ...manager, add: vi.fn().mockRejectedValue(new Error("daemon unavailable")) } as unknown as HostClientManager;
    const other = await open(otherManager);
    expect(other.values()).toEqual(["", "", "", ""]);
    other.edit(0, "cd".repeat(32));
    other.edit(1, address);
    await other.submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
    expect((await open(otherManager)).values()).toEqual(["", "", "", ""]);

    const retry = await open();
    expect(retry.values()).toEqual([id, address, "", "원격 빌드"]);
    expect(add).toHaveBeenCalledTimes(1);
    retry.edit(2, "CDEFG234");
    await retry.submit();
    expect(add).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenLastCalledWith({ host_id: id, direct_addr: address, pairing_code: "CDEFG234", name: "원격 빌드" });
    expect(retry.values()).toEqual(["", "", "", ""]);
    expect((await open()).values()).toEqual(["", "", "", ""]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("previews one invitation and sends only the connection fields on confirmation", async () => {
  const add = vi.fn().mockResolvedValue(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    const hostId = "AB".repeat(32);
    const enter = (end: number) => act(() => {
      const value = `IYAGI1/${hostId}/100.64.4.5:47391/ABCDEF23/${end}`;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    enter(Date.now() - 1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.expired"));
    expect(host.querySelector(".host-preview")).toBeNull();
    enter(Date.now() + 60000);
    expect(host.querySelector(".host-preview")?.textContent).toContain("100.64.4.5:47391");
    expect(add).not.toHaveBeenCalled();
    const connect = [...host.querySelectorAll("button")].find((button) => button.textContent === t("hosts.connect"))!;
    await act(async () => connect.click());
    expect(add.mock.calls).toEqual([[{ host_id: hostId.toLowerCase(), direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23" }]]);
    expect(input.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("원격 접속을 켜고 끈 뒤 상태 조회가 실패해도 응답의 접속 상태와 연결 기기를 표시한다", async () => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const off = {
    enabled: false, host_id: "ab".repeat(32), host_name: "server", listen: "100.100.10.8:48100",
    listener: { state: "stopped" }, connected_devices: [],
  };
  const remoteEnable = vi.fn().mockResolvedValue({
    ...off, enabled: true, listener: { state: "open", address: off.listen }, connected_devices: ["phone"],
  });
  const remoteDisable = vi.fn().mockResolvedValue(off);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: vi.fn().mockResolvedValueOnce(off).mockRejectedValue(new Error("offline")),
    remoteDevices: async () => [{ device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 }],
    remoteEnable, remoteDisable,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".host-invite button")]
      .find(item => item.textContent === t(key));
    const state = () => host.querySelector(".host-invite .host-state")?.textContent;
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    expect(state()).toBe(t("hosts.off"));
    await act(async () => button("hosts.enable")!.click());
    expect(remoteEnable.mock.calls).toEqual([[off.listen]]);
    expect(host.querySelector(".host-invite [role=alert]")).not.toBeNull();
    expect(state()).toBe(t("hosts.ready"));
    expect(host.querySelector(".device-row small")?.textContent).toBe(t("hosts.connected"));
    await act(async () => button("hosts.disable")!.click());
    expect(remoteDisable).toHaveBeenCalledOnce();
    expect(state()).toBe(t("hosts.off"));
    expect(button("hosts.enable")?.disabled).toBe(false);
    expect(host.querySelector(".device-row small")?.textContent).not.toBe(t("hosts.connected"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("마지막 접속만 바뀌면 해제 확인을 유지하고 같은 기기가 다시 등록되면 새 확인을 요구한다", async () => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  let phone = { device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 };
  const remoteRevoke = vi.fn().mockResolvedValue(true);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", listen: "100.100.10.8:48100",
      listener: { state: "open", address: "100.100.10.8:48100" }, connected_devices: [],
    }),
    remoteDevices: async () => remoteRevoke.mock.calls.length ? [] : [phone],
    remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".host-invite button")]
      .find(item => item.textContent === t(key));
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await act(async () => button("hosts.revoke")!.click());
    phone = { ...phone, last_seen_ms: 3 };
    await act(async () => button("hosts.refresh")!.click());
    expect(button("hosts.confirmRevoke")).toBeDefined();
    phone = { ...phone, paired_at_ms: 4, last_seen_ms: 4 };
    await act(async () => button("hosts.refresh")!.click());
    expect(button("hosts.confirmRevoke")).toBeUndefined();
    await act(async () => button("hosts.revoke")!.click());
    expect(remoteRevoke).not.toHaveBeenCalled();
    await act(async () => button("hosts.confirmRevoke")!.click());
    expect(remoteRevoke.mock.calls).toEqual([["phone"]]);
    expect(host.querySelector(".device-row")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([true, false])("기기 해제 후 목록 조회가 실패해도 해제된 기기는 다시 표시하지 않는다 (revoked=%s)", async revoked => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const phone = { device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 };
  const tablet = { ...phone, device_id: "tablet", name: "Tablet" };
  const remoteDevices = vi.fn().mockResolvedValueOnce([phone, tablet])
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValue([tablet]);
  const remoteRevoke = vi.fn().mockRejectedValueOnce(new Error("save failed")).mockResolvedValue(revoked);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server",
      listener: { state: "open", address: "100.100.10.8:48100" }, connected_devices: [],
    }),
    remoteDevices, remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const press = async (key: string) => {
      const button = [...host.querySelectorAll<HTMLButtonElement>(".host-invite button")].find(item => item.textContent === t(key))!;
      await act(async () => button.click());
    };
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await press("hosts.revoke");
    expect(remoteRevoke).not.toHaveBeenCalled();
    await press("hosts.confirmRevoke");
    expect(host.querySelectorAll(".device-row")).toHaveLength(2);
    await press("hosts.confirmRevoke");
    expect(remoteRevoke.mock.calls).toEqual([["phone"], ["phone"]]);
    expect(host.querySelector(".host-invite [role=alert]")).not.toBeNull();
    expect(host.querySelectorAll(".device-row")).toHaveLength(1);
    expect(host.querySelector(".device-row")?.textContent).toContain("Tablet");
    await press("hosts.refresh");
    expect(host.querySelector(".host-invite [role=alert]")).toBeNull();
    expect(remoteRevoke).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("초대 발급 후 상태 조회가 실패해도 표시한 초대를 취소한다 (재발급=%s)", async reissue => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const expires = Date.now() + 300000;
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const remotePairCancel = vi.fn().mockResolvedValue(undefined);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: vi.fn().mockResolvedValueOnce({
      enabled: true, host_id, host_name: "server", listener: { state: "open", address },
      pairing_expires_at_ms: reissue ? expires - 5000 : null, connected_devices: [],
    }).mockRejectedValue(new Error("offline")),
    remotePairBegin: async () => ({ code: "ABCDE234", host_id, host_name: "server", expires_at_ms: expires, listen: address }),
    remotePairCancel,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".host-invite button")]
      .find(item => item.textContent === t(key));
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await act(async () => button(reissue ? "hosts.reissue" : "hosts.newPairing")!.click());
    expect(host.querySelector(".host-invite [role=alert]")).not.toBeNull();
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
    expect(button("hosts.cancelInvite")).toBeDefined();
    await act(async () => button("hosts.cancelInvite")!.click());
    expect(remotePairCancel.mock.calls).toEqual([[expires]]);
    expect(host.querySelector(".pairing-offer")).toBeNull();
    expect(button("hosts.cancelInvite")).toBeUndefined();
    expect(button("hosts.newPairing")).toBeDefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("copies the invitation for the bound port and clears it on cancellation", async () => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const expires = Date.now() + 300000;
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const invite = `IYAGI1/${host_id.toUpperCase()}/${address}/ABCDE234/${expires}`;
  let pending: number | null = null;
  const remotePairCancel = vi.fn(async () => { pending = null; });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id, host_name: "server", listen: "100.100.10.8:0",
      listener: { state: "open", address }, pairing_expires_at_ms: pending, connected_devices: [],
    }),
    remotePairBegin: async () => {
      pending = expires;
      return { code: "ABCDE234", host_id, host_name: "server", expires_at_ms: expires, listen: address, invite };
    },
    remotePairCancel,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const writeText = vi.fn().mockResolvedValue(undefined);
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { clipboard: { writeText, write } });
  vi.stubGlobal("ClipboardItem", class {});
  try {
    const press = async (key: string) => {
      const button = [...host.querySelectorAll("button")].find((item) => item.textContent === t(key))!;
      await act(async () => button.click());
    };
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await press("hosts.newPairing");
    await press("hosts.copyInvite");
    expect(writeText).toHaveBeenCalledWith(invite);
    const offer = host.querySelector(".pairing-offer")!;
    expect(offer.textContent).toContain(t("hosts.copied"));
    await act(async () => { await import("qrcode.react"); });
    const canvas = offer.querySelector("canvas")!;
    canvas.toBlob = callback => callback(new Blob(["qr"], { type: "image/png" }));
    await press("hosts.copyQr");
    expect(write).toHaveBeenCalledOnce();
    expect(offer.textContent).toContain(t("hosts.qrCopied"));
    expect(offer.textContent).toContain(t("hosts.copyInvite"));
    writeText.mockRejectedValueOnce(new Error("denied"));
    await press("hosts.copyInvite");
    expect(offer.querySelector("input")?.value).toBe(invite);
    expect(offer.textContent).not.toContain(t("hosts.qrCopied"));
    await press("hosts.copyInvite");
    expect(offer.querySelector("input")).toBeNull();
    expect(offer.textContent).toContain(t("hosts.copied"));
    let rejectQr!: (reason: Error) => void;
    write.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectQr = reject; }));
    await press("hosts.copyQr");
    expect(offer.textContent).toContain(t("hosts.copyInvite"));
    await press("hosts.copyInvite");
    expect(writeText).toHaveBeenCalledTimes(3);
    await act(async () => rejectQr(new Error("denied")));
    expect(offer.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.copyQrFailed"));
    await press("hosts.copyInvite");
    expect(offer.querySelector('[role="alert"]')).toBeNull();
    expect(offer.textContent).toContain(t("hosts.copied"));
    await press("hosts.cancelInvite");
    expect(remotePairCancel).toHaveBeenCalledWith(expires);
    expect(host.querySelector(".pairing-offer")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
