import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { NO_SEARCH_MATCH } from "../features/terminal/terminalSearch";
import type { SessionSearchResult } from "../generated/SessionSearchResult";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
let input: HTMLInputElement;
const focusedSelectionText = vi.fn<SessionController["focusedSelectionText"]>();
const searchJournals = vi.fn<SessionController["searchJournals"]>();
const searchFocused = vi.fn<SessionController["searchFocused"]>();
const searchMatchRect = vi.fn<SessionController["searchMatchRect"]>();
const clearSearchHighlights = vi.fn<SessionController["clearSearchHighlights"]>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  searchJournals.mockResolvedValue({ matches: [], truncated: false, sessions_scanned: 0 });
  // 진짜 컨트롤러처럼 찾지 못한 결과를 돌려준다 — 입력하는 동안에도 찾므로 단추를 누르기 전에 불린다.
  searchFocused.mockReturnValue(NO_SEARCH_MATCH);
  searchMatchRect.mockReturnValue(null);
  useWorkbenchStore.getState().openModal({ kind: "search" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ focusedSelectionText, searchJournals, searchFocused, searchMatchRect, clearSearchHighlights } as unknown as SessionController}>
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
  focusedSelectionText.mockReset();
  searchFocused.mockReset();
  searchMatchRect.mockReset();
  clearSearchHighlights.mockReset();
  vi.unstubAllGlobals();
});

function scope(value: "journal" | "scrollback"): void {
  const radios = host.querySelectorAll<HTMLInputElement>('[name="search-scope"]');
  act(() => radios[value === "scrollback" ? 0 : 1].click());
}

function descriptions() {
  return input.getAttribute("aria-describedby")!.split(" ")
    .map(id => document.getElementById(id)?.textContent);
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
  it("기록 검색만 UTF-8 바이트 초과를 안내하고 앞뒤 공백을 뺀 256바이트는 허용한다", async () => {
    const long = "한".repeat(86);
    edit(long);
    const button = host.querySelector<HTMLButtonElement>(".modal-actions button")!;
    await act(async () => { enter(); button.click(); });
    expect(searchJournals).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    expect(input.value).toBe(long);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const message = t("search.journal.tooLong", { bytes: 258, limit: 256 });
    expect(descriptions()).toContain(message);
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(message);

    scope("scrollback");
    expect(searchFocused.mock.calls.at(-1)?.[0]).toBe(long);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(descriptions()).not.toContain(message);
    scope("journal");
    expect(descriptions()).toContain(message);
    const exact = "한".repeat(84) + "🙂";
    edit(`  ${exact}  `);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(descriptions()).not.toContain(message);
    expect(host.querySelector<HTMLButtonElement>(".modal-actions button")!.disabled).toBe(false);
    await act(async () => enter());
    expect(searchJournals).toHaveBeenCalledTimes(1);
    expect(searchJournals).toHaveBeenCalledWith(exact);
  });

  it("결과가 나온 뒤에도 Enter를 누르고 있으면 기록을 다시 검색하지 않고 새 입력만 받는다", async () => {
    searchJournals.mockResolvedValueOnce(result("build passed"));
    edit("build");
    await act(async () => enter());
    expect(host.querySelector(".search-journal-line")?.textContent).toBe("build passed");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }));
    });
    expect(searchJournals).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".search-journal-line")?.textContent).toBe("build passed");

    const run = host.querySelector<HTMLButtonElement>(".modal-actions button")!;
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    run.dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);

    await act(async () => enter());
    expect(searchJournals).toHaveBeenCalledTimes(2);
  });

  it.each([
    { truncated: true, line: "", key: "search.journal.truncatedEmpty" },
    { truncated: true, line: "build passed", key: "search.journal.truncated" },
    { truncated: false, line: "", key: "search.none" },
  ] as const)("검색 한도와 실제 일치 여부에 맞는 상태 하나를 알린다 ($key)", async ({ truncated, line, key }) => {
    const request = pendingSearch();
    edit("build");
    enter();
    await act(async () => request.resolve({
      matches: line ? result(line).matches : [], truncated, sessions_scanned: 1,
    }));
    const statuses = host.querySelectorAll('[role="status"]');
    expect(statuses).toHaveLength(1);
    expect(statuses[0].textContent).toBe(t(key));
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(statuses[0].id);
    expect(host.querySelector(".modal-actions button")?.getAttribute("aria-describedby")).toBe(statuses[0].id);
    if (truncated) expect(host.textContent).not.toContain(t("search.none"));
    if (line) expect(host.querySelector(".search-journal-line")?.textContent).toBe(line);
  });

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
    expect(descriptions()).toEqual([t("search.journal.hint")]);
    edit("검색");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    });
    expect(searchJournals).not.toHaveBeenCalled();
    scope("scrollback");
    expect(descriptions()).toEqual([t("search.hint"), t("search.none")]);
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

  it("기록 검색어 앞뒤 공백만 바꾸면 대기 중인 요청과 완료된 결과를 유지한다", async () => {
    const pending = pendingSearch();
    edit("build");
    enter();
    edit("  build ");
    expect(input.value).toBe("  build ");
    enter();
    expect(searchJournals.mock.calls).toEqual([["build"]]);
    await act(async () => pending.resolve(result("build complete")));
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("build complete");
    edit("build");
    expect(host.querySelector(".search-journal-results")?.textContent).toContain("build complete");
    edit("build failed");
    expect(host.querySelector(".search-journal-results")).toBeNull();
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
    expect(descriptions()).toEqual([t("search.hint"), t("search.invalidRegex")]);
    expect(document.getElementById(input.getAttribute("aria-errormessage")!)?.textContent).toBe(t("search.invalidRegex"));
    // 고친 식은 Enter 없이 바로 다시 찾아 본다 — 표시가 지워지고 결과가 바로 보인다.
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    edit("fail(ed)?");
    expect(searchFocused).toHaveBeenLastCalledWith("fail(ed)?", "next", { caseSensitive: false, regex: true });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("search.position", { index: 1, count: 1 }));
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(descriptions()).toEqual([t("search.hint")]);
    act(() => option(1).click());
  });
});

describe("입력하면서 찾기", () => {
  const status = () => host.querySelector('[role="status"]')?.textContent ?? "";
  const plain = { caseSensitive: false, regex: false };
  /** 찾기 옵션은 앱이 켜져 있는 동안 기억되므로 앞선 시험이 남긴 켜진 옵션을 끈다. */
  const plainFlags = (): void => {
    for (const box of host.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]')) {
      if (box.checked) act(() => box.click());
    }
  };

  function reopenWithSelection(text: string): void {
    act(() => useWorkbenchStore.getState().closeModal());
    focusedSelectionText.mockClear().mockReturnValue(text);
    act(() => useWorkbenchStore.getState().openModal({ kind: "search" }));
    input = host.querySelector<HTMLInputElement>("#terminal-search-query")!;
  }

  it("선택한 한 줄을 덮어쓸 수 있게 채우고 Enter를 누를 때 처음 찾는다", () => {
    scope("scrollback");
    plainFlags();
    const text = "오류 [E42] ";
    reopenWithSelection(text);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(text);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, text.length]);
    expect(searchFocused).not.toHaveBeenCalled();
    expect(searchJournals).not.toHaveBeenCalled();
    enter();
    expect(searchFocused.mock.calls).toEqual([[text, "next", plain]]);
    edit("다른 오류");
    expect(input.value).toBe("다른 오류");
    expect(focusedSelectionText).toHaveBeenCalledTimes(1);
  });

  it("여러 줄, 공백, 긴 출력과 정규식 모드에서는 검색창을 비워 둔다", () => {
    scope("scrollback");
    plainFlags();
    for (const text of ["a\nb", "a\rb", "   ", "x".repeat(513)]) {
      reopenWithSelection(text);
      expect(input.value).toBe("");
    }
    act(() => host.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]')[1].click());
    reopenWithSelection("[error");
    expect(input.value).toBe("");
    expect(searchFocused).not.toHaveBeenCalled();
    plainFlags();
  });

  it("검색어를 지운 뒤 Enter와 이전·다음으로 결과 없음 안내가 다시 나타나지 않는다", () => {
    scope("scrollback");
    plainFlags();
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".search-dialog .modal-actions button")];
    expect(buttons).toHaveLength(2);
    edit("missing");
    expect(status()).toBe(t("search.none"));
    edit("");
    searchFocused.mockClear();
    enter();
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })); });
    for (const button of buttons) act(() => button.click());
    expect(status()).toBe("");
    expect(searchFocused).not.toHaveBeenCalled();
    expect(buttons.every(button => button.disabled)).toBe(true);
    edit(" ");
    expect(buttons.every(button => !button.disabled)).toBe(true);
    expect(searchFocused).toHaveBeenCalledWith(" ", "next", plain);
  });

  it("검색창에서 ↑↓로 이전·다음 일치를 찾고 조합과 선택에 쓰는 키는 그대로 둔다", () => {
    scope("scrollback");
    plainFlags();
    input.focus();
    const arrow = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { input.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(arrow("ArrowDown")).toBe(false);
    searchFocused.mockReturnValue({ found: true, index: 1, count: 3 });
    edit("오류");
    searchFocused.mockClear();
    expect(arrow("ArrowUp", { shiftKey: true })).toBe(false);
    expect(arrow("ArrowDown", { isComposing: true })).toBe(false);
    expect(searchFocused).not.toHaveBeenCalled();

    searchFocused.mockReturnValueOnce({ found: true, index: 3, count: 3 });
    expect(arrow("ArrowUp")).toBe(true);
    expect(status()).toBe(t("search.position", { index: 3, count: 3 }));
    expect(arrow("ArrowDown")).toBe(true);
    expect(status()).toBe(t("search.position", { index: 1, count: 3 }));
    expect(searchFocused.mock.calls).toEqual([["오류", "previous", plain], ["오류", "next", plain]]);
    expect(document.activeElement).toBe(input);
  });

  it("글자를 칠 때마다 바로 찾아 몇 개 중 몇 번째인지 알리고, Enter는 다음 일치로 간다", () => {
    scope("scrollback");
    plainFlags();
    searchFocused.mockReturnValue({ found: true, index: 1, count: 3 });
    edit("alp");
    expect(searchFocused.mock.calls).toEqual([["alp", "next", plain]]);
    expect(status()).toBe(t("search.position", { index: 1, count: 3 }));
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    edit("alpha");
    expect(searchFocused).toHaveBeenLastCalledWith("alpha", "next", plain);
    expect(status()).toBe(t("search.position", { index: 1, count: 1 }));
    // Enter는 같은 검색어의 다음 일치다.
    searchFocused.mockReturnValue({ found: true, index: 2, count: 3 });
    searchFocused.mockClear();
    enter();
    expect(searchFocused.mock.calls).toEqual([["alpha", "next", plain]]);
    expect(status()).toBe(t("search.position", { index: 2, count: 3 }));
    // 지워 빈 검색어가 되면 찾지 않고 알림도 비운다.
    searchFocused.mockClear();
    edit("");
    expect(searchFocused).not.toHaveBeenCalled();
    expect(status()).toBe("");
    // 다시 같은 글자를 쳐도 찾는다.
    edit("alpha");
    expect(searchFocused).toHaveBeenCalledTimes(1);
  });

  it("기록에서 스크롤백으로 돌아오면 같은 검색어와 옵션으로 다시 찾는다", () => {
    scope("scrollback");
    plainFlags();
    searchFocused.mockReturnValue({ found: true, index: 1, count: 3 });
    edit("alpha");
    scope("journal");
    expect(status()).toBe("");
    searchFocused.mockReturnValue({ found: true, index: 2, count: 3 });
    searchFocused.mockClear();
    scope("scrollback");
    expect(searchFocused.mock.calls).toEqual([["alpha", "next", plain]]);
    expect(status()).toBe(t("search.position", { index: 2, count: 3 }));
  });

  it("기록 범위에서는 단추로만 찾는다", () => {
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    edit("build");
    expect(searchFocused).not.toHaveBeenCalled();
    expect(searchJournals).not.toHaveBeenCalled();
  });

  it("조합 중인 글자로는 찾지 않고 조합이 끝난 글자로 한 번만 찾는다", () => {
    scope("scrollback");
    plainFlags();
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "한글");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    });
    expect(searchFocused).not.toHaveBeenCalled();
    expect(status()).toBe("");
    // WebKit: 조합이 끝난 마지막 input도 조합 중으로 온다 — compositionend에서 찾는다.
    act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한글" })));
    expect(searchFocused.mock.calls).toEqual([["한글", "next", plain]]);
    expect(status()).toBe(t("search.position", { index: 1, count: 1 }));
    // Chromium: 그 뒤 같은 글자의 input이 한 번 더 온다 — 다음 일치로 넘어가지 않게 다시 찾지 않는다.
    edit("한글");
    expect(searchFocused).toHaveBeenCalledTimes(1);
  });

  it("조합 종료 뒤 확정 글자의 input이 도착해도 검색 안내와 강조를 유지한다", () => {
    scope("scrollback");
    plainFlags();
    act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    edit("하");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "한");
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한" }));
    });
    clearSearchHighlights.mockClear();
    edit("한");
    expect(searchFocused.mock.calls).toEqual([["한", "next", plain]]);
    expect(status()).toBe(t("search.none"));
    expect(clearSearchHighlights).not.toHaveBeenCalled();
  });

  it("input에 조합 표시가 없어도 한글 확정 전에는 검색 결과를 갱신하지 않는다", () => {
    scope("scrollback");
    plainFlags();
    act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    edit("ㅎ");
    edit("한");
    expect(searchFocused).not.toHaveBeenCalled();
    expect(status()).toBe("");
    act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "한" })));
    expect(searchFocused.mock.calls).toEqual([["한", "next", plain]]);
    expect(status()).toBe(t("search.none"));
    edit("한국");
    expect(searchFocused).toHaveBeenLastCalledWith("한국", "next", plain);
  });

  it("한글 조합을 취소해 원래 검색어로 돌아오면 강조와 위치를 한 번만 복원한다", () => {
    scope("scrollback");
    plainFlags();
    searchFocused.mockReturnValue({ found: true, index: 1, count: 2 });
    edit("한글");
    searchFocused.mockClear();
    act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    for (const value of ["한글ㄱ", "한글"]) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
      });
    }
    expect(searchFocused).not.toHaveBeenCalled();
    expect(status()).toBe("");
    act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })));
    edit("한글");
    expect(searchFocused.mock.calls).toEqual([["한글", "next", plain]]);
    expect(status()).toBe(t("search.position", { index: 1, count: 2 }));
  });

  it("찾기 옵션을 바꾸면 친 검색어를 그 옵션으로 바로 다시 찾는다", () => {
    scope("scrollback");
    plainFlags();
    const caseBox = host.querySelectorAll<HTMLInputElement>('[role="group"] input[type="checkbox"]')[0];
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    edit("Error");
    searchFocused.mockClear();
    act(() => caseBox.click());
    expect(searchFocused.mock.calls).toEqual([["Error", "next", { caseSensitive: true, regex: false }]]);
    expect(status()).toBe(t("search.position", { index: 1, count: 1 }));
    act(() => caseBox.click());
    expect(searchFocused).toHaveBeenLastCalledWith("Error", "next", plain);
  });

  it("입력 중 일치가 대화상자에 가려지면 일치에서 먼 쪽으로 비켜 서고, 글자를 더 쳐도 오락가락하지 않는다", () => {
    scope("scrollback");
    plainFlags();
    edit("a");
    const dialog = host.querySelector<HTMLElement>(".search-dialog")!;
    let box = { left: 300, top: 80, right: 700, bottom: 350 };
    vi.spyOn(dialog.closest<HTMLElement>(".modal")!, "getBoundingClientRect").mockImplementation(() =>
      ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top }) as DOMRect);
    const below = () => dialog.classList.contains("below");
    searchFocused.mockReturnValue({ found: true, index: 1, count: 1 });
    // 화면 위쪽 일치가 가려졌다 — 아래로.
    searchMatchRect.mockReturnValue({ left: 390, top: 100, right: 470, bottom: 120 });
    edit("al");
    expect(below()).toBe(true);
    edit("alp");
    expect(below()).toBe(true);
    // 가려지지 않는 일치 — 자리를 바꾸지 않는다.
    searchMatchRect.mockReturnValue({ left: 10, top: 100, right: 90, bottom: 120 });
    edit("alph");
    expect(below()).toBe(true);
    // 화면 아래쪽 일치가 아래 자리의 대화상자에 가려졌다 — 위로.
    box = { left: 300, top: 390, right: 700, bottom: 650 };
    searchMatchRect.mockReturnValue({ left: 390, top: 600, right: 470, bottom: 620 });
    edit("alpha");
    expect(below()).toBe(false);
    // 찾지 못했으면 자리를 묻지 않는다.
    searchMatchRect.mockClear();
    searchFocused.mockReturnValue({ found: false, index: null, count: null });
    edit("alphaz");
    expect(searchMatchRect).not.toHaveBeenCalled();
    expect(below()).toBe(false);
  });
});
