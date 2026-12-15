import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { useWorkbenchStore, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it("highlights literal matches, copies the original excerpt and closes only on successful navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pane: PaneMeta = {
    leafId: "pane", viewId: "view", sessionId: "session", workloadId: "work", title: "shell", cwd: "/work",
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const focusSessionPane = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const copyText = vi.fn();
  const archivedLine = "빌드 C++ 오류 · C+ 재시도 · c++";
  const controller = {
    searchJournals: vi.fn(async () => ({
      matches: [
        { session_id: "session", seq: "1", line: "C++ output" },
        { session_id: "closed", seq: "2", line: archivedLine },
      ],
      truncated: false, sessions_scanned: 2,
    })),
    clearSearchHighlights: vi.fn(), focusSessionPane, copyText,
  } as unknown as SessionController;
  try {
    act(() => {
      useWorkbenchStore.setState({ panes: { pane }, modal: { kind: "search" } });
      root.render(<ControllerContext.Provider value={controller}><ModalHost platform="darwin" /></ControllerContext.Provider>);
    });
    const input = host.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
    act(() => host.querySelectorAll<HTMLInputElement>('[name="search-scope"]')[1].click());
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " c++ ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const result = host.querySelector<HTMLButtonElement>("button.search-journal-excerpt")!;
    expect(result.textContent).toContain("C++ output");
    expect(result.querySelector("mark")?.textContent).toBe("C++");
    const archived = host.querySelector("div.search-journal-excerpt")!;
    expect(Array.from(archived.querySelectorAll("mark"), mark => mark.textContent)).toEqual(["C++", "c++"]);
    expect(archived.querySelector(".search-journal-line")?.textContent).toBe(archivedLine);
    act(() => archived.closest("li")!.querySelector("button")!.click());
    expect(copyText).toHaveBeenCalledWith(archivedLine);
    act(() => result.click());
    expect(focusSessionPane).toHaveBeenCalledWith("session");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("search");
    act(() => result.click());
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ panes: previous.panes, modal: previous.modal });
    vi.unstubAllGlobals();
  }
});
