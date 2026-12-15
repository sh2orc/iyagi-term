import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AutomationProviderReport } from "../../generated/AutomationProviderReport";
import type { AutomationProviderRequest } from "../../generated/AutomationProviderRequest";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { ProviderPanel } from "./ProviderPanel";

const report = (): AutomationProviderReport => ({ revision: 1, paused: false, providers: [], recent: [] });

function mount(client: Pick<DaemonClient, "automationProviders">) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onPause = vi.fn();
  act(() => root.render(<ProviderPanel client={client} onPause={onPause} />));
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  return { host, onPause };
}

const settle = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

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
