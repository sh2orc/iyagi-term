import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { t, useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it.each([
  ["ko", "split 좌우", "palette.splitRow", "split-row"],
  ["ko", "split stacked", "palette.splitColumn", "split-column"],
  ["en", "분할 좌우", "palette.splitRow", "split-row"],
  ["en", "분할 상하", "palette.splitColumn", "split-column"],
] as const)("%s palette finds and runs %s", (language, query, label, shortcut) => {
  const previousLanguage = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const dispatchShortcut = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => {
      useWorkbenchStore.getState().openModal({ kind: "palette" });
      root.render(<ControllerContext.Provider value={{ dispatchShortcut } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>);
    });
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".palette-list button")];
    // 라벨만 본다 — 단축키가 있는 행은 라벨 뒤에 조합(kbd)이 붙고, 그 조합은 접근 이름에 들어가지 않는다.
    expect(buttons.map((button) => button.textContent?.startsWith(t(label)))).toEqual([true]);
    act(() => buttons[0].click());
    expect(dispatchShortcut).toHaveBeenCalledTimes(1);
    expect(dispatchShortcut).toHaveBeenCalledWith(shortcut);
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.getState().closeModal();
    useI18nStore.setState({ language: previousLanguage });
    host.remove();
    vi.unstubAllGlobals();
  }
});
