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
