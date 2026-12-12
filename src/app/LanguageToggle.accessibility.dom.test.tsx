import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { LanguageToggle } from "./Workbench";

// The toolbar control does not use the session controller.
vi.mock("../features/terminal/sessionController", () => ({ SessionController: class {} }));

it("announces the destination language and updates it after activation", () => {
  const previousLanguage = useI18nStore.getState().language;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    useI18nStore.setState({ language: "ko" });
    act(() => root.render(<LanguageToggle />));
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.getAttribute("aria-label")).toBe("영어로 전환");
    act(() => button.click());
    expect(useI18nStore.getState().language).toBe("en");
    expect(button.getAttribute("aria-label")).toBe("Switch to Korean");
    act(() => button.click());
    expect(button.getAttribute("aria-label")).toBe("영어로 전환");
  } finally {
    act(() => root.unmount());
    useI18nStore.setState({ language: previousLanguage });
    container.remove();
  }
});
