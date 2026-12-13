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
const searchMatchRect = vi.fn<SessionController["searchMatchRect"]>();
const clearSearchHighlights = vi.fn<SessionController["clearSearchHighlights"]>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  searchJournals.mockResolvedValue({ matches: [], truncated: false, sessions_scanned: 0 });
  searchMatchRect.mockReturnValue(null);
  useWorkbenchStore.getState().openModal({ kind: "search" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ searchJournals, searchFocused, searchMatchRect, clearSearchHighlights } as unknown as SessionController}>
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
  searchMatchRect.mockReset();
  clearSearchHighlights.mockReset();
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
  it("기록 검색 중 단추에 초점을 유지하고 실패 안내를 입력칸과 재시도 단추에 연결한다", async () => {
    const request = pendingSearch();
    edit("build");
    const run = host.querySelector<HTMLButtonElement>(".modal-actions button")!;
    run.focus();
    act(() => { run.click(); });
    expect(run.disabled).toBe(false);
    expect(run.getAttribute("aria-disabled")).toBe("true");
    expect(run.getAttribute("aria-busy")).toBe("true");
    act(() => { run.click(); });
    expect(searchJournals).toHaveBeenCalledTimes(1);
    await act(async () => request.reject(new Error("offline")));
    expect(document.activeElement).toBe(run);
    expect(run.getAttribute("aria-disabled")).toBe("false");
    expect(run.getAttribute("aria-busy")).toBe("false");
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(t("search.journal.failed"));
    for (const control of [input, run]) {
      expect(control.getAttribute("aria-describedby")!.split(" ")).toContain(status.id);
    }
    edit("other");
    expect(input.getAttribute("aria-describedby")).toBe("terminal-search-hint");
    expect(run.hasAttribute("aria-describedby")).toBe(false);
  });

  it("검색어의 라벨과 범위 안내를 연결하고 입력기 조합 중 Enter는 검색하지 않는다", () => {
    expect(host.querySelector<HTMLLabelElement>("#search-title label")?.htmlFor).toBe(input.id);
    const hint = () => document.getElementById(input.getAttribute("aria-describedby")!)?.textContent;
    expect(hint()).toBe(t("search.journal.hint"));
    edit("검색");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    });
    expect(searchJournals).not.toHaveBeenCalled();
    scope("scrollback");
    expect(hint()).toBe(t("search.hint"));
  });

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
    searchFocused.mockReturnValue({ found: true, index: null, count: null });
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

describe("스크롤백 검색 위치", () => {
  it("지금 일치가 대화상자 밑에 깔리면 화면 반대쪽(위↔아래)으로 비켜 서고, 가리지 않으면 그대로 둔다", () => {
    scope("scrollback");
    edit("alpha");
    const dialog = host.querySelector<HTMLElement>(".search-dialog")!;
    let box = { left: 300, top: 80, right: 700, bottom: 350 };
    vi.spyOn(dialog.closest<HTMLElement>(".modal")!, "getBoundingClientRect").mockImplementation(() =>
      ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top }) as DOMRect);
    const below = () => dialog.classList.contains("below");
    searchFocused.mockReturnValue({ found: true, index: 1, count: 2 });
    // 대화상자 옆의 일치는 보인다 — 그대로.
    searchMatchRect.mockReturnValue({ left: 10, top: 170, right: 90, bottom: 190 });
    enter();
    expect(below()).toBe(false);
    // 밑에 깔린 일치 — 아래로 비켜 선다.
    searchMatchRect.mockReturnValue({ left: 390, top: 170, right: 470, bottom: 190 });
    enter();
    expect(below()).toBe(true);
    // 아래 자리에서 다음 일치를 덮으면 다시 위로.
    box = { left: 300, top: 390, right: 700, bottom: 650 };
    searchMatchRect.mockReturnValue({ left: 390, top: 590, right: 470, bottom: 610 });
    enter();
    expect(below()).toBe(false);
    // 찾지 못했으면 일치 자리를 묻지 않고, 화면 밖 일치(null)는 자리를 바꾸지 않는다.
    searchMatchRect.mockClear();
    searchFocused.mockReturnValue({ found: false, index: null, count: null });
    enter();
    expect(searchMatchRect).not.toHaveBeenCalled();
    searchFocused.mockReturnValue({ found: true, index: 2, count: 2 });
    searchMatchRect.mockReturnValue(null);
    enter();
    expect(below()).toBe(false);
  });

  it("몇 개 중 몇 번째인지 알리고, 검색어·범위를 바꾸거나 닫으면 남긴 강조를 지운다", () => {
    scope("scrollback");
    clearSearchHighlights.mockClear();
    edit("alpha");
    expect(clearSearchHighlights).toHaveBeenCalledTimes(1);
    searchFocused.mockReturnValue({ found: true, index: 3, count: 6 });
    enter();
    expect(searchFocused).toHaveBeenLastCalledWith("alpha", "next", { caseSensitive: false, regex: false });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.position", { index: 3, count: 6 }));
    // 위치를 모르면(강조 상한 초과) 예전 문구, 없으면 없다고 한다.
    searchFocused.mockReturnValue({ found: true, index: null, count: 1000 });
    enter();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.found"));
    searchFocused.mockReturnValue({ found: false, index: null, count: null });
    enter();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.none"));

    scope("journal");
    expect(clearSearchHighlights).toHaveBeenCalledTimes(2);
    act(() => useWorkbenchStore.getState().closeModal());
    expect(clearSearchHighlights).toHaveBeenCalledTimes(3);
  });
});

describe("찾기 옵션(대소문자 구분·정규식)", () => {
  const option = (index: 0 | 1) => host.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]')[index];

  it("스크롤백에서만 보이고, 켜면 강조를 지운 뒤 그 옵션으로 찾으며, 다시 열어도 기억한다", () => {
    expect(host.querySelector('[role="group"]')).toBeNull();
    scope("scrollback");
    expect(host.querySelector('[role="group"]')?.textContent).toBe(t("search.option.caseSensitive") + t("search.option.regex"));
    edit("Error");
    clearSearchHighlights.mockClear();
    act(() => option(0).click());
    expect(clearSearchHighlights).toHaveBeenCalledTimes(1);
    searchFocused.mockReturnValue({ found: true, index: 1, count: 2 });
    enter();
    expect(searchFocused).toHaveBeenLastCalledWith("Error", "next", { caseSensitive: true, regex: false });

    act(() => useWorkbenchStore.getState().closeModal());
    act(() => useWorkbenchStore.getState().openModal({ kind: "search" }));
    input = host.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
    expect(option(0).checked).toBe(true);
    act(() => option(0).click());
    expect(option(0).checked).toBe(false);
  });

  it("잘못된 정규식은 찾지 못했다고 하지 않고 식이 틀렸다고 알리며, 검색어를 고치면 그 표시를 지운다", () => {
    scope("scrollback");
    act(() => option(1).click());
    edit("fail(");
    searchFocused.mockReturnValue({ found: false, index: null, count: null, invalidPattern: true });
    enter();
    expect(searchFocused).toHaveBeenLastCalledWith("fail(", "next", { caseSensitive: false, regex: true });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.invalidRegex"));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const descriptions = () => input.getAttribute("aria-describedby")!.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    expect(descriptions()).toEqual([t("search.hint"), t("search.invalidRegex")]);
    expect(document.getElementById(input.getAttribute("aria-errormessage")!)?.textContent).toBe(t("search.invalidRegex"));
    edit("fail(ed)?");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(descriptions()).toEqual([t("search.hint")]);
    act(() => option(1).click());
  });
});
