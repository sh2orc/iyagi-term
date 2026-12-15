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

const keys = vi.hoisted(() => ({ zai: vi.fn(), kimi: vi.fn(), pool: vi.fn(), minimax: vi.fn(), removeMinimax: vi.fn(), removeZai: vi.fn() }));

vi.mock("../bridge/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bridge/ipc")>();
  // 이 테스트가 보지 않는 카드의 IPC는 조용히 실패시킨다.
  return { ...actual, isTauri: () => true, tauriIpcAdapter: { invoke: async () => { throw new Error("no ipc in test"); } } };
});

vi.mock("../subscriptions/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subscriptions/client")>();
  return {
    ...actual,
    getZaiKeyStatus: async () => ({ configured: false }),
    getKimiKeyStatus: async () => ({ configured: false }),
    getMinimaxKeyStatus: async () => ({ configured: false }),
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
  useWorkbenchStore.setState({ claudeMinimaxRouting: false });
  usePreferences.setState({ ...DEFAULT_PREFERENCES });
  vi.unstubAllGlobals();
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
