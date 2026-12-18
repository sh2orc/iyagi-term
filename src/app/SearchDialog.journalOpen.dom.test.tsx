import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

it("navigates journal rows with arrows, copies literal excerpts and closes only on successful navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pane: PaneMeta = {
    leafId: "pane", viewId: "view", sessionId: "session", workloadId: "work", title: "shell", cwd: "/work",
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  const focusLeaf = vi.fn();
  const focusSessionPane = vi.fn(SessionController.prototype.focusSessionPane).mockReturnValueOnce(false);
  const copyText = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const archivedLine = "빌드 C++ 오류 · C+ 재시도 · c++";
  const controller = {
    searchJournals: vi.fn(async () => ({
      matches: [
        { session_id: "session", seq: "1", line: "C++ output" },
        { session_id: "closed", seq: "2", line: archivedLine },
      ],
      truncated: false, sessions_scanned: 2,
    })),
    clearSearchHighlights: vi.fn(), focusSessionPane, focusLeaf, copyText,
  } as unknown as SessionController;
  try {
    act(() => {
      // 로컬 기록과 같은 세션 ID를 가진 원격 창이 먼저 열려 있다.
      const remote = { ...pane, leafId: "remote", viewId: "remote-view", hostId: "remote" };
      const other = { ...remote, leafId: "other", viewId: "other-view", sessionId: "closed" };
      useWorkbenchStore.setState({ panes: { remote, other, pane }, modal: { kind: "search" } });
      root.render(<ControllerContext.Provider value={controller}><ModalHost platform="darwin" /></ControllerContext.Provider>);
    });
    const input = host.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
    act(() => host.querySelectorAll<HTMLInputElement>('[name="search-scope"]')[1].click());
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " c++ ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    // 같은 줄에 여러 번 일치해도 표시된 기록은 두 건이다.
    const status = host.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.textContent).toBe(t("search.journal.resultCount", { count: 2 }));
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(status!.id);
    expect(host.querySelector(".modal-actions button")?.getAttribute("aria-describedby")).toBe(status!.id);
    const firstResult = () => host.querySelector<HTMLButtonElement>("button.search-journal-excerpt")!;
    const result = firstResult();
    expect(result.textContent).toContain("C++ output");
    expect(result.querySelector("mark")?.textContent).toBe("C++");
    expect(host.querySelectorAll("button.search-journal-excerpt")).toHaveLength(1);
    const archived = host.querySelector("div.search-journal-excerpt")!;
    expect(Array.from(archived.querySelectorAll("mark"), mark => mark.textContent)).toEqual(["C++", "c++"]);
    expect(archived.querySelector(".search-journal-line")?.textContent).toBe(archivedLine);
    const copy = archived.closest("li")!.querySelector("button")!;
    const arrow = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    input.focus();
    act(() => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
    expect(arrow("ArrowDown")).toBe(false);
    act(() => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
    expect(arrow("ArrowDown", { shiftKey: true })).toBe(false);
    expect(arrow("ArrowDown", { isComposing: true })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(arrow("ArrowDown")).toBe(true);
    expect(document.activeElement).toBe(result);
    arrow("ArrowDown");
    expect(document.activeElement).toBe(copy);
    arrow("ArrowUp");
    expect(document.activeElement).toBe(result);
    arrow("ArrowUp");
    expect(document.activeElement).toBe(input);
    arrow("ArrowUp");
    expect(document.activeElement).toBe(copy);
    arrow("ArrowDown");
    expect(document.activeElement).toBe(input);
    host.querySelector<HTMLButtonElement>(".modal-actions button")!.focus();
    arrow("ArrowUp");
    expect(document.activeElement).toBe(copy);
    expect(copyText).not.toHaveBeenCalled();
    await act(async () => copy.click());
    expect(copyText).toHaveBeenCalledWith(archivedLine);
    const manual = archived.closest("li")!.querySelector("textarea");
    expect(manual?.value).toBe(archivedLine);
    expect(manual?.readOnly).toBe(true);
    expect(document.activeElement).toBe(manual);
    expect(arrow("ArrowUp")).toBe(false);
    expect(document.activeElement).toBe(manual);
    expect([manual?.selectionStart, manual?.selectionEnd]).toEqual([0, archivedLine.length]);
    expect(focusSessionPane).not.toHaveBeenCalled();
    let finishCopy!: (copied: boolean) => void;
    copyText.mockImplementationOnce(() => new Promise<boolean>(resolve => { finishCopy = resolve; }));
    copy.focus();
    await act(async () => copy.click());
    manual!.focus();
    expect(document.activeElement).toBe(manual);
    await act(async () => finishCopy(true));
    expect(host.querySelector(".search-journal-results textarea")).toBeNull();
    expect(document.activeElement === copy).toBe(true);
    expect(input.value).toBe(" c++ ");
    expect(copyText).toHaveBeenCalledTimes(2);
    // 이동할 세션이 닫혀도 같은 행에서 키보드 탐색을 계속한다.
    result.focus();
    const sameRowCopy = result.nextElementSibling!;
    const panes = useWorkbenchStore.getState().panes;
    act(() => useWorkbenchStore.setState({ panes: {} }));
    expect(result.isConnected).toBe(false);
    expect(document.activeElement).toBe(sameRowCopy);
    arrow("ArrowDown");
    expect(document.activeElement).toBe(copy);
    act(() => useWorkbenchStore.setState({ panes }));
    expect(document.activeElement).toBe(copy);
    act(() => firstResult().click());
    expect(focusSessionPane).toHaveBeenCalledWith("session", "local");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("search");
    expect(host.querySelector(".search-journal-results [role=alert]")?.textContent).toBe(t("search.journal.gotoFailed"));
    expect(input.value).toBe(" c++ ");
    expect(copy.isConnected).toBe(true);
    act(() => firstResult().click());
    expect(focusLeaf).toHaveBeenCalledWith("pane");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    useWorkbenchStore.setState({ panes: previous.panes, modal: previous.modal });
    vi.unstubAllGlobals();
  }
});
