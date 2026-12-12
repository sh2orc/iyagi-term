import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { SettingsButton } from "./SettingsButton";

it("opens general settings when the settings toolbar button is clicked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useWorkbenchStore.setState({ page: "terminal", modal: null, settingsGroup: null });
    await act(async () => root.render(<SettingsButton />));
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("settings.title")}"]`);
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(useWorkbenchStore.getState().page).toBe("settings");
    expect(useWorkbenchStore.getState().settingsGroup).toBe("general");
    expect(useWorkbenchStore.getState().modal).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useWorkbenchStore.setState(previous);
    vi.unstubAllGlobals();
  }
});
