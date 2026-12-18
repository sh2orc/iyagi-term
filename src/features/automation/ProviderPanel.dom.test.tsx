import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import type { AutomationProviderRequest } from "../../generated/AutomationProviderRequest";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { ProviderPanel } from "./ProviderPanel";

registerCatalog("automationPage", automationPageCatalog);

const report = (): AutomationProviderReport => ({ revision: 1, paused: false, providers: [], recent: [] });

function mount(client: Pick<DaemonClient, "automationProviders">) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onPause = vi.fn();
  const render = (trace?: (id: string) => void) =>
    act(() => root.render(<ProviderPanel client={client} onPause={onPause} trace={trace} />));
  render();
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  return { host, onPause, render };
}

const settle = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

it("빈 요청 기록은 Tab으로 건너뛰고 새로고침 후 기록이 생기면 탐색할 수 있다", async () => {
  const { host } = mount({ automationProviders: vi.fn()
    .mockResolvedValueOnce(report())
    .mockResolvedValueOnce({ ...report(), recent: [{
      at_ms: 1700000000000, correlation_id: "", request_id: "", provider_id: null,
      fallback: false, attempt: 0, elapsed_ms: 0, outcome: "paused",
    }] }) });
  await act(settle);
  const details = host.querySelector("details")!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(details.textContent).toContain(t("automation.provider.empty"));
  expect(details.querySelector('ol[tabindex="0"]')).toBeNull();
  const refresh = [...host.querySelectorAll("button")].find(button => button.textContent === t("automation.provider.refresh"))!;
  await act(async () => refresh.click());
  expect(details.querySelectorAll('ol[tabindex="0"] li')).toHaveLength(1);
});

it("자동 조회 실패 시 요청 기록과 초점을 유지하고 다시 조회하면 최신 상태를 표시한다", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const recent: AutomationProviderReport["recent"] = [{
    at_ms: 1700000000000, correlation_id: "", request_id: "", provider_id: null,
    fallback: false, attempt: 0, elapsed_ms: 0, outcome: "paused",
  }];
  const { host } = mount({ automationProviders: vi.fn()
    .mockResolvedValueOnce({ ...report(), recent })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...report(), paused: true, recent: [{ ...recent[0], at_ms: 1700000010000 }, ...recent] }) });
  await act(settle);
  const details = host.querySelector("details")!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  const history = details.querySelector("ol")!;
  history.focus();
  expect(document.activeElement).toBe(history);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.provider.error"));
  expect.soft(details.querySelectorAll("li")).toHaveLength(1);
  expect(document.activeElement === history).toBe(true);
  const control = host.querySelector(".provider-controls button")!;
  expect(control.getAttribute("aria-disabled")).toBe("true");
  const refresh = host.querySelector<HTMLButtonElement>('button[aria-describedby="provider-status-error"]')!;
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(control.textContent).toBe(t("automation.provider.resume"));
  expect(details.querySelectorAll("li")).toHaveLength(2);
});

it("상위 화면이 갱신돼도 요청 100건을 다시 가공하지 않고 최신 추적 동작을 사용한다", async () => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const recent: AutomationProviderReport["recent"] = Array.from({ length: 100 }, (_, i) => ({
    at_ms: 1700000000000 + i, correlation_id: id, request_id: id, provider_id: "0123456789abcdef",
    fallback: false, attempt: 1, elapsed_ms: 30, outcome: "success",
  }));
  const slice = vi.spyOn(recent, "slice");
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  onTestFinished(() => { format.mockRestore(); });
  const { host, render } = mount({ automationProviders: vi.fn().mockResolvedValue({ ...report(), recent }) });
  await act(settle);
  render(vi.fn());
  const details = host.querySelector("details")!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(details.querySelectorAll("li")).toHaveLength(100);
  expect([slice.mock.calls.length, format.mock.calls.length]).toEqual([1, 100]);
  const trace = vi.fn();
  for (let i = 0; i < 5; i++) render(value => trace(i, value));
  expect([slice.mock.calls.length, format.mock.calls.length]).toEqual([1, 100]);
  details.querySelector("li button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(trace).toHaveBeenCalledWith(4, id);
});

it("재조회한 기록이 같으면 날짜를 다시 계산하지 않고 같은 요청의 결과 변경은 반영한다", async () => {
  const data = report();
  data.recent.push({
    at_ms: 1700000000000, correlation_id: "", request_id: "", provider_id: "0123456789abcdef",
    fallback: false, attempt: 1, elapsed_ms: 0, outcome: "started",
  });
  const { host } = mount({ automationProviders: async () => structuredClone(data) });
  await act(settle);
  const details = host.querySelector("details")!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(details.querySelector("li")?.textContent).toContain(t("automation.provider.started"));
  const refresh = [...host.querySelectorAll("button")].find(button => button.textContent === t("automation.provider.refresh"))!;
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  onTestFinished(() => { format.mockRestore(); });
  await act(async () => refresh.click());
  expect(format).not.toHaveBeenCalled();
  data.recent[0].outcome = "success";
  await act(async () => refresh.click());
  expect(details.querySelector("li")?.textContent).toContain(t("automation.provider.success"));
});

it("장애 대기 시간이 끝난 뒤 회복 확인 요청이 시작되면 다음 요청 안내 대신 응답 대기를 표시한다", async () => {
  const provider = {
    provider_id: "0123456789abcdef", label: "Local", requests: 3, errors: 3, elapsed_ms: 300,
    input_tokens: 0, output_tokens: 0, token_samples: 0, cost_microusd: 0, cost_samples: 0,
    consecutive_failures: 3, open_until_ms: Date.now() - 1000, last_outcome: "timeout" as const, in_flight: 0,
  };
  const { host } = mount({ automationProviders: vi.fn()
    .mockResolvedValueOnce({ ...report(), providers: [provider] })
    .mockResolvedValueOnce({ ...report(), providers: [{ ...provider, in_flight: 1 }] }) });
  await act(settle);
  const details = host.querySelector("details")!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  const state = () => details.querySelector("article strong")?.textContent;
  expect(state()).toBe(t("automation.provider.probe"));
  const refresh = [...host.querySelectorAll("button")].find(button => button.textContent === t("automation.provider.refresh"))!;
  await act(async () => refresh.click());
  expect(state()).toBe(t("automation.provider.busy"));
});

it("일시정지 응답이 유실되면 상세를 열지 않고 상태만 다시 읽고 새로고침에 초점을 유지한다", async () => {
  let resolveRead!: (value: AutomationProviderReport) => void;
  const refresh = new Promise<AutomationProviderReport>(resolve => { resolveRead = resolve; });
  const automationProviders = vi.fn<(request: AutomationProviderRequest) => Promise<AutomationProviderReport>>()
    .mockResolvedValueOnce(report())
    .mockRejectedValueOnce(new Error("lost response"))
    .mockReturnValueOnce(refresh);
  const { host, onPause } = mount({ automationProviders });
  await act(settle);
  const control = host.querySelector<HTMLButtonElement>(".provider-controls button")!;
  await act(async () => { control.click(); });
  const error = host.querySelector('[role="alert"]')!;
  expect(error.textContent).toBe(t("automation.provider.error"));
  const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent === t("automation.provider.refresh"))!;
  expect(button.closest("details")).toBeNull();
  expect(button.getAttribute("aria-describedby")).toBe(error.id);
  button.focus();
  act(() => { button.click(); button.click(); });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await act(async () => { resolveRead({ ...report(), paused: true, revision: 2 }); });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause", "read"]);
  expect(onPause).toHaveBeenLastCalledWith(true, 2);
  expect(control.textContent).toBe(t("automation.provider.resume"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button.hasAttribute("aria-describedby")).toBe(false);
  expect(button.getAttribute("aria-disabled")).toBe("false");
  expect(document.activeElement).toBe(button);
  expect(host.querySelector("details")!.open).toBe(false);
});

it("provider_conflict 거절이면 충돌 문구를 알리고 일반 실패 문구는 띄우지 않는다", async () => {
  const automationProviders = vi.fn(async (request: AutomationProviderRequest) => {
    if (request.action === "read") return report();
    throw new RpcClientError("REQUEST_CONFLICT", "refresh provider status", false, { reason_code: "provider_conflict" });
  });
  const { host } = mount({ automationProviders });
  await act(async () => { await settle(); });
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await act(async () => {
    host.querySelector<HTMLButtonElement>(".provider-controls button")!.click();
    await settle();
  });

  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.provider.conflict"));
  expect(host.textContent).not.toContain(t("automation.provider.error"));
});

it("전체 실행 일시정지 요청 중에는 확인된 상태와 응답 대기를 함께 알린다", async () => {
  let finish!: (value: AutomationProviderReport) => void;
  const automationProviders = vi.fn<(request: AutomationProviderRequest) => Promise<AutomationProviderReport>>()
    .mockResolvedValueOnce(report())
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const { host, onPause } = mount({ automationProviders });
  await act(settle);
  const control = host.querySelector<HTMLButtonElement>(".provider-controls button")!;
  const status = host.querySelector<HTMLElement>(".provider-controls [aria-live]")!;
  expect(status.textContent).toBe(t("automation.provider.running"));
  const hint = () => document.getElementById(control.getAttribute("aria-describedby")!)?.textContent;
  expect(hint()).toBe(t("automation.provider.hint"));

  act(() => { control.click(); });
  expect(status.textContent).toContain(t("automation.provider.running"));
  expect(status.textContent).toContain(t("automation.provider.busy"));
  expect(status.getAttribute("aria-busy")).toBe("true");
  expect(control.getAttribute("aria-busy")).toBe("true");
  expect(control.getAttribute("aria-disabled")).toBe("true");
  act(() => { control.click(); });
  expect(automationProviders.mock.calls.map(([request]) => request.action)).toEqual(["read", "pause"]);

  await act(async () => { finish({ ...report(), paused: true, revision: 2 }); });
  expect(onPause).toHaveBeenLastCalledWith(true, 2);
  expect(status.textContent).toBe(t("automation.provider.paused"));
  expect(hint()).toContain("새 전송을 다시 허용합니다");
  expect(status.getAttribute("aria-busy")).toBe("false");
  expect(control.getAttribute("aria-busy")).toBe("false");
});
