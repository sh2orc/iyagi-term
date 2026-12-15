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
  expect(usePreferences.getState().claudeProvider).toBe("minimax-m-plan");
  await remove("minimax", "키 삭제");
  expect(usePreferences.getState().claudeProvider).toBe("anthropic");
});
