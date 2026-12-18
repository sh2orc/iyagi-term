import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { createI18nStore, t, useI18nStore } from "../i18n";
import { usePreferences } from "../store/preferences";
import { useWorkbenchStore } from "../store/workbenchStore";
import { SettingsPage } from "./SettingsPage";

it("테마와 언어 저장 실패 후 테마만 복구되면 언어 오류를 유지하고 언어만 다시 저장한다", async () => {
  const preferences = "iyagi.terminal-preferences.v1";
  const language = "iyagi.language.v1";
  const saved = new Map<string, string>();
  const failures = new Map<string, string>();
  const write = vi.fn((key: string, value: string) => {
    const error = failures.get(key);
    if (error) throw new DOMException("write failed", error);
    saved.set(key, value);
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const initialGroup = useWorkbenchStore.getState().settingsGroup;
  const initialLanguage = useI18nStore.getState().language;
  const initialTheme = usePreferences.getState().theme;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: write,
    removeItem: (key: string) => saved.delete(key),
  });
  try {
    useWorkbenchStore.setState({ settingsGroup: "general" });
    usePreferences.getState().setTheme("light");
    useI18nStore.getState().setLanguage("ko");
    await act(async () => root.render(<SettingsPage client={client} platform="darwin" />));
    const choose = (id: string, value: string) => act(() => {
      const select = container.querySelector<HTMLSelectElement>(`[data-setting-id="${id}"] select`)!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const alert = () => container.querySelector(".settings-header [role=alert]");
    const retry = () => act(() => alert()!.querySelector("button")!.click());
    const savedTheme = () => JSON.parse(saved.get(preferences)!).state.theme;
    const savedLanguage = () => createI18nStore(localStorage).getState().language;

    failures.set(preferences, "SecurityError");
    failures.set(language, "QuotaExceededError");
    choose("theme", "dark");
    choose("language", "en");
    expect(alert()?.textContent).toContain(t("settings.saveBlocked"));
    expect(savedTheme()).toBe("light");
    expect(savedLanguage()).toBe("ko");

    failures.delete(preferences);
    write.mockClear();
    retry();
    expect(write.mock.calls.map(([key]) => key).sort()).toEqual([language, preferences]);
    expect(savedTheme()).toBe("dark");
    expect(savedLanguage()).toBe("ko");
    expect(useI18nStore.getState().language).toBe("en");
    expect(alert()?.textContent).toContain(t("settings.saveQuota"));
    expect(alert()?.textContent).not.toContain(t("settings.saveBlocked"));
    expect(alert()?.textContent).toContain(t("settings.retrySaveFailed", { count: 1 }));

    failures.clear();
    write.mockClear();
    retry();
    expect(write.mock.calls.map(([key]) => key)).toEqual([language]);
    expect(savedTheme()).toBe("dark");
    expect(savedLanguage()).toBe("en");
    expect(alert()).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    client.dispose();
    failures.clear();
    useWorkbenchStore.setState({ settingsGroup: initialGroup });
    usePreferences.getState().setTheme(initialTheme);
    useI18nStore.getState().setLanguage(initialLanguage);
    vi.unstubAllGlobals();
  }
});
