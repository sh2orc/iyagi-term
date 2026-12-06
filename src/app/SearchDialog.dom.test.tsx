import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import type { SessionSearchResult } from "../generated/SessionSearchResult";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
let input: HTMLInputElement;
const searchJournals = vi.fn<SessionController["searchJournals"]>();
const searchFocused = vi.fn<SessionController["searchFocused"]>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  searchJournals.mockResolvedValue({ matches: [], truncated: false, sessions_scanned: 0 });
  useWorkbenchStore.getState().openModal({ kind: "search" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ searchJournals, searchFocused } as unknown as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
  input = host.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
  scope("journal");
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  searchJournals.mockReset();
  searchFocused.mockReset();
  vi.unstubAllGlobals();
});

function scope(value: "journal" | "scrollback"): void {
  const radios = host.querySelectorAll<HTMLInputElement>('[name="search-scope"]');
  act(() => radios[value === "scrollback" ? 0 : 1].click());
}

function edit(text: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enter(): void {
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
}

function pendingSearch() {
  let resolve!: (result: SessionSearchResult) => void;
  let reject!: (reason: Error) => void;
  searchJournals.mockReturnValueOnce(new Promise((ok, fail) => { resolve = ok; reject = fail; }));
  return { resolve, reject };
}

function result(line: string): SessionSearchResult {
  return { matches: [{ session_id: "terminal-1", seq: "1", line }], truncated: false, sessions_scanned: 1 };
}

describe("터미널 기록 검색", () => {
  it.each(["success", "failure"])("늦게 끝난 이전 검색(%s)이 최신 검색 결과를 덮지 않는다", async (outcome) => {
    const old = pendingSearch();
    const latest = pendingSearch();
    edit("build");
    enter();
    edit("deploy");
    enter();
    await act(async () => latest.resolve(result("deploy complete")));
    await act(async () => {
      if (outcome === "success") old.resolve(result("build failed"));
      else old.reject(new Error("timeout"));
    });
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("deploy complete");
    expect(host.textContent).not.toContain(t("search.journal.failed"));
    edit("test");
    expect(host.querySelector(".search-journal-results")).toBeNull();
  });

  it("검색 범위를 바꾸면 대기 중이던 저널 응답이 스크롤백 검색 상태를 지우지 않는다", async () => {
    const old = pendingSearch();
    edit("build");
    enter();
    scope("scrollback");
    searchFocused.mockReturnValue(true);
    enter();
    await act(async () => old.resolve(result("previous search")));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.found"));
    scope("journal");
    expect(host.querySelector(".search-journal-results")).toBeNull();
  });

  it("같은 검색어와 범위로 돌아와도 첫 요청이 두 번째 요청의 대기를 끝내지 않는다", async () => {
    const first = pendingSearch();
    const second = pendingSearch();
    edit("build");
    enter();
    scope("scrollback");
    scope("journal");
    enter();
    await act(async () => first.resolve(result("obsolete output")));
    expect(host.querySelector(".search-journal-results")).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.journal.searching"));
    await act(async () => second.resolve(result("current output")));
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("current output");
  });

  it("빈 검색과 대기 중 중복 제출을 막고, 실패 후 같은 검색어로 다시 시도한다", async () => {
    edit("   ");
    enter();
    expect(searchJournals).not.toHaveBeenCalled();
    const first = pendingSearch();
    edit("build");
    enter();
    enter();
    expect(searchJournals).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.journal.searching"));
    await act(async () => first.reject(new Error("offline")));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.journal.failed"));
    const retry = pendingSearch();
    act(() => host.querySelector<HTMLButtonElement>(".modal-actions button")!.click());
    await act(async () => retry.resolve(result("build passed")));
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("build passed");
    expect(searchJournals.mock.calls).toEqual([["build"], ["build"]]);
  });
});
