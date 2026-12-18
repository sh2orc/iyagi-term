import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import type { RegroupPlan } from "../features/terminal/regroup";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it.each([false, true])("labels the regroup dialog and describes its purpose (changed: %s)", async (changed) => {
  const plan: RegroupPlan = {
    options: { noProjectTitle: "Other" }, groups: [], changed, tabsBefore: 2, tabsAfter: 1,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useWorkbenchStore.getState().openModal({ kind: "regroup", plan });
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>,
    ));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const titleId = dialog.getAttribute("aria-labelledby")!;
    const descriptionId = dialog.getAttribute("aria-describedby")!;
    expect(dialog.querySelector(`#${titleId}`)?.textContent).toBe(t("regroup.title"));
    expect(dialog.querySelector(`#${descriptionId}`)?.textContent).toBe(t("regroup.description"));
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.getState().closeModal();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["composition", "WebKit 229", "repeat", "prevented"])("regroup preview ignores %s Escape but closes on plain Escape", async mode => {
  const plan: RegroupPlan = {
    options: { noProjectTitle: "Other" }, groups: [], changed: true, tabsBefore: 2, tabsAfter: 1,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    useWorkbenchStore.getState().openModal({ kind: "regroup", plan });
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>,
    ));
    const list = host.querySelector<HTMLElement>(".regroup-list")!;
    list.focus();
    const escape = (options: KeyboardEventInit = {}) =>
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options });
    const event = escape({ isComposing: mode === "composition", repeat: mode === "repeat" });
    if (mode === "WebKit 229") Object.defineProperty(event, "keyCode", { value: 229 });
    if (mode === "prevented") event.preventDefault();
    act(() => { list.dispatchEvent(event); });
    expect(list.isConnected).toBe(true);
    expect(document.activeElement).toBe(list);
    act(() => { list.dispatchEvent(escape()); });
    expect(useWorkbenchStore.getState().modal).toBeNull();
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.getState().closeModal();
    host.remove();
    vi.unstubAllGlobals();
  }
});
