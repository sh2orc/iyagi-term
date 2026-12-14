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
