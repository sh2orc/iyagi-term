/**
 * 연동 패널의 API 키 칸(Z.ai·Kimi·키 풀): 키를 붙여 넣고 Enter를 누르면 저장 단추를 누른 것과 같다.
 * 예전에는 Enter가 아무 일도 하지 않아 단추를 따로 눌러야 했다. 단추가 잠기는 조건(8자 미만)에서는 Enter도 저장하지 않는다.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { DEFAULT_PREFERENCES, usePreferences } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { IntegrationPanel } from "./IntegrationPanel";
import { claudeProviderFor } from "../workloads/claudeProvider";

const keys = vi.hoisted(() => ({ zai: vi.fn(), kimi: vi.fn(), pool: vi.fn(), minimax: vi.fn(), removeMinimax: vi.fn(), removeZai: vi.fn() }));
const removeKimi = vi.hoisted(() => vi.fn());
const status = vi.hoisted(() => ({ zai: vi.fn(), kimi: vi.fn(), minimax: vi.fn() }));

vi.mock("../bridge/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bridge/ipc")>();
  // 이 테스트가 보지 않는 카드의 IPC는 조용히 실패시킨다.
  return { ...actual, isTauri: () => true, tauriIpcAdapter: { invoke: async () => { throw new Error("no ipc in test"); } } };
});

vi.mock("../subscriptions/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subscriptions/client")>();
  return {
    ...actual,
    getZaiKeyStatus: status.zai,
    getKimiKeyStatus: status.kimi,
    getMinimaxKeyStatus: status.minimax,
    saveMinimaxKey: keys.minimax,
    removeMinimaxKey: keys.removeMinimax,
    removeZaiKey: keys.removeZai,
    saveZaiKey: keys.zai,
    saveKimiKey: keys.kimi,
    removeKimiKey: removeKimi,
    listZaiKeyPool: async () => [],
    addZaiKeyPoolKey: keys.pool,
  };
});

let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  for (const read of Object.values(status)) read.mockReset().mockResolvedValue({ configured: false });
  keys.zai.mockResolvedValue({ configured: true });
  keys.kimi.mockResolvedValue({ configured: true });
  keys.minimax.mockResolvedValue({ configured: true });
  keys.removeMinimax.mockResolvedValue({ configured: false });
  keys.removeZai.mockResolvedValue({ configured: false });
  keys.pool.mockResolvedValue([]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const controller = { gatewayStatus: vi.fn(async () => null) } as unknown as SessionController;
  await act(async () => {
    root.render(
      <ControllerContext.Provider value={controller}>
        <IntegrationPanel />
      </ControllerContext.Provider>,
    );
  });
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  keys.zai.mockReset();
  keys.kimi.mockReset();
  keys.pool.mockReset();
  keys.minimax.mockReset();
  useWorkbenchStore.setState({ claudeMinimaxRouting: false, claudeProviderRouting: false });
  usePreferences.setState({ ...DEFAULT_PREFERENCES });
  vi.unstubAllGlobals();
});

it.each(["zai", "kimi", "minimax"] as const)("%s 키 조회 실패를 미등록으로 표시하지 않고 다시 확인한다", async provider => {
  const read = status[provider];
  read.mockRejectedValueOnce({ message: "credential_store_error" }).mockResolvedValueOnce({ configured: true });
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true, claudeMinimaxRouting: true }));
  await act(async () => root.render(<IntegrationPanel />));
  const id = provider === "zai" ? "zaiCodingPlan" : provider;
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  expect(card.textContent).not.toContain(t(`settings.${provider}.notConfigured`));
  expect(card.querySelector('input[type="password"]')).toBeNull();
  expect(card.querySelector('[role="alert"]')?.textContent).toContain(t("settings.keyPool.error.store"));
  const route = card.querySelector<HTMLInputElement>('input[role="switch"]');
  if (route) expect(route.disabled).toBe(true);
  const retry = [...card.querySelectorAll("button")].find(button => button.textContent === t("settings.apiKey.retry"));
  await act(async () => retry!.click());
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(card.textContent).toContain(t(`settings.${provider}.configured`));
  if (route) expect(route.disabled).toBe(false);
  expect(keys[provider]).not.toHaveBeenCalled();
});

async function typeAndEnter(card: string, value: string): Promise<void> {
  const field = host.querySelector<HTMLInputElement>(`[data-setting-id='${card}'] input[type='password']`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

const providerKeys = [
  ["zaiCodingPlan", "zai", keys.zai],
  ["kimi", "kimi", keys.kimi],
  ["minimax", "minimax", keys.minimax],
] as const;

it.each(providerKeys)("%s 키 입력 오류를 Enter로 확인하고 수정하면 안내를 지운다", async (id, provider, save) => {
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const field = card.querySelector<HTMLInputElement>("input[type=password]")!;
  field.focus();
  expect(field.getAttribute("aria-label")).toBe(t(`settings.${provider}.apiKey`));
  for (const value of ["", " 1234567 "]) {
    await typeAndEnter(id, value);
    expect(save).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toContain("8자");
  }
  expect(field.required).toBe(true);
  await typeAndEnter(id, "abcdefgh");
  expect(save).toHaveBeenCalledOnce();
  expect(card.querySelector('[role="alert"]')).toBeNull();
});

it.each(providerKeys)("%s 키의 바이트 상한과 제어 문자를 저장 전에 검사하고 수정 후 한 번만 저장한다", async (id, provider, save) => {
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const field = card.querySelector<HTMLInputElement>("input[type=password]")!;
  const button = card.querySelector<HTMLButtonElement>("button.primary")!;
  for (const value of ["가".repeat(341) + "ab", "abcd\tefgh"]) {
    await typeAndEnter(id, value);
    expect(save).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    expect(field.value).toBe(value);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toContain("1024");
  }
  await typeAndEnter(id, " " + "a".repeat(1024) + " ");
  expect(save).toHaveBeenCalledOnce();
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(card.querySelector('[role="status"]')?.textContent).toBe(t(`settings.${provider}.saved`));
});

it.each(providerKeys)("%s 키 교체를 열면 입력란으로, 저장하지 않고 취소하면 교체 버튼으로 초점이 돌아간다", async (id, provider, save) => {
  await typeAndEnter(id, "test-key-1234");
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const button = (text: string) => [...card.querySelectorAll("button")].find(item => item.textContent === text)!;
  const edit = () => button(t(`settings.${provider}.edit`));
  edit().focus();
  act(() => edit().click());
  const input = card.querySelector<HTMLInputElement>("input[type=password]")!;
  expect(document.activeElement).toBe(input);
  await typeAndEnter(id, "short");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const cancel = button(t("settings.cancel"));
  act(() => cancel.focus());
  act(() => cancel.click());
  expect(document.activeElement).toBe(edit());
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(save).toHaveBeenCalledOnce();
});

it.each(providerKeys)("%s 저장 상태를 Enter 제출부터 완료까지 같은 영역에서 알린다", async (id, provider, save) => {
  let finish!: () => void;
  save.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ configured: true }); }));
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const field = card.querySelector<HTMLInputElement>("input[type=password]")!;
  field.focus();
  const status = card.querySelector('[role="status"]')!;
  await typeAndEnter(id, "abcdefgh");
  expect(status.textContent).toContain("저장하는 중");
  expect(document.activeElement).toBe(field);
  expect(field.readOnly).toBe(true);
  await act(async () => finish());
  expect(status.isConnected).toBe(true);
  expect(status.textContent).toBe(t(`settings.${provider}.saved`));
  expect(document.activeElement).toBe(card.querySelector(".integration-actions button"));
});

it.each(providerKeys)("%s 키 저장 실패 후 누르고 있던 Enter로 다시 저장하지 않는다", async (id, provider, save) => {
  let fail!: () => void;
  save.mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject({ message: "credential_store_error" });
  }));
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const field = card.querySelector<HTMLInputElement>("input[type=password]")!;
  const enter = (repeat: boolean) => act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true }));
  });
  field.focus();
  await typeAndEnter(id, "test-key-1234");
  await enter(true);
  expect(save).toHaveBeenCalledOnce();
  expect(field.readOnly).toBe(true);
  await act(async () => fail());
  await enter(true);
  expect(save).toHaveBeenCalledOnce();
  expect(card.querySelector('[role="alert"]')?.textContent).toContain(t("settings.keyPool.error.store"));
  expect(field.value).toBe("test-key-1234");
  expect(field.readOnly).toBe(false);
  await enter(false);
  expect(save).toHaveBeenCalledTimes(2);
  expect(card.querySelector('[role="status"]')?.textContent).toBe(t(`settings.${provider}.saved`));
});

it.each(providerKeys)("%s 저장 실패 후 값을 고치면 이전 오류 설명을 지우고 수정한 값으로 재시도한다", async (id, provider, save) => {
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const field = card.querySelector<HTMLInputElement>("input[type=password]")!;
  save.mockRejectedValueOnce(new Error("api_key_invalid"));
  await typeAndEnter(id, "first-test-key");
  expect(field.value).toBe("first-test-key");
  const alert = card.querySelector('[role="alert"]')!;
  expect(alert.id).toBe(field.getAttribute("aria-describedby"));

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "second-test-key");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(field.hasAttribute("aria-describedby")).toBe(false);
  expect(save).toHaveBeenCalledOnce();
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith("second-test-key");
  expect(card.querySelector('[role="status"]')?.textContent).toBe(t(`settings.${provider}.saved`));
});

it("키 저장을 기다리는 동안 다른 입력란으로 이동하면 완료 시 초점을 빼앗지 않는다", async () => {
  let finish!: () => void;
  keys.kimi.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ configured: true }); }));
  host.querySelector<HTMLInputElement>('[data-setting-id="kimi"] input[type=password]')!.focus();
  await typeAndEnter("kimi", "abcdefgh");
  const other = host.querySelector<HTMLInputElement>('[data-setting-id="minimax"] input[type=password]')!;
  other.focus();
  await act(async () => finish());
  expect(document.activeElement).toBe(other);
});

it.each([
  ["zaiCodingPlan", keys.zai, ["abcdefgh-1234"]],
  ["kimi", keys.kimi, ["abcdefgh-1234"]],
  ["minimax", keys.minimax, ["abcdefgh-1234"]],
  ["apiKeyPool", keys.pool, ["", "abcdefgh-1234"]],
] as const)("%s: Enter로 저장하고, 8자 미만이면 저장하지 않는다", async (card, save, args) => {
  await typeAndEnter(card, "short");
  expect(save).not.toHaveBeenCalled();
  await typeAndEnter(card, "abcdefgh-1234");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(...args);
});

it.each([
  ["zaiCodingPlan", keys.zai],
  ["kimi", keys.kimi],
  ["minimax", keys.minimax],
] as const)("%s: 저장소 접근 실패를 안내하고 입력한 키 그대로 다시 저장한다", async (id, save) => {
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const input = card.querySelector<HTMLInputElement>("input[type='password']")!;
  const submit = card.querySelector<HTMLButtonElement>(".integration-actions button.primary")!;
  const key = "test-key-1234";
  save.mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message: "credential_store_error" });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, key);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => submit.click());
  expect(card.querySelector('[role="alert"]')?.textContent).toContain(t("settings.keyPool.error.store"));
  expect(input.value).toBe(key);
  expect(submit.disabled).toBe(false);

  await act(async () => submit.click());
  expect(save.mock.calls).toEqual([[key], [key]]);
  expect(card.querySelector('[role="alert"]')).toBeNull();
  expect(card.querySelector("input[type='password']")).toBeNull();
});

it.each([
  [" 1234567 ", "settings.apiKey.tooShort"],
  ["abcd\tefgh", "settings.apiKey.invalidFormat"],
  ["가".repeat(341) + "ab", "settings.apiKey.invalidFormat"],
] as const)("키 풀 입력 오류를 저장 전에 안내하고 수정 후 한 번만 추가한다 (%#)", async (value, message) => {
  const card = host.querySelector<HTMLElement>('[data-setting-id="apiKeyPool"]')!;
  const input = card.querySelector<HTMLInputElement>('input[type="password"]')!;
  const add = card.querySelector<HTMLButtonElement>("button.primary")!;
  await typeAndEnter("apiKeyPool", value);
  expect(keys.pool).not.toHaveBeenCalled();
  expect(add.disabled).toBe(true);
  expect(input.value).toBe(value);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const alert = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(alert?.getAttribute("role")).toBe("alert");
  expect(alert?.textContent).toBe(t(message));

  await typeAndEnter("apiKeyPool", "abcdefgh");
  expect(keys.pool.mock.calls).toEqual([["", "abcdefgh"]]);
  expect(input.value).toBe("");
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(card.querySelector('[role="alert"]')).toBeNull();
});

it.each(["key", "label", "none"])("키 풀 추가가 늦게 실패하면 제출한 입력에만 오류를 연결한다 (%s)", async changed => {
  const card = host.querySelector<HTMLElement>('[data-setting-id="apiKeyPool"]')!;
  const key = card.querySelector<HTMLInputElement>('input[type="password"]')!;
  const label = card.querySelector<HTMLInputElement>('input[type="text"]')!;
  const add = card.querySelector<HTMLButtonElement>("button.primary")!;
  let fail!: () => void;
  keys.pool.mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject(new Error("credential_store_error"));
  }));
  key.focus();
  await typeAndEnter("apiKeyPool", "first-test-key");
  expect(add.disabled).toBe(true);
  if (changed !== "none") {
    const field = changed === "key" ? key : label;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "next-test-value");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await act(async () => fail());
  const alert = card.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain(t("settings.keyPool.error.store"));
  expect(key.getAttribute("aria-describedby")).toBe(changed === "none" ? alert.id : null);
  if (changed !== "none") expect(alert.textContent).toContain(t("settings.keyPool.previousAddFailed"));
  expect(document.activeElement).toBe(key);
  expect(add.disabled).toBe(false);
  await act(async () => add.click());
  expect(keys.pool.mock.calls).toEqual([
    ["", "first-test-key"],
    [changed === "label" ? "next-test-value" : "", changed === "key" ? "next-test-value" : "first-test-key"],
  ]);
  expect(card.querySelector('[role="alert"]')).toBeNull();
});

it("키 풀 추가 중 Enter와 클릭을 연속 입력해도 한 번만 요청하고 완료까지 저장 상태를 표시한다", async () => {
  const card = host.querySelector<HTMLElement>('[data-setting-id="apiKeyPool"]')!;
  const input = card.querySelector<HTMLInputElement>('input[type="password"]')!;
  const add = card.querySelector<HTMLButtonElement>("button.primary")!;
  let finish!: () => void;
  keys.pool.mockReturnValue(new Promise(resolve => { finish = () => resolve([]); }));
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "first-test-key");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  act(() => { enter(); add.click(); enter(); });
  expect(keys.pool).toHaveBeenCalledTimes(1);
  expect(add.disabled).toBe(true);
  expect(card.querySelector('[role="status"]')?.textContent).toBe(t("settings.zai.saving"));
  act(() => { enter(); add.click(); });
  expect(keys.pool).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(card.textContent).not.toContain(t("settings.zai.saving"));
  expect(input.value).toBe("");
  await typeAndEnter("apiKeyPool", "second-test-key");
  expect(keys.pool).toHaveBeenCalledTimes(2);
});

it("Z.ai 키 저장은 저장 중·완료·실패를 알린다", async () => {
  let finish!: (value: { configured: boolean }) => void;
  keys.zai.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>("[data-setting-id='zaiCodingPlan']")!;
  const status = () => card.querySelector("p[role='status']");
  expect(status()?.textContent).toBe(t("settings.zai.saving"));
  const save = [...card.querySelectorAll("button")].find(button => button.textContent === t("settings.zai.save"));
  expect(save?.disabled).toBe(true);

  await act(async () => finish({ configured: true }));
  expect(status()?.textContent).toBe(t("settings.zai.saved"));

  await act(async () => {
    [...card.querySelectorAll("button")].find(button => button.textContent === t("settings.zai.edit"))!.click();
  });
  keys.zai.mockRejectedValueOnce(new Error("denied"));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-5678");
  expect(card.querySelector('[role="alert"]')?.textContent).toContain("denied");
});

it("Z.ai 프리셋 ID는 조합용 Enter를 무시하고 다음 Enter로 적용한 뒤 목록 초점과 재방문 시 선택을 유지한다", async () => {
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const modelSelect = () => host.querySelector<HTMLSelectElement>("[data-setting-id='zaiCodingPlan'] select")!;
  const select = modelSelect();
  act(() => {
    select.value = "__custom__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const input = host.querySelector<HTMLInputElement>('input[aria-label="' + t("settings.zai.route.customModel") + '"]')!;
  const model = "glm-5.4[1m]";
  input.focus();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, model);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const previous = usePreferences.getState().zaiMainModel;
  const enter = (options: KeyboardEventInit = {}) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }));
  });
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    enter(options);
    expect(usePreferences.getState().zaiMainModel).toBe(previous);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(model);
  }
  enter();
  expect(usePreferences.getState().zaiMainModel).toBe(model);
  expect(input.isConnected).toBe(false);
  expect(document.activeElement === select).toBe(true);
  status.zai.mockResolvedValue({ configured: true });
  act(() => root.render(null));
  await act(async () => root.render(<IntegrationPanel />));
  expect(modelSelect().value).toBe(model);
});

it.each(["", "   "])("Z.ai 모델 ID가 %j이면 Enter로 오류를 알리고 같은 입력란에서 수정해 적용한다", async value => {
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const previous = usePreferences.getState().zaiMainModel;
  const card = host.querySelector<HTMLElement>("[data-setting-id='zaiCodingPlan']")!;
  const select = card.querySelector("select")!;
  act(() => {
    select.value = "__custom__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const input = card.querySelector<HTMLInputElement>('input[aria-label="' + t("settings.zai.route.customModel") + '"]')!;
  const edit = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = () => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  input.focus();
  edit(value);
  expect(input.hasAttribute("aria-errormessage")).toBe(false);
  enter();
  expect(usePreferences.getState().zaiMainModel).toBe(previous);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(value);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const error = document.getElementById(input.getAttribute("aria-errormessage")!)!;
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.textContent).toBe(t("settings.zai.route.customRequired"));
  expect(input.getAttribute("aria-describedby")).toBe(error.id);
  edit("glm-custom");
  expect(input.hasAttribute("aria-errormessage")).toBe(false);
  expect(error.isConnected).toBe(false);
  enter();
  expect(usePreferences.getState().zaiMainModel).toBe("glm-custom");
  expect(document.activeElement).toBe(input);
});

it("Z.ai 모델 ID가 64자를 넘으면 잘라서 적용하지 않고 수정한 ID만 실행에 사용한다", async () => {
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>("[data-setting-id='zaiCodingPlan']")!;
  const select = card.querySelector("select")!;
  act(() => {
    select.value = "__custom__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const input = card.querySelector<HTMLInputElement>('input[aria-label="' + t("settings.zai.route.customModel") + '"]')!;
  const apply = [...card.querySelectorAll("button")].find(button => button.textContent === t("settings.zai.route.customApply"))!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const previous = usePreferences.getState().zaiMainModel;
  const long = "glm-" + "a".repeat(57) + "[1m]";
  // 브라우저는 maxlength 뒤의 문자를 React가 검증하기 전에 잘라 버린다.
  expect(input.hasAttribute("maxlength")).toBe(false);
  edit(long);
  expect(input.value).toBe(long);
  expect(apply.disabled).toBe(true);
  expect(document.getElementById(input.getAttribute("aria-errormessage")!)?.textContent)
    .toBe(t("settings.zai.route.customInvalid", { max: 64 }));
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(usePreferences.getState().zaiMainModel).toBe(previous);

  const valid = "glm-" + "a".repeat(56) + "[1m]";
  edit(valid);
  expect(input.hasAttribute("aria-errormessage")).toBe(false);
  expect(apply.disabled).toBe(false);
  act(() => apply.click());
  expect(claudeProviderFor("claude", usePreferences.getState(), true)).toEqual({
    ok: true, provider: { kind: "zai_coding_plan", main_model: valid },
  });
});

it("Z.ai 키를 교체해도 직접 끈 라우팅이 다시 켜지지 않는다", async () => {
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>("[data-setting-id='zaiCodingPlan']")!;
  const route = card.querySelector<HTMLInputElement>("input[role='switch']")!;
  expect(route.checked).toBe(true);
  act(() => route.click());
  act(() => [...card.querySelectorAll("button")].find(button => button.textContent === t("settings.zai.edit"))!.click());
  await typeAndEnter("zaiCodingPlan", "abcdefgh-5678");
  expect(keys.zai).toHaveBeenCalledTimes(2);
  expect(route.checked).toBe(false);
  expect(usePreferences.getState().claudeProvider).toBe("anthropic");
});

it.each(["before", "during"])("Z.ai 키 저장 전이나 도중 선택한 MiniMax 모델로 실행한다 (%s)", async timing => {
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true, claudeMinimaxRouting: true }));
  await typeAndEnter("minimax", "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>("[data-setting-id='minimax']")!;
  const select = card.querySelector("select")!;
  const choose = () => act(() => {
    card.querySelector<HTMLInputElement>("input[role='switch']")!.click();
    select.value = "MiniMax-M3.1-Flash";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  let finish!: () => void;
  keys.zai.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ configured: true }); }));
  if (timing === "before") choose();
  await typeAndEnter("zaiCodingPlan", "abcdefgh-5678");
  if (timing === "during") choose();
  await act(async () => finish());
  expect(claudeProviderFor("claude", usePreferences.getState(), true, true)).toEqual({
    ok: true, provider: { kind: "minimax_m_plan", main_model: "MiniMax-M3.1-Flash" },
  });
});

it("Z.ai 단일 키 삭제는 취소하면 키와 라우팅을 유지하고 확인 후에만 삭제한다", async () => {
  keys.removeZai.mockClear();
  act(() => useWorkbenchStore.setState({ claudeProviderRouting: true }));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>("[data-setting-id='zaiCodingPlan']")!;
  const click = (label: string) => act(async () => {
    [...card.querySelectorAll("button")].find(button => button.textContent === label)!.click();
  });
  expect(usePreferences.getState().claudeProvider).toBe("zai-coding-plan");
  await click(t("settings.zai.remove"));
  expect(keys.removeZai).not.toHaveBeenCalled();
  expect(card.textContent).toContain("다시 입력");
  await click(t("settings.cancel"));
  expect(keys.removeZai).not.toHaveBeenCalled();
  expect(card.textContent).not.toContain(t("settings.keyPool.confirmRemove"));
  expect(usePreferences.getState().claudeProvider).toBe("zai-coding-plan");
  await click(t("settings.zai.remove"));
  await click(t("settings.keyPool.confirmRemove"));
  expect(keys.removeZai).toHaveBeenCalledTimes(1);
  expect(usePreferences.getState().claudeProvider).toBe("anthropic");
  expect(card.textContent).toContain(t("settings.zai.notConfigured"));
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  expect(card.textContent).toContain(t("settings.zai.saved"));
});

it.each(["kimi", "minimax"] as const)("%s 키 삭제는 취소하면 유지하고 실패 후 재확인해야 다시 삭제한다", async id => {
  const remove = id === "kimi" ? removeKimi : keys.removeMinimax;
  remove.mockClear().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ configured: false });
  await typeAndEnter(id, "abcdefgh-1234");
  const card = host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const opener = [...card.querySelectorAll("button")].find(b => b.textContent === t(`settings.${id}.remove`))!;
  await act(async () => opener.click());
  expect(remove).not.toHaveBeenCalled();
  const dialog = card.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(dialog.textContent).toContain(t(`settings.item.${id}.label`));
  const [cancel, confirm] = dialog.querySelectorAll("button");
  expect(document.activeElement).toBe(cancel);
  act(() => cancel.click());
  expect(document.activeElement).toBe(opener);
  act(() => opener.click());
  act(() => { cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(dialog.open).toBe(false);
  expect(remove).not.toHaveBeenCalled();
  act(() => opener.click());
  await act(async () => confirm.click());
  expect(card.querySelector('[role="alert"]')?.textContent).toContain("offline");
  act(() => opener.click());
  expect(remove).toHaveBeenCalledTimes(1);
  await act(async () => confirm.click());
  expect(remove).toHaveBeenCalledTimes(2);
  expect(card.querySelector('input[type="password"]')).not.toBeNull();
});

it("MiniMax 라우팅은 키와 데몬 지원이 있어야 켜지고, 제 키를 지울 때만 꺼진다", async () => {
  const card = (id: string) => host.querySelector<HTMLElement>(`[data-setting-id='${id}']`)!;
  const route = () => card("minimax").querySelector<HTMLInputElement>("input[role='switch']")!;
  const remove = (id: string, label: string) => act(async () => {
    [...card(id).querySelectorAll("button")].find((button) => button.textContent === label)!.click();
  });
  expect(route().disabled).toBe(true);
  await typeAndEnter("zaiCodingPlan", "abcdefgh-1234");
  await typeAndEnter("minimax", "abcdefgh-1234");
  expect(route().disabled).toBe(true); // 구 데몬
  act(() => useWorkbenchStore.setState({ claudeMinimaxRouting: true }));
  act(() => route().click());
  expect(usePreferences.getState().claudeProvider).toBe("minimax-m-plan");
  await remove("zaiCodingPlan", "키 삭제");
  await remove("zaiCodingPlan", t("settings.keyPool.confirmRemove"));
  expect(usePreferences.getState().claudeProvider).toBe("minimax-m-plan");
  await remove("minimax", "키 삭제");
  expect(usePreferences.getState().claudeProvider).toBe("minimax-m-plan");
  await remove("minimax", t("settings.keyPool.confirmRemove"));
  expect(usePreferences.getState().claudeProvider).toBe("anthropic");
});

it.each([
  ["둘 다", "second", "second-test-key"],
  ["별명만", "second", ""],
  ["키만", "", "second-test-key"],
  ["변경 없음", "", ""],
] as const)("키 풀 저장 응답이 다음 입력을 지우지 않는다 (%s)", async (_, nextLabel, nextKey) => {
  const card = host.querySelector<HTMLElement>('[data-setting-id="apiKeyPool"]')!;
  const label = card.querySelector<HTMLInputElement>('input[type="text"]')!;
  const key = card.querySelector<HTMLInputElement>('input[type="password"]')!;
  const add = card.querySelector<HTMLButtonElement>("button.primary")!;
  const edit = (field: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let finish!: () => void;
  keys.pool.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([{ id: "1", label: "first" }]); }));
  edit(label, "first");
  await typeAndEnter("apiKeyPool", "first-test-key");
  expect(keys.pool).toHaveBeenCalledWith("first", "first-test-key");
  expect(add.disabled).toBe(true);
  if (nextLabel) edit(label, nextLabel);
  if (nextKey) edit(key, nextKey);
  await act(async () => finish());

  expect(card.querySelector(".key-pool-list code")?.textContent).toBe("first");
  expect(label.value).toBe(nextLabel);
  expect(key.value).toBe(nextKey);
  expect(keys.pool).toHaveBeenCalledTimes(1);
  expect(add.disabled).toBe(!nextKey);
  if (nextKey) {
    await act(async () => add.click());
    expect(keys.pool).toHaveBeenLastCalledWith(nextLabel, nextKey);
    expect(key.value).toBe("");
  }
});
