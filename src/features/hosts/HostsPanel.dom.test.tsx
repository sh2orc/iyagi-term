import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { HostClientManager, type HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { HostsPanel } from "./HostsPanel";
import { InviteDeviceCard } from "./InviteDeviceCard";

it("공백 이름을 Enter로 제출하면 오류와 입력 초점을 유지하고 고친 이름만 저장한다", async () => {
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
    const submit = () => act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    input.focus();
    edit("   ");
    await submit();
    expect(rename).not.toHaveBeenCalled();
    expect.soft(document.activeElement).toBe(input);
    expect.soft(input.value).toBe("   ");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const error = host.querySelector('.host-row [role="alert"]')!;
    expect(error.textContent).toBe(t("hosts.nameRequired"));
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    edit(" Build 2 ");
    expect(host.querySelector('.host-row [role="alert"]')).toBeNull();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    await submit();
    expect(rename.mock.calls).toEqual([["build", "Build 2"]]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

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
    const repeatActivation = (button: HTMLButtonElement) => {
      const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      act(() => {
        button.dispatchEvent(held);
        button.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
      });
      expect.soft(held.defaultPrevented).toBe(true);
    };
    removeSecond.focus();
    act(() => removeSecond.click());
    expect(remove).not.toHaveBeenCalled();
    const cancel = byName(label("settings.cancel", hosts[1]));
    expect(document.activeElement).toBe(cancel);
    repeatActivation(cancel);
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeDefined();
    act(() => cancel.click());
    repeatActivation(removeSecond);
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeUndefined();
    expect(document.activeElement).toBe(byName(label("hosts.remove", hosts[1])));
    expect(remove).not.toHaveBeenCalled();
    for (const key of ["settings.cancel", "hosts.confirmRemove"]) {
      act(() => removeSecond.click());
      const action = byName(label(key, hosts[1]));
      action.focus();
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => { action.dispatchEvent(escape); });
      expect(escape.defaultPrevented).toBe(true);
      expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeUndefined();
      expect(document.activeElement).toBe(removeSecond);
      expect(remove).not.toHaveBeenCalled();
    }
    act(() => byName(label("hosts.remove", hosts[1])).click());
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeDefined();
    expect(byName(label("hosts.remove", hosts[0]))).toBeDefined();
    const confirm = byName(label("hosts.confirmRemove", hosts[1]));
    remove.mockRejectedValueOnce(new Error("remove failed"));
    // 버튼 비활성화가 반영되기 전에 같은 확인이 두 번 도착해도 삭제 요청은 하나다.
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    expect(remove.mock.calls).toEqual([["second"]]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("remove failed");
    expect(confirm.disabled).toBe(false);
    // 거절 응답이 빨라도 같은 더블클릭이나 누르고 있던 Enter로 삭제를 재시도하지 않는다.
    const heldEnter = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    await act(async () => {
      confirm.dispatchEvent(heldEnter);
      confirm.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
    });
    expect.soft(heldEnter.defaultPrevented).toBe(true);
    expect(remove.mock.calls).toEqual([["second"]]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("remove failed");
    // 앞선 처리기가 취소한 클릭은 삭제 재시도에 대한 동의가 아니다.
    confirm.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => confirm.click());
    expect(remove.mock.calls).toEqual([["second"]]);
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBe(confirm);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("remove failed");
    await act(async () => confirm.click());
    expect(remove.mock.calls).toEqual([["second"], ["second"]]);
    expect(byName(label("hosts.confirmRemove", hosts[1]))).toBeUndefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    act(() => useI18nStore.setState({ language: previousLanguage }));
    vi.unstubAllGlobals();
  }
});

it.each(["재등록", "삭제 후 재추가", "목록 갱신으로 복원", "패널 알림 전 클릭"])("같은 ID의 새 등록에 이전 삭제 확인을 이어가지 않는다 (%s)", async change => {
  const mini = { host_id: "mini", name: "Mini", direct_addr: "100.64.0.1:47391",
    color: "blue", control_alive: true, data_alive: true };
  let saved = [mini];
  const remove = vi.fn();
  const client = {} as DaemonClient;
  const manager = new HostClientManager(client, {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "hosts_list") return saved as T;
      if (command === "hosts_add") return { ...mini, host_id: args?.hostId } as T;
      if (command === "hosts_remove") { remove(args?.hostId); return true as T; }
      throw new Error(command);
    },
    channel: () => { throw new Error("unused"); },
  }, () => client);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>('[data-host-id="mini"] button')]
    .find(item => item.textContent === t(key));
  const add = (id: string) => manager.add({ host_id: id, direct_addr: mini.direct_addr, pairing_code: "code" });
  try {
    await manager.ready;
    if (change === "패널 알림 전 클릭") {
      manager.subscribe(id => {
        if (id === "mini") button("hosts.confirmRemove")!.click();
      });
    }
    await act(async () => root.render(<HostsPanel manager={manager} client={client} allowLocalRemote={false} />));
    act(() => button("hosts.remove")!.click());
    await act(async () => { await add("other"); });
    expect(button("hosts.confirmRemove")).toBeDefined();
    const previousConfirmation = button("hosts.confirmRemove")!;
    await act(async () => {
      if (change === "삭제 후 재추가" || change === "목록 갱신으로 복원") {
        saved = [];
        await manager.refresh();
      }
      if (change === "목록 갱신으로 복원") {
        saved = [mini];
        await manager.refresh();
      } else {
        await add("mini");
      }
      // 목록 변경 직후 React가 이전 확인 버튼을 제거하기 전에 클릭이 도착한다.
      if (change !== "패널 알림 전 클릭") previousConfirmation.click();
    });
    expect(remove).not.toHaveBeenCalled();
    expect(button("hosts.confirmRemove")).toBeUndefined();
    act(() => button("hosts.remove")!.click());
    expect(remove).not.toHaveBeenCalled();
    await act(async () => button("hosts.confirmRemove")!.click());
    expect(remove.mock.calls).toEqual([["mini"]]);
  } finally {
    act(() => root.unmount());
    manager.dispose();
    host.remove();
  }
});

it("빈 호스트 목록의 조회 실패에서 새로고침으로 기존 호스트를 복구한다", async () => {
  let hosts: HostDescriptor[] = [];
  const listeners = new Set<() => void>();
  let fail!: (error: Error) => void;
  const refresh = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce(undefined)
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
    const list = host.querySelector('[aria-labelledby="hosts-list-title"]')!;
    expect(list.textContent).not.toContain(t("hosts.empty"));
    expect(list.querySelector('[role="status"]')?.textContent).toBe(t("hosts.loading"));
    expect(list.querySelector(".host-count")).toBeNull();
    await act(async () => fail(new Error("daemon unavailable")));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
    expect(list.textContent).not.toContain(t("hosts.empty"));
    expect(list.querySelector(".host-count")).toBeNull();
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === t("hosts.refresh"));
    expect(button).not.toBeUndefined();

    await act(async () => button!.click());
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(list.querySelector('[role="status"]')?.textContent).toBe(t("hosts.empty"));
    expect(list.querySelector(".host-count")?.textContent).toBe("0");
    await act(async () => button!.click());
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(host.textContent).not.toContain(t("hosts.empty"));
    expect(host.querySelectorAll(".host-row")).toHaveLength(1);
    expect(host.querySelector<HTMLInputElement>(".host-row input")?.value).toBe("Server");

    refresh.mockRejectedValueOnce(new Error("daemon unavailable"));
    await act(async () => button!.click());
    expect(list.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorUnreachable"));
    expect(list.querySelector(".host-count")?.textContent).toBe("1");
    expect(list.querySelector<HTMLInputElement>(".host-row input")?.value).toBe("Server");
    expect(button!.disabled).toBe(false);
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

it.each(["직접 입력", "같은 호스트 초대", "다른 호스트 초대"] as const)(
  "짝짓기 거절 후 연결에 성공한 호스트의 재시도 정보만 지운다 (%s)", async mode => {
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
      return {
        values: () => [...manual.querySelectorAll("input")].map(field => field.value),
        edit: (index: number, value: string) => act(() => {
          const field = manual.querySelectorAll("input")[index]!;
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

    if (mode !== "직접 입력") {
      const invited = mode === "같은 호스트 초대" ? id : "cd".repeat(32);
      const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
      act(() => {
        const text = `IYAGI1/${invited.toUpperCase()}/100.64.4.6:47391/CDEFG234/${Date.now() + 60000}`;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>(".host-join > button.primary")!.click());
      expect(add).toHaveBeenCalledTimes(2);
      expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ host_id: invited }));
      const cleared = ["", "", "", ""];
      expect(form.values()).toEqual(invited === id ? cleared : [id, address, "ABCDEF23", "빌드 서버"]);
      expect((await open()).values()).toEqual(invited === id ? cleared : [id, address, "", "빌드 서버"]);
      return;
    }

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

it.each([
  ["성공", "수동"], ["거절", "수동"], ["거절", "같은 호스트 초대"], ["거절", "다른 호스트 초대"],
  ["거절", "같은 호스트 초대 대기 중"],
  ["성공", "재시도 대상 편집"], ["거절", "재시도 대상 편집"],
])("이전 수동 짝짓기의 늦은 %s 응답이 최신 재시도 대상을 바꾸지 않는다 (%s)", async (result, next) => {
  const rejected = { code: "INVALID_ARGUMENT", message: "pairing failed" };
  let finish!: () => void;
  const first = new Promise<void>((resolve, reject) => {
    finish = () => result === "성공" ? resolve() : reject(rejected);
  });
  const add = vi.fn();
  if (next === "재시도 대상 편집") add.mockRejectedValueOnce(rejected);
  add.mockReturnValueOnce(first);
  if (result === "성공") add.mockRejectedValueOnce(rejected);
  else if (next === "같은 호스트 초대 대기 중") add.mockImplementationOnce(async () => {
    finish();
    await Promise.resolve();
  });
  else add.mockResolvedValueOnce(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = async () => {
    await act(async () => root.render(null));
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    return [...host.querySelectorAll<HTMLInputElement>(".host-manual input")];
  };
  const editFields = (fields: HTMLInputElement[], values: string[]) => {
    act(() => fields.forEach((field, i) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, values[i]);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }));
  };
  const submit = async (values: string[]) => {
    editFields(await open(), values);
    await act(async () => host.querySelector<HTMLButtonElement>(".host-manual button")!.click());
  };
  try {
    const id = "cd".repeat(32);
    const address = "100.64.4.6:47391";
    const firstId = "ab".repeat(32);
    const firstAddress = "100.64.4.5:47391";
    await submit([firstId, firstAddress, "ABCDEF23", "first"]);
    if (next === "재시도 대상 편집") {
      await submit([firstId, firstAddress, "CDEFG234", "first"]);
      const fields = await open();
      expect(fields.map(field => field.value)).toEqual([firstId, firstAddress, "", "first"]);
      editFields(fields, [id, address, "DEFGH234", "second"]);
      await act(async () => finish());
      expect(add).toHaveBeenCalledTimes(2);
      expect((await open()).map(field => field.value)).toEqual([id, address, "", "second"]);
      return;
    }
    if (next === "수동") {
      await submit([id, address, "CDEFG234", "second"]);
    } else {
      await open();
      const invited = next === "다른 호스트 초대" ? id : firstId;
      const input = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
      act(() => {
        const text = `IYAGI1/${invited.toUpperCase()}/${address}/CDEFG234/${Date.now() + 60000}`;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>(".host-join > button.primary")!.click());
      expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ host_id: invited }));
    }
    expect(add).toHaveBeenCalledTimes(2);
    if (next !== "같은 호스트 초대 대기 중") await act(async () => finish());
    expect((await open()).map(field => field.value)).toEqual(
      next === "다른 호스트 초대" ? [firstId, firstAddress, "", "first"] :
        result === "성공" ? [id, address, "", "second"] : ["", "", "", ""],
    );
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("호스트 직접 입력 폼에서 유효한 입력을 Enter로 한 번만 제출한다", async () => {
  const add = vi.fn().mockResolvedValue(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const manual = host.querySelector<HTMLDetailsElement>(".host-join details:last-child")!;
    manual.open = true;
    const [id, address, code, name] = manual.querySelectorAll("input");
    const edit = (field: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = (init: KeyboardEventInit = {}) => {
      name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    };
    edit(id, "ab".repeat(32));
    edit(address, "100.64.4.5:47391");
    edit(name, " 개발 ");
    edit(code, "abc");
    await act(async () => enter());
    expect(add).not.toHaveBeenCalled();
    edit(code, "abcdef23");
    await act(async () => {
      enter({ isComposing: true });
      enter({ keyCode: 229 });
      enter({ repeat: true });
      name.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      enter();
      name.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    expect(add).not.toHaveBeenCalled();
    await act(async () => { enter(); enter(); });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][0]).toEqual({
      host_id: "ab".repeat(32), direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23", name: "개발",
    });
    expect(code.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["초대", "새 초대", "직접 입력"])("짝짓기 거절 뒤 같은 조작을 반복 전송하지 않고 새 시도만 허용한다 (%s)", async mode => {
  const add = vi.fn().mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message: "pairing failed" })
    .mockResolvedValueOnce(undefined);
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {}, add } as unknown as HostClientManager;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const id = "ab".repeat(32);
  const address = "100.64.4.5:47391";
  const edit = (input: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(<HostsPanel manager={manager} client={{} as DaemonClient} allowLocalRemote={false} />));
    const invite = host.querySelector<HTMLInputElement>(".host-invite-field input")!;
    if (mode !== "직접 입력") {
      edit(invite, `IYAGI1/${id}/${address}/ABCDEF23/${Date.now() + 60000}`);
    } else {
      const fields = host.querySelectorAll<HTMLInputElement>(".host-manual input");
      [id, address, "ABCDEF23"].forEach((value, index) => edit(fields[index], value));
    }
    const button = host.querySelector<HTMLButtonElement>(mode !== "직접 입력" ? ".host-join > button.primary" : ".host-manual button")!;
    // 비활성화가 반영되기 전 같은 렌더에서 별개의 제출 이벤트가 들어온다.
    await act(async () => {
      button.click();
      button.click();
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.errorPairing"));
    const repeat = () => new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    const held = repeat();
    await act(async () => {
      button.dispatchEvent(held);
      button.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
      if (mode === "초대") invite.dispatchEvent(repeat());
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(held.defaultPrevented).toBe(true);
    if (mode === "새 초대") {
      edit(invite, `IYAGI1/${id}/${address}/CDEFG234/${Date.now() + 60000}`);
      expect(add).toHaveBeenCalledTimes(1);
      await act(async () => {
        button.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
      });
      expect(add).toHaveBeenCalledTimes(2);
      expect(add.mock.calls[1][0]).toEqual({ ...add.mock.calls[0][0], pairing_code: "CDEFG234" });
      return;
    }
    await act(async () => {
      button.click();
      button.click();
    });
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[1]).toEqual(add.mock.calls[0]);
    if (mode === "직접 입력") {
      expect([...host.querySelectorAll<HTMLInputElement>(".host-manual input")].map(field => field.value))
        .toEqual(["", "", "", ""]);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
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

it.each(["켜기", "끄기", "재시도", "후보 주소"])("원격 접속 변경 실패 후 명시적인 조작으로만 다시 시도한다 (%s)", async mode => {
  const listen = "100.100.10.8:48100";
  const candidate = "100.100.10.9:48100";
  const args = mode === "끄기" ? [] : [mode === "후보 주소" ? candidate : listen];
  const label = mode === "후보 주소" ? candidate :
    t(mode === "켜기" ? "hosts.enable" : mode === "끄기" ? "hosts.disable" : "hosts.retry");
  const status = { enabled: mode !== "켜기", host_id: "ab".repeat(32), listen, listen_candidates: [candidate],
    listener: mode === "끄기" ? { state: "open", address: listen } :
      mode === "켜기" ? { state: "stopped" } : { state: "bind_failed", reason: "in use" } };
  const change = vi.fn().mockRejectedValueOnce(new Error("change failed")).mockResolvedValue(status);
  const client = { events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => status, [mode === "끄기" ? "remoteDisable" : "remoteEnable"]: change } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const button = [...host.querySelectorAll("button")].find(item => item.textContent === label)!;
    await act(async () => button.click());
    expect(change.mock.calls).toEqual([args]);
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    await act(async () => {
      // jsdom은 Enter의 기본 클릭을 생성하지 않는다.
      if (button.dispatchEvent(repeat)) button.click();
      button.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    });
    expect.soft(repeat.defaultPrevented).toBe(true);
    expect(change.mock.calls).toEqual([args]);
    button.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => button.click());
    expect(change).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("change failed");
    await act(async () => button.click());
    expect(change.mock.calls).toEqual([args, args]);
    expect(host.querySelector("[role=alert]")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["켜기", "끄기", "재시도"])("연결 교체 직후 새 상태를 확인할 때까지 원격 접속 변경을 막는다 (%s)", async mode => {
  const listen = "100.100.10.8:48100";
  const next = "100.100.10.9:48100";
  const initial = { enabled: mode !== "켜기", host_id: "ab".repeat(32), listen, listen_candidates: [listen, next],
    listener: mode === "끄기" ? { state: "open", address: listen } : { state: "stopped" } };
  const current = { ...initial, listen: next };
  let finish!: () => void;
  const remoteStatus = vi.fn().mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(current); }))
    .mockResolvedValue(current);
  const change = vi.fn().mockResolvedValue(current);
  const client = { events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus, remoteEnable: change, remoteDisable: change } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = () => [...host.querySelectorAll("button")].find(item =>
    item.textContent === t(mode === "끄기" ? "hosts.disable" : mode === "재시도" ? "hosts.retry" : "hosts.enable"))!;
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    if (mode === "켜기") act(() => host.querySelector<HTMLButtonElement>(".host-manual button")!.click());
    await act(async () => {
      publishTransportStatus({ connected: true, generation: 2 });
      button().click();
    });
    expect(change).not.toHaveBeenCalled();
    expect(button().disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>(".host-network input")?.disabled).toBe(true);
    await act(async () => finish());
    expect(change).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(change.mock.calls).toEqual(mode === "끄기" ? [[]] : [[next]]);
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
  }
});

it.each(["켜기", "끄기", "거절"])("원격 접속 변경 중 연결이 교체되면 이전 응답을 무시한다 (%s)", async mode => {
  const off = { enabled: false, host_id: "ab".repeat(32), host_name: "server", listener: { state: "stopped" } };
  const on = { ...off, enabled: true, listener: { state: "open", address: "100.100.10.8:48100" } };
  const initial = mode === "끄기" ? on : off;
  const remoteStatus = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, host_name: "new server" });
  let finish!: () => void;
  const change = vi.fn(() => new Promise((resolve, reject) => {
    finish = () => mode === "거절" ? reject(new Error("previous connection")) : resolve(mode === "끄기" ? off : on);
  }));
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus, remoteEnable: change, remoteDisable: change,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = () => [...host.querySelectorAll("button")].find(item =>
    item.textContent === t(mode === "끄기" ? "hosts.disable" : "hosts.enable"));
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => button()!.click());
    await act(async () => publishTransportStatus({ connected: true, generation: 2 }));
    expect(host.textContent).toContain("new server");
    await act(async () => finish());
    expect(host.textContent).toContain("new server");
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(button()?.disabled).toBe(false);
    expect(change).toHaveBeenCalledOnce();
    expect(remoteStatus).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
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
    // 켜기가 빠르게 끝나면 같은 위치의 두 번째 클릭은 끄기 버튼에 도착할 수 있다.
    await act(async () => {
      button("hosts.disable")!.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    });
    expect(remoteDisable).not.toHaveBeenCalled();
    expect(state()).toBe(t("hosts.ready"));
    await act(async () => button("hosts.disable")!.click());
    expect(remoteDisable).toHaveBeenCalledOnce();
    expect(state()).toBe(t("hosts.off"));
    expect(button("hosts.enable")?.disabled).toBe(false);
    await act(async () => {
      button("hosts.enable")!.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    });
    expect(remoteEnable).toHaveBeenCalledOnce();
    expect(state()).toBe(t("hosts.off"));
    expect(host.querySelector(".device-row small")?.textContent).not.toBe(t("hosts.connected"));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("기기 목록 재시도를 연달아 눌러도 진행 중인 정상 응답을 버리지 않는다", async () => {
  const status = { enabled: false, host_id: "ab".repeat(32), listener: { state: "closed" }, connected_devices: [] };
  let finish!: () => void;
  const remoteStatus = vi.fn().mockResolvedValueOnce(status)
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(status); }))
    .mockRejectedValue(new Error("duplicate request"));
  const remoteDevices = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) }, remoteStatus, remoteDevices,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] + button')!;
    expect(retry.textContent).toBe(t("hosts.refresh"));
    await act(async () => retry.click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain(t("hosts.loading"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => retry.click());
    await act(async () => finish());
    expect(host.textContent).toContain(t("hosts.devices") + " · 0");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(remoteStatus).toHaveBeenCalledTimes(2);
    expect(remoteDevices).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("호스트 상태가 먼저 도착해도 기기 조회 중과 짝지은 기기 0개를 구분한다", async () => {
  let finish!: () => void;
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: false, host_id: "ab".repeat(32), listener: { state: "closed" }, connected_devices: [],
    }),
    remoteDevices: () => new Promise(resolve => { finish = () => resolve([]); }),
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    expect(host.querySelector(".host-local")).not.toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain(t("hosts.loading"));
    expect(host.textContent).not.toContain(t("hosts.devices") + " · 0");
    await act(async () => finish());
    expect(host.textContent).not.toContain(t("hosts.loading"));
    expect(host.textContent).toContain(t("hosts.devices") + " · 0");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("앱 언어를 바꾸면 등록 기기의 최근 접속 날짜와 시각도 함께 바뀐다", async () => {
  const previousLanguage = useI18nStore.getState().language;
  const seen = new Date(2026, 10, 23, 15, 45, 46);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: false, host_id: "ab".repeat(32), listener: { state: "closed" }, connected_devices: [],
    }),
    remoteDevices: async () => [{ device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: seen.getTime() }],
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    for (const language of ["ko", "en"] as const) {
      act(() => useI18nStore.setState({ language }));
      expect(host.querySelector(".device-row small")?.textContent)
        .toBe(t("hosts.lastSeen", { time: seen.toLocaleString(language) }));
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previousLanguage });
    vi.unstubAllGlobals();
  }
});

it.each(["화면 갱신 전 해제 시작", "확인 중", "화면 갱신 전 클릭", "응답 대기 중"])("데몬 연결 교체 시 이전 기기 해제 확인과 응답을 폐기한다 (%s)", async phase => {
  const phone = { device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 };
  let finish!: () => void;
  const remoteRevoke = vi.fn(() => new Promise<boolean>(resolve => { finish = () => resolve(true); }));
  const remoteDevices = vi.fn(async () => [phone]);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", connected_devices: [],
      listener: { state: "open", address: "100.100.10.8:48100" },
    }),
    remoteDevices, remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".device-row button")]
    .find(item => item.textContent === t(key));
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    if (phase !== "화면 갱신 전 해제 시작") {
      act(() => button("hosts.revoke")!.click());
      expect(button("hosts.confirmRevoke")).toBeDefined();
    }
    if (phase === "응답 대기 중") await act(async () => button("hosts.confirmRevoke")!.click());
    await act(async () => {
      publishTransportStatus({ connected: true, generation: 2 });
      if (phase === "화면 갱신 전 해제 시작") button("hosts.revoke")!.click();
      if (phase === "화면 갱신 전 클릭") button("hosts.confirmRevoke")!.click();
    });
    expect(remoteDevices).toHaveBeenCalledTimes(2);
    if (phase === "응답 대기 중") await act(async () => finish());
    expect(remoteRevoke).toHaveBeenCalledTimes(phase === "응답 대기 중" ? 1 : 0);
    expect(button("hosts.confirmRevoke")).toBeUndefined();
    expect(button("hosts.revoke")?.disabled).toBe(false);
    act(() => button("hosts.revoke")!.click());
    expect(button("hosts.confirmRevoke")).toBeDefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
  }
});

it.each(["취소", "확인"])("기기 해제 확인에서 Escape는 설정을 벗어나지 않고 같은 기기로 초점을 돌린다 (%s)", async target => {
  const remoteRevoke = vi.fn();
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", connected_devices: [],
      listener: { state: "open", address: "100.100.10.8:48100" },
    }),
    remoteDevices: async () => ["phone", "tablet"].map(id => ({
      device_id: id, name: id, paired_at_ms: 1, last_seen_ms: 2,
    })),
    remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const row = host.querySelectorAll(".device-row")[1];
    const trigger = row.querySelector("button")!;
    act(() => trigger.click());
    const action = target === "확인" ? row.querySelector<HTMLButtonElement>(".danger")! : trigger;
    action.focus();
    const escape = (options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
      act(() => { action.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(escape({ isComposing: true })).toBe(false);
    escape({ repeat: true });
    expect(row.querySelector(".danger")).not.toBeNull();
    expect.soft(escape()).toBe(true);
    expect.soft(row.querySelector(".danger")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe(t("hosts.revoke"));
    expect(remoteRevoke).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("기기 해제 단추는 새로 누른 것만 받는다 — 더블탭·더블클릭·길게 누른 Enter는 확인을 건너뛰거나 여닫지 않고, 잠시 뒤의 해제 확인은 해제한다", async () => {
  let devices = ["phone", "tablet"].map(id => ({ device_id: id, name: id, paired_at_ms: 1, last_seen_ms: 2 }));
  const remoteRevoke = vi.fn(async (id: string) => {
    devices = devices.filter(device => device.device_id !== id);
    return true;
  });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", connected_devices: [],
      listener: { state: "open", address: "100.100.10.8:48100" },
    }),
    remoteDevices: async () => devices,
    remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const row = host.querySelector(".device-row")!;
    const toggle = row.querySelector("button")!;
    const confirm = () => row.querySelector<HTMLButtonElement>(".danger");
    // 누름 하나: 포인터는 pointerdown으로 알리고(키보드는 없다), 클릭에는 누름 횟수와 시각을 싣는다.
    const press = async (button: HTMLButtonElement, pointerType: "touch" | "mouse" | "", detail: number, at: number) => {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail });
      Object.defineProperty(click, "timeStamp", { value: at });
      await act(async () => {
        if (pointerType) button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType }));
        button.dispatchEvent(click);
      });
    };

    // WebKit은 더블탭의 둘째 두드림도 누름 횟수 1로 알린다 — 그 자리에 온 해제 확인에 닿아도 해제하지 않는다.
    await press(toggle, "touch", 1, 1000);
    expect(confirm()).not.toBeNull();
    await press(confirm()!, "touch", 1, 1300);
    expect(remoteRevoke).not.toHaveBeenCalled();
    expect(confirm()).not.toBeNull();
    // 막힌 두드림은 0.5초를 다시 세지 않는다 — 받은 두드림(1000)에서 0.5초가 지나면 받는다.
    await press(toggle, "touch", 1, 1499);
    expect(confirm()).not.toBeNull();
    await press(toggle, "touch", 1, 1500);
    expect(confirm()).toBeNull();
    // 마우스는 터치 직후에도 기다리게 하지 않고, 더블클릭의 둘째 클릭은 연 확인을 도로 닫지 않는다.
    await press(toggle, "mouse", 1, 1501);
    expect(confirm()).not.toBeNull();
    await press(toggle, "mouse", 2, 1550);
    expect(confirm()).not.toBeNull();
    // 키보드도 터치 직후에 기다리게 하지 않는다.
    await press(toggle, "touch", 1, 2500);
    expect(confirm()).toBeNull();
    await press(toggle, "", 0, 2501);
    expect(confirm()).not.toBeNull();
    // 길게 누른 Enter의 반복은 단추를 누르지 않고, 새로 누른 Enter는 그대로 둔다.
    const enter = (repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      act(() => { toggle.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(enter(true)).toBe(true);
    expect(enter(false)).toBe(false);
    await press(toggle, "", 0, 4000);
    expect(confirm()).toBeNull();

    // 의도한 두 번: 확인을 열고 0.5초 뒤 해제 확인을 두드리면 그 기기만 해제한다.
    await press(toggle, "touch", 1, 5000);
    await press(confirm()!, "touch", 1, 5500);
    expect(remoteRevoke.mock.calls).toEqual([["phone"]]);
    await act(async () => {});
    expect(host.querySelectorAll(".device-row")).toHaveLength(1);
    expect(host.querySelector(".device-row")?.textContent).toContain("tablet");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("같은 연결에서 기기가 재등록되면 이전 기기 해제 실패를 표시하지 않는다", async () => {
  let phone = { device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 };
  let refresh!: () => void;
  let fail!: () => void;
  const remoteRevoke = vi.fn()
    .mockImplementationOnce(() => new Promise<boolean>((_, reject) => { fail = () => reject(new Error("old failure")); }))
    .mockRejectedValueOnce(new Error("current failure"));
  const client = {
    events: { subscribe: (notify: (event: { kind: string }) => void) => {
      refresh = () => notify({ kind: "remote.state_changed" });
      return { dispose() {} };
    } },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", connected_devices: [],
      listener: { state: "open", address: "100.100.10.8:48100" },
    }),
    remoteDevices: async () => [phone],
    remoteRevoke,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await click(".device-row button");
    await click(".device-row .danger");
    phone = { ...phone, paired_at_ms: 3, last_seen_ms: 3 };
    await act(async () => refresh());
    expect(host.querySelector(".device-row .danger")).toBeNull();
    await act(async () => fail());
    expect(host.querySelector("[role=alert]")).toBeNull();
    await click(".device-row button");
    await click(".device-row .danger");
    expect(remoteRevoke).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("current failure");
    await click(".device-row button");
    expect(host.querySelector("[role=alert]")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["재등록", "목록에서 사라졌다가 복원"])("마지막 접속만 바뀌면 해제 확인을 유지하고 기기가 돌아오면 새 확인을 요구한다 (%s)", async change => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  let phone = { device_id: "phone", name: "Phone", paired_at_ms: 1, last_seen_ms: 2 };
  let listed = true;
  const remoteRevoke = vi.fn().mockResolvedValue(true);
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id: "ab".repeat(32), host_name: "server", listen: "100.100.10.8:48100",
      listener: { state: "open", address: "100.100.10.8:48100" }, connected_devices: [],
    }),
    remoteDevices: async () => !listed || remoteRevoke.mock.calls.length ? [] : [phone],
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
    if (change === "재등록") {
      phone = { ...phone, paired_at_ms: 4, last_seen_ms: 4 };
    } else {
      listed = false;
      await act(async () => button("hosts.refresh")!.click());
      expect(host.querySelector(".device-row")).toBeNull();
      listed = true;
    }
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
    const confirm = host.querySelector<HTMLButtonElement>(".device-row button.danger")!;
    const heldEnter = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    await act(async () => {
      confirm.dispatchEvent(heldEnter);
      confirm.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
    });
    expect.soft(heldEnter.defaultPrevented).toBe(true);
    expect(remoteRevoke.mock.calls).toEqual([["phone"]]);
    confirm.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => confirm.click());
    expect(remoteRevoke.mock.calls).toEqual([["phone"]]);
    expect(host.querySelector(".host-invite [role=alert]")?.textContent).toContain("save failed");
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

it("초대 발급 한 번에 코드 하나만 만들고 별도 재발급만 허용한다", async () => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const expires = Date.now() + 300000;
  let pending: number | null = null;
  const remotePairBegin = vi.fn(async () => {
    const code = pending === null ? "ABCDE234" : "BCDEF234";
    pending = (pending ?? expires) + 1000;
    return { host_id, code, expires_at_ms: pending, listen: address };
  });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({ enabled: true, host_id, listener: { state: "open", address }, pairing_expires_at_ms: pending }),
    remotePairBegin,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (key: string) => [...host.querySelectorAll("button")].find(item => item.textContent === t(key))!;
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const issue = button("hosts.newPairing");
    issue.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => issue.click());
    expect(remotePairBegin).not.toHaveBeenCalled();
    expect(host.querySelector(".pairing-offer")).toBeNull();
    await act(async () => { issue.click(); issue.click(); });
    expect(remotePairBegin).toHaveBeenCalledTimes(1);
    const reissue = button("hosts.reissue");
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    await act(async () => {
      reissue.dispatchEvent(held);
      reissue.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
    });
    expect(held.defaultPrevented).toBe(true);
    reissue.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => reissue.click());
    expect(remotePairBegin).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
    await act(async () => reissue.click());
    expect(remotePairBegin).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("BCDEF234");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("연결 교체 직후 이전 화면의 초대 발급을 막고 새 상태 확인 후에만 허용한다", async () => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const status = { enabled: true, host_id, listener: { state: "open", address }, pairing_expires_at_ms: null };
  const expires = Date.now() + 300000;
  let finish!: () => void;
  const remoteStatus = vi.fn().mockResolvedValueOnce(status)
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(status); }))
    .mockResolvedValue({ ...status, pairing_expires_at_ms: expires });
  const remotePairBegin = vi.fn().mockResolvedValue({ code: "ABCDE234", host_id, expires_at_ms: expires, listen: address });
  const client = { events: { subscribe: () => ({ dispose() {} }) }, remoteStatus, remotePairBegin } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const issue = () => host.querySelector<HTMLButtonElement>(".host-actions button.primary")!;
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => {
      publishTransportStatus({ connected: true, generation: 2 });
      issue().click();
    });
    expect(remotePairBegin).not.toHaveBeenCalled();
    expect(issue().disabled).toBe(true);
    await act(async () => finish());
    expect(remotePairBegin).not.toHaveBeenCalled();
    await act(async () => issue().click());
    expect(remotePairBegin).toHaveBeenCalledOnce();
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
  }
});

it("새 연결의 초대 발급은 이전 요청을 기다리지 않고 이전 응답으로 잠금이 풀리지 않는다", async () => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const expires = Date.now() + 300000;
  const status = { enabled: true, host_id, listener: { state: "open", address }, pairing_expires_at_ms: null };
  const remoteStatus = vi.fn().mockResolvedValue(status);
  const replies: Array<(code: string) => void> = [];
  const remotePairBegin = vi.fn(() => new Promise(resolve => {
    replies.push(code => resolve({ code, host_id, expires_at_ms: expires, listen: address }));
  }));
  const client = { events: { subscribe: () => ({ dispose() {} }) }, remoteStatus, remotePairBegin } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const issue = () => [...host.querySelectorAll("button")].find(item => item.textContent === t("hosts.newPairing"))!;
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => issue().click());
    await act(async () => publishTransportStatus({ connected: true, generation: 2 }));
    expect(remotePairBegin).toHaveBeenCalledOnce();
    expect(issue().disabled).toBe(false);
    await act(async () => issue().click());
    expect(remotePairBegin).toHaveBeenCalledTimes(2);
    await act(async () => replies[0]("ABCDE234"));
    expect(host.querySelector(".pairing-offer")).toBeNull();
    expect(issue().disabled).toBe(true);
    remoteStatus.mockResolvedValue({ ...status, pairing_expires_at_ms: expires });
    await act(async () => replies[1]("BCDEF234"));
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("BCDEF234");
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
  }
});

it.each(["단절", "연결 교체", "연결 교체 후 거절"])("초대 발급 중 이전 연결의 늦은 응답을 무시한다 (%s)", async change => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const status = { enabled: true, host_id, listener: { state: "open", address }, pairing_expires_at_ms: null };
  const remoteStatus = vi.fn().mockResolvedValueOnce(status).mockRejectedValue(new Error("offline"));
  const offer = { code: "ABCDE234", host_id, expires_at_ms: Date.now() + 300000, listen: address };
  let finish!: () => void;
  const remotePairBegin = vi.fn().mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => change === "연결 교체 후 거절" ? reject(new Error("previous connection")) : resolve(offer);
  })).mockResolvedValue({ ...offer, code: "BCDEF234" });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus, remotePairBegin, remotePairCancel: vi.fn(),
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (key: string) => [...host.querySelectorAll("button")].find(item => item.textContent === t(key));
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => button("hosts.newPairing")!.click());
    await act(async () => publishTransportStatus({ connected: change !== "단절", generation: 2 }));
    await act(async () => finish());
    expect(host.querySelector(".pairing-offer")).toBeNull();
    expect(host.textContent).not.toContain("previous connection");
    expect(remoteStatus).toHaveBeenCalledTimes(change === "단절" ? 1 : 2);
    expect(button("hosts.cancelInvite")).toBeUndefined();
    expect(remotePairBegin).toHaveBeenCalledTimes(1);
    remoteStatus.mockResolvedValue(status);
    await act(async () => publishTransportStatus({ connected: true, generation: 3 }));
    remoteStatus.mockResolvedValue({ ...status, pairing_expires_at_ms: offer.expires_at_ms });
    await act(async () => button("hosts.newPairing")!.click());
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("BCDEF234");
    expect(remotePairBegin).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
  }
});

it.each(["화면 갱신 전 클릭", "응답 대기 중"])("연결 교체 시 이전 초대 취소를 새 연결에 반영하지 않는다 (%s)", async phase => {
  const expires = Date.now() + 300000;
  const status = { enabled: true, host_id: "ab".repeat(32), listener: { state: "open", address: "100.100.10.8:48100" },
    pairing_expires_at_ms: expires };
  let finish!: () => void;
  const remotePairCancel = vi.fn(async (_expires: number) => {});
  if (phase === "응답 대기 중") remotePairCancel.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const remoteStatus = vi.fn().mockResolvedValue(status);
  const client = { events: { subscribe: () => ({ dispose() {} }) }, remoteStatus, remotePairCancel } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cancel = () => [...host.querySelectorAll("button")].find(item => item.textContent === t("hosts.cancelInvite"));
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    if (phase === "응답 대기 중") await act(async () => cancel()!.click());
    // 새 연결에서도 만료 시각이 같으면 시각만으로 이전 취소를 구분할 수 없다.
    await act(async () => {
      publishTransportStatus({ connected: true, generation: 2 });
      if (phase === "화면 갱신 전 클릭") cancel()!.click();
    });
    if (phase === "응답 대기 중") await act(async () => finish());
    const previousCalls = phase === "응답 대기 중" ? 1 : 0;
    expect(remotePairCancel).toHaveBeenCalledTimes(previousCalls);
    expect(cancel()?.disabled).toBe(false);
    remoteStatus.mockResolvedValue({ ...status, pairing_expires_at_ms: null });
    await act(async () => cancel()!.click());
    expect(remotePairCancel).toHaveBeenCalledTimes(previousCalls + 1);
    expect(remotePairCancel).toHaveBeenLastCalledWith(expires);
    expect(cancel()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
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

it.each(["취소됨", "유지", "교체됨", "조회 실패"])("초대 취소 응답 유실 후 유효성이 확인된 코드만 표시한다 (%s)", async outcome => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const expires = Date.now() + 300000;
  const status = { enabled: true, host_id, listener: { state: "open", address }, pairing_expires_at_ms: null };
  const active = { ...status, pairing_expires_at_ms: expires };
  const remoteStatus = vi.fn().mockResolvedValueOnce(status).mockResolvedValueOnce(active)
    .mockResolvedValue(outcome === "유지" ? active : status);
  if (outcome === "조회 실패") remoteStatus.mockRejectedValueOnce(new Error("offline"));
  if (outcome === "교체됨") remoteStatus.mockResolvedValueOnce({ ...active, pairing_expires_at_ms: expires + 1000 });
  const remotePairCancel = vi.fn().mockRejectedValue(new Error("connection lost"));
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus, remotePairCancel,
    remotePairBegin: async () => ({ host_id, code: "ABCDE234", expires_at_ms: expires, listen: address }),
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (key: string) => [...host.querySelectorAll("button")].find(item => item.textContent === t(key));
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => button("hosts.newPairing")!.click());
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
    await act(async () => button("hosts.cancelInvite")!.click());
    expect(remotePairCancel.mock.calls).toEqual([[expires]]);
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    if (outcome === "유지") {
      expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
      expect(button("hosts.cancelInvite")?.disabled).toBe(false);
    } else {
      expect(host.querySelector(".pairing-offer")).toBeNull();
      if (outcome === "교체됨") expect(host.textContent).toContain(t("hosts.pendingInvite"));
      else expect(button("hosts.cancelInvite")).toBeUndefined();
    }
    expect(remoteStatus).toHaveBeenCalledTimes(3);
    if (outcome === "유지" || outcome === "교체됨") {
      const cancel = button("hosts.cancelInvite")!;
      const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      await act(async () => {
        cancel.dispatchEvent(held);
        cancel.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
      });
      expect.soft(held.defaultPrevented).toBe(true);
      expect(remotePairCancel.mock.calls).toEqual([[expires]]);
      expect(remoteStatus).toHaveBeenCalledTimes(3);
      expect(host.querySelector("[role=alert]")).not.toBeNull();
      await act(async () => cancel.click());
      expect(remotePairCancel.mock.calls).toEqual([[expires], [outcome === "유지" ? expires : expires + 1000]]);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["replaced", "offline", "unchanged"])("초대 재발급 응답 유실 후 확인된 초대만 표시하고 취소한다 (%s)", async scenario => {
  const hosts: HostDescriptor[] = [];
  const manager = { hosts: () => hosts, subscribe: () => () => {}, refresh: async () => {} } as unknown as HostClientManager;
  const expires = Date.now() + 300000;
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  let pending: number | null = null;
  let offline = false;
  const remotePairBegin = vi.fn(async () => {
    if (pending !== null) {
      if (scenario !== "unchanged") pending = expires + 1000;
      offline = scenario === "offline";
      throw new Error("connection lost");
    }
    pending = expires;
    return { code: "ABCDE234", host_id, host_name: "server", expires_at_ms: expires, listen: address };
  });
  const remotePairCancel = vi.fn(async () => { pending = null; });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => {
      if (offline) throw new Error("daemon unavailable");
      return { enabled: true, host_id, host_name: "server", listener: { state: "open", address },
        pairing_expires_at_ms: pending, connected_devices: [] };
    },
    remotePairBegin, remotePairCancel,
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    const button = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".host-invite button")]
      .find(item => item.textContent === t(key));
    const press = async (key: string) => { await act(async () => button(key)!.click()); };
    await act(async () => root.render(<HostsPanel manager={manager} client={client} />));
    await press("hosts.newPairing");
    expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
    await press("hosts.reissue");
    expect(host.querySelector(".host-invite [role=alert]")?.textContent).toBe(
      t("hosts.issueFailed", { reason: t("hosts.errorUnreachable") }),
    );
    if (scenario === "unchanged") {
      expect(host.querySelector(".pairing-offer")?.textContent).toContain("ABCDE234");
    } else {
      expect(host.querySelector(".pairing-offer")).toBeNull();
      if (offline) {
        expect(button("hosts.cancelInvite")).toBeUndefined();
        offline = false;
        await press("hosts.refresh");
      }
      expect(host.textContent).toContain(t("hosts.pendingInvite"));
    }
    await press("hosts.cancelInvite");
    expect(remotePairCancel.mock.calls).toEqual([[scenario === "unchanged" ? expires : expires + 1000]]);
    expect(remotePairBegin).toHaveBeenCalledTimes(2);
    expect(button("hosts.cancelInvite")).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["단절", "교체"])("연결 %s 직후 화면 갱신 전 이전 초대 문구와 QR을 복사하지 않는다", async change => {
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const expires = Date.now() + 300000;
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({ enabled: true, host_id, listener: { state: "open", address } }),
    remotePairBegin: async () => ({ code: "ABCDE234", host_id, expires_at_ms: expires, listen: address }),
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const clipboard = { writeText: vi.fn(), write: vi.fn() };
  vi.stubGlobal("navigator", { clipboard });
  vi.stubGlobal("ClipboardItem", class {});
  try {
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>(".host-actions button.primary")!.click());
    await act(async () => { await import("qrcode.react"); });
    const canvas = host.querySelector("canvas")!;
    canvas.toBlob = callback => callback(new Blob(["qr"], { type: "image/png" }));
    const [copyText, copyQr] = host.querySelectorAll<HTMLButtonElement>(".pairing-offer button");
    await act(async () => {
      publishTransportStatus({ connected: change === "교체", generation: 2 });
      copyText.click();
      copyQr.click();
    });
    expect.soft(clipboard.writeText).not.toHaveBeenCalled();
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(host.querySelector(".pairing-offer")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    resetTransportFeedForTests();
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
    await act(async () => { await import("qrcode.react"); });
    const offer = host.querySelector(".pairing-offer")!;
    const canvas = offer.querySelector("canvas")!;
    canvas.toBlob = callback => callback(new Blob(["qr"], { type: "image/png" }));
    // 취소된 클릭으로는 일회용 초대 문구나 QR을 클립보드에 쓰지 않는다.
    for (const button of offer.querySelectorAll("button")) {
      button.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
      await act(async () => button.click());
    }
    expect.soft(writeText).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await press("hosts.copyInvite");
    expect(writeText).toHaveBeenCalledWith(invite);
    expect(offer.textContent).toContain(t("hosts.copied"));
    await press("hosts.copyQr");
    expect(write).toHaveBeenCalledOnce();
    expect(offer.textContent).toContain(t("hosts.qrCopied"));
    expect(offer.textContent).toContain(t("hosts.copyInvite"));
    writeText.mockRejectedValueOnce(new Error("denied"));
    const copyButton = offer.querySelector<HTMLButtonElement>("button.primary")!;
    copyButton.focus();
    await press("hosts.copyInvite");
    const manual = offer.querySelector("input")!;
    expect(manual.value).toBe(invite);
    expect(document.activeElement).toBe(manual);
    expect([manual.selectionStart, manual.selectionEnd]).toEqual([0, invite.length]);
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
    let rejectCopy!: (reason: Error) => void;
    writeText.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectCopy = reject; }));
    copyButton.focus();
    await act(async () => copyButton.click());
    const details = offer.querySelector("summary")!;
    details.focus();
    await act(async () => rejectCopy(new Error("denied")));
    expect(offer.querySelector("input")?.value).toBe(invite);
    expect(document.activeElement).toBe(details);
    await press("hosts.cancelInvite");
    expect(remotePairCancel).toHaveBeenCalledWith(expires);
    expect(host.querySelector(".pairing-offer")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("초대 시간이 매초 줄어도 같은 QR 캔버스를 다시 그리지 않는다", async () => {
  vi.useFakeTimers();
  const host_id = "ab".repeat(32);
  const address = "100.100.10.8:48100";
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    remoteStatus: async () => ({
      enabled: true, host_id, listener: { state: "open", address }, connected_devices: [],
    }),
    remotePairBegin: async () => ({ code: "ABCDE234", host_id, expires_at_ms: Date.now() + 60000, listen: address }),
  } as unknown as DaemonClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const scale = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale, fillRect() {}, fill() {},
  } as unknown as CanvasRenderingContext2D);
  try {
    await act(async () => root.render(<InviteDeviceCard client={client} onLocalId={vi.fn()} />));
    const issue = [...host.querySelectorAll("button")].find(button => button.textContent === t("hosts.newPairing"))!;
    await act(async () => {
      issue.click();
      await import("qrcode.react");
    });
    expect(scale).toHaveBeenCalledOnce();
    expect(host.querySelector("time")?.textContent).toBe("1:00");
    for (let i = 0; i < 10; i++) act(() => { vi.advanceTimersByTime(1000); });
    expect(host.querySelector("time")?.textContent).toBe("0:50");
    expect(scale).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    context.mockRestore();
    vi.useRealTimers();
  }
});
