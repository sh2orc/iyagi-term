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
  vi.useRealTimers();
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

it("첫 조회 중에도 잔여량 버튼 이름으로 조회 대상을 알 수 있고 팝오버의 펼침 상태를 전달한다", async () => {
  const trigger = await mount();
  const label = `${t("monitor.quota.title")} · ${t("monitor.quota.loading")}`;
  expect(trigger.getAttribute("aria-label") ?? trigger.textContent).toBe(label);
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  act(() => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(trigger.getAttribute("aria-controls")).toBe(host.querySelector('[role="dialog"]')!.id);
  await act(async () => finish[0]([]));
  expect(trigger.getAttribute("aria-label") ?? trigger.textContent).toBe(t("monitor.quota.empty"));
});

it("열린 잔여량 팝오버에서 첫 조회 실패와 재시도 후 빈 결과를 초점 이동 없이 알린다", async () => {
  let reject!: (error: Error) => void;
  vi.mocked(refreshSubscriptionUsage).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const trigger = await mount();
  act(() => trigger.click());
  const panel = host.querySelector('[role="dialog"]')!;
  const status = panel.querySelector('[role="status"]');
  expect(status?.textContent).toBe(t("monitor.quota.loading"));

  await act(async () => reject(new Error("offline")));
  expect(panel.querySelector('[role="alert"]')?.textContent).toBe(t("monitor.quota.refreshFailed"));
  expect(document.activeElement).toBe(refreshButton());

  act(() => refreshButton().click());
  expect(panel.querySelector('[role="alert"]')).toBeNull();
  const retryStatus = panel.querySelector('[role="status"]');
  expect(retryStatus?.textContent).toBe(t("monitor.quota.loading"));
  await act(async () => finish[0]([]));
  expect(retryStatus?.textContent).toBe(t("monitor.quota.reason.no_data"));
  expect(document.activeElement).toBe(refreshButton());
});

it("첫 조회 실패 후 재시도 중에는 실패 안내를 지우고 빈 응답이 온 뒤에만 데이터 없음을 표시한다", async () => {
  vi.mocked(refreshSubscriptionUsage).mockRejectedValueOnce(new Error("offline"));
  const trigger = await mount();
  act(() => trigger.click());
  const error = host.querySelector('.setting-error[role="alert"]');
  expect(error?.textContent).toBe(t("monitor.quota.refreshFailed"));
  expect(document.activeElement).toBe(refreshButton());
  expect(document.getElementById(refreshButton().getAttribute("aria-describedby") ?? "")).toBe(error);

  act(() => refreshButton().click());
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  expect(refreshButton().hasAttribute("aria-describedby")).toBe(false);
  expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
  expect(trigger.textContent).toBe(t("monitor.quota.loading"));
  expect(trigger.getAttribute("aria-label") ?? trigger.textContent).toBe(`${t("monitor.quota.title")} · ${t("monitor.quota.loading")}`);
  expect(host.querySelector(".setting-error")).toBeNull();
  expect(host.textContent).not.toContain(t("monitor.quota.reason.no_data"));

  await act(async () => finish[0]([]));
  expect(trigger.textContent).toBe(t("monitor.quota.empty"));
  expect(host.textContent).toContain(t("monitor.quota.reason.no_data"));
  expect(refreshButton().hasAttribute("aria-disabled")).toBe(false);
  expect(refreshButton().hasAttribute("aria-describedby")).toBe(false);
});

it("공급자 연결 오류를 이름과 함께 알리고 재시도 중에는 이전 오류를 지운 뒤 잔여량을 표시한다", async () => {
  const trigger = await mount();
  act(() => trigger.click());
  const panel = host.querySelector('[role="dialog"]')!;
  expect(panel.querySelector('[role="status"]')?.textContent).toBe(t("monitor.quota.loading"));
  const provider = { provider: "zai", displayName: "Z.ai", plan: null, detail: null, observedAt: null } as const;
  await act(async () => finish[0]([{ ...provider, status: "error", reasonCode: "network_error", windows: [] }]));
  const reason = t("monitor.quota.reason.network_error");
  expect(panel.querySelector('[role="alert"]')?.textContent).toContain(reason);
  expect(panel.querySelector('[role="alert"]')?.getAttribute("aria-label")).toBe("Z.ai");

  act(() => refreshButton().click());
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
  expect(panel.textContent).not.toContain(reason);
  const retrying = trigger.querySelector<HTMLElement>(".strip-quota-unavailable")!;
  expect(retrying.textContent).toBe("Z.ai…");
  expect(retrying.title).not.toContain(reason);
  expect(retrying.title).toContain(t("monitor.quota.loading"));
  expect(trigger.getAttribute("aria-label")).toBe(`Z.ai ${t("monitor.quota.loading")}`);
  expect(trigger.title).toBe(trigger.getAttribute("aria-label"));
  await act(async () => finish[1]([{ ...provider, status: "ready", reasonCode: null,
    windows: [{ id: "5h", label: "5h", remainingPercent: 65, usedPercent: 35,
      windowDurationMinutes: 300, resetsAt: null, used: null, limit: null }],
  }]));
  expect(panel.querySelector('[role="alert"]')).toBeNull();
  expect(panel.querySelector("progress")?.value).toBe(65);
  expect(trigger.title).toBe("Z.ai 65%");
  expect(refreshButton().hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(refreshButton());
});

it("Claude 사용량 캐시 파일이 깨졌으면 일반 '확인할 수 없음' 대신 원인을 알린다", async () => {
  const trigger = await mount();
  act(() => trigger.click());
  const panel = host.querySelector('[role="dialog"]')!;
  const provider = { provider: "claude", displayName: "Claude", plan: null, detail: null, observedAt: null } as const;
  // 데몬은 캐시 파일이 JSON이 아니면 cache_invalid로 알린다(subscriptions.rs read_claude_cache).
  await act(async () => finish[0]([{ ...provider, status: "error", reasonCode: "cache_invalid", windows: [] }]));
  const reason = t("monitor.quota.reason.cache_invalid");
  expect(reason).not.toBe("monitor.quota.reason.cache_invalid");
  const alert = panel.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain(reason);
  expect(alert?.textContent).not.toContain(t("monitor.quota.reason.unavailable"));
});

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

it("새로고침을 같은 렌더 안에서 연속 활성화해도 한 번만 요청하고 완료 후 다시 허용한다", async () => {
  const trigger = await mount();
  await act(async () => finish[0]([]));
  act(() => trigger.click());
  const button = refreshButton();
  act(() => {
    button.click();
    button.click();
  });
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(2); // 초기 조회와 수동 갱신 각 한 번
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(button);
  await act(async () => finish[1]([]));
  expect(button.hasAttribute("aria-disabled")).toBe(false);
  act(() => button.click());
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(3);
  await act(async () => finish[2]([]));
});

it("잔여량 조회가 바로 실패해도 Enter 자동 반복은 무시하고 새로 누르면 재시도한다", async () => {
  const trigger = await mount();
  await act(async () => finish[0]([]));
  act(() => trigger.click());
  const button = refreshButton();
  const enter = (repeat: boolean) => act(async () => {
    const key = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    if (button.dispatchEvent(key)) button.click();
  });
  vi.mocked(refreshSubscriptionUsage).mockRejectedValueOnce(new Error("offline"));
  await enter(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("monitor.quota.refreshFailed"));
  await enter(true);
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(button);
  await enter(false);
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(3);
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  await act(async () => finish[1]([]));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button.getAttribute("aria-disabled")).toBeNull();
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

it("잔여량 조회가 응답하지 않으면 1분 뒤 재시도를 허용하고 늦은 이전 응답은 무시한다", async () => {
  vi.useFakeTimers();
  const trigger = await mount();
  act(() => trigger.click());
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(refreshButton().hasAttribute("aria-disabled")).toBe(false);
  expect(trigger.title).toBe(t("monitor.quota.refreshFailed"));

  act(() => refreshButton().click());
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  await act(async () => finish[1]([{
    provider: "codex", displayName: "Codex", status: "notConfigured", reasonCode: "not_configured",
    plan: null, detail: null, observedAt: null, windows: [],
  }]));
  await act(async () => finish[0]([]));
  expect(trigger.title).toBe(`Codex ${t("monitor.quota.needsSetup")}`);
  expect(host.querySelector(".setting-error")).toBeNull();
});

it("주기 갱신을 건너뛴 뒤 오래된 사용량을 다시 열면 재조회하고 실패해도 이전 값에서 재시도한다", async () => {
  vi.useFakeTimers();
  const usage = (remainingPercent: number): ProviderUsage[] => [{
    provider: "codex", displayName: "Codex", status: "ready", reasonCode: null,
    plan: null, detail: null, observedAt: null,
    windows: [{ id: "5h", label: "5h", remainingPercent, usedPercent: 100 - remainingPercent,
      windowDurationMinutes: 300, resetsAt: null, used: null, limit: null }],
  }];
  const remaining = () => host.querySelector("progress")?.value;
  const trigger = await mount();
  await act(async () => finish[0](usage(80)));
  act(() => trigger.click());
  expect(remaining()).toBe(80);

  // 정기 갱신 30초 전 수동 조회가 성공하면 5분 시점의 조회는 생략된다.
  act(() => { vi.advanceTimersByTime(270_000); refreshButton().click(); });
  act(() => trigger.click());
  await act(async () => finish[1](usage(60)));
  act(() => { vi.advanceTimersByTime(30_000); trigger.click(); });
  expect(remaining()).toBe(60);
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(2);
  act(() => trigger.click());

  vi.mocked(refreshSubscriptionUsage).mockRejectedValueOnce(new Error("offline"));
  act(() => { vi.advanceTimersByTime(270_000); });
  await act(async () => trigger.click());
  expect(refreshSubscriptionUsage).toHaveBeenCalledTimes(3);
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: false });
  expect(host.querySelector(".setting-error")?.textContent).toBe(t("monitor.quota.refreshFailed"));
  expect(remaining()).toBe(60);

  act(() => refreshButton().click());
  expect(refreshSubscriptionUsage).toHaveBeenLastCalledWith({ force: true });
  expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
  await act(async () => finish[2](usage(40)));
  expect(remaining()).toBe(40);
  expect(host.querySelector(".setting-error")).toBeNull();
});
