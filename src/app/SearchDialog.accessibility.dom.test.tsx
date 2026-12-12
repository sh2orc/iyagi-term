import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it("names the terminal search dialog using its visible heading", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousModal = useWorkbenchStore.getState().modal;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => useWorkbenchStore.getState().openModal({ kind: "search" }));
    act(() => root.render(
      <ControllerContext.Provider value={{ clearSearchHighlights: vi.fn() } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>,
    ));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const titleId = dialog.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    const heading = document.getElementById(titleId!);
    expect(heading?.tagName).toBe("H2");
    expect(dialog.contains(heading)).toBe(true);
    expect(heading?.textContent).toBe(t("search.title"));
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ modal: previousModal });
    vi.unstubAllGlobals();
  }
});
