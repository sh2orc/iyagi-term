import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AutomationPage } from "../../app/pageRoutes";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { AutomationButton } from "./AutomationButton";
import type { AutomationPageClient } from "./AutomationPage";
import { useAutomationStore } from "./automationStore";

const client = {
  automationList: async () => ({ rules: [], history: [] }),
  scheduleList: async () => [],
  automationAiGet: async () => ({ config: null }),
} as unknown as AutomationPageClient;

function Entry() {
  const page = useWorkbenchStore(state => state.page);
  return page === "automation"
    ? <Suspense fallback={null}><AutomationPage client={client} /></Suspense>
    : <AutomationButton />;
}

function snapshot<T>(store: { getState(): T; setState(state: T): void }) {
  const state = store.getState();
  return () => store.setState(state);
}

it.each(["ko", "en"] as const)("빈 예약 목록이 실제 한 번 예약 선택 경로를 알려 준다 (%s)", async language => {
  const restore = [snapshot(useWorkbenchStore), snapshot(useScheduleStore), snapshot(useAutomationStore), snapshot(useI18nStore)];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useI18nStore.setState({ language });
    await act(async () => root.render(<Entry />));
    await act(async () => host.querySelector<HTMLButtonElement>(".automation-button")!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    const heading = [...host.querySelectorAll(".automation-side h2")].find(h => h.textContent === t("automation.once.title"));
    const status = heading?.nextElementSibling;
    expect(status?.classList.contains("automation-empty")).toBe(true);
    const once = host.querySelector<HTMLInputElement>('input[name="automation-trigger"][value="once"]')!;
    expect(status?.textContent).toContain(t("automation.form.new"));
    expect(status?.textContent).toContain(t("automation.form.trigger"));
    expect(status?.textContent).toContain(once.closest("label")!.textContent!.trim());
    expect(host.querySelector("#automation-once")).toBeNull();
    await act(async () => once.click());
    expect(host.querySelector("#automation-once")).toBeTruthy();
  } finally {
    act(() => root.unmount());
    host.remove();
    restore.forEach(reset => reset());
    vi.unstubAllGlobals();
  }
});
