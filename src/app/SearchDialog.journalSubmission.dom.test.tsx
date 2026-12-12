import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import type { SessionSearchResult } from "../generated/SessionSearchResult";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it("does not submit the same journal search twice before the pending state renders", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousModal = useWorkbenchStore.getState().modal;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let resolve!: (value: SessionSearchResult) => void;
  const searchJournals = vi.fn(() => new Promise<SessionSearchResult>(done => { resolve = done; }));
  const controller = { searchJournals, clearSearchHighlights: vi.fn() } as unknown as SessionController;
  try {
    act(() => useWorkbenchStore.getState().openModal({ kind: "search" }));
    act(() => root.render(<ControllerContext.Provider value={controller}><ModalHost platform="darwin" /></ControllerContext.Provider>));
    const input = host.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
    act(() => host.querySelectorAll<HTMLInputElement>('[name="search-scope"]')[1].click());
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "build");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(searchJournals).toHaveBeenCalledTimes(1);
    expect(searchJournals).toHaveBeenCalledWith("build");
    await act(async () => resolve({ matches: [{ session_id: "session", seq: "1", line: "build complete" }], truncated: false, sessions_scanned: 1 }));
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("build complete");
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ modal: previousModal });
    vi.unstubAllGlobals();
  }
});
