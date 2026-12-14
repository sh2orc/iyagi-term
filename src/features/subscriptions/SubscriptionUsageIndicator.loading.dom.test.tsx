/**
 * 갱신 중인 AI 잔여량 팝오버의 초점(happy-dom): 갱신하는 동안에도 새로고침 단추가 초점을 받는다.
 * disabled면 갱신 중에 마우스로 연 팝오버에 초점 받을 곳이 없어 초점이 터미널에 남고(Esc가
 * xterm으로 간다), 키보드로 누른 단추는 잠기면서 초점을 잃는다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import type { SessionController } from "../terminal/sessionController";
import { refreshSubscriptionUsage } from "./client";
import { SubscriptionUsageIndicator } from "./SubscriptionUsageIndicator";
import type { ProviderUsage } from "./types";

vi.mock("../bridge/ipc", () => ({ isTauri: () => true }));
vi.mock("./client", () => ({
  refreshSubscriptionUsage: vi.fn(),
  SUBSCRIPTION_REFRESH_EVENT: "iyagi-subscription-refresh",
}));

let root: Root;
let host: HTMLElement;
let terminal: HTMLTextAreaElement;
let finish: Array<(usage: ProviderUsage[]) => void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  useI18nStore.setState({ language: "ko" });
  finish = [];
  vi.mocked(refreshSubscriptionUsage).mockReset()
    .mockImplementation(() => new Promise(resolve => { finish.push(resolve); }));
  terminal = document.body.appendChild(document.createElement("textarea"));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  terminal.remove();
  Reflect.deleteProperty(document, "hidden");
  vi.unstubAllGlobals();
});

async function mount(): Promise<HTMLButtonElement> {
  await act(async () => root.render(
    <ControllerContext.Provider value={{ focusPaneTerminal: vi.fn() } as unknown as SessionController}>
      <SubscriptionUsageIndicator />
    </ControllerContext.Provider>,
  ));
  return host.querySelector<HTMLButtonElement>(".strip-subscription-button")!;
}

const refreshButton = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>(".subscription-popover button")!;

it("잔여량이 없는 공급자는 짧은 기호로 표시하고 툴팁과 접근성 이름에 상태를 남긴다", async () => {
  const trigger = await mount();
  const empty = { plan: null, detail: null, observedAt: null, windows: [] };
  await act(async () => finish[0]([
    { ...empty, provider: "zai", displayName: "Z.ai", status: "notConfigured", reasonCode: "not_configured" },
    { ...empty, provider: "codex", displayName: "Codex", status: "error", reasonCode: "timeout" },
  ]));
  const [setup, failed] = trigger.querySelectorAll<HTMLElement>(".strip-quota-unavailable");
  expect(setup.textContent).toBe("Z.ai—");
  expect(failed.textContent).toBe("Codex!");
  expect(setup.title).toContain(t("monitor.quota.reason.not_configured"));
  expect(failed.title).toContain(t("monitor.quota.reason.timeout"));
  expect(trigger.title).toBe(`Z.ai ${t("monitor.quota.needsSetup")} · Codex ${t("monitor.quota.queryFailed")}`);
  expect(trigger.getAttribute("aria-label")).toBe(trigger.title);
});

it("첫 갱신 중에 마우스로 열어도 초점이 터미널에 남지 않고 새로고침 단추로 간다", async () => {
  const trigger = await mount();
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(1);
  terminal.focus();

  act(() => trigger.click());
  expect(document.activeElement).toBe(refreshButton());
  expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
  // 갱신 중에 누르면 새 갱신을 띄우지 않는다.
  act(() => refreshButton().click());
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(1);
});

it("키보드로 누른 새로고침 단추는 갱신하는 동안에도 초점을 지킨다", async () => {
  const trigger = await mount();
  await act(async () => finish[0]([]));
  act(() => trigger.click());
  const button = refreshButton();
  expect(document.activeElement).toBe(button);

  act(() => button.click());
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  expect(button.textContent).toBe(t("monitor.quota.loading"));
  expect(document.activeElement).toBe(button);

  await act(async () => finish[1]([]));
  expect(button.hasAttribute("aria-disabled")).toBe(false);
  expect(button.textContent).toBe(t("monitor.quota.refresh"));
  expect(document.activeElement).toBe(button);
});
