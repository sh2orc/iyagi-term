import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import type { AutomationRule } from "../generated/AutomationRule";
import { useAutomationStore } from "../features/automation/automationStore";
import { t, useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { usePreferences } from "../store/preferences";
import { ControllerContext } from "./controllerContext";
import type { PaletteRequest } from "../generated/PaletteRequest";
import { CommandEditor, CommandLibrary } from "./CommandLibrary";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const dispatchShortcut = vi.fn();
const newTab = vi.fn();
const pauseAllAutomation = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.getState().openModal({ kind: "palette" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ dispatchShortcut, newTab, pauseAllAutomation } as unknown as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  dispatchShortcut.mockClear();
  newTab.mockClear();
  pauseAllAutomation.mockClear();
  useAutomationStore.setState({ rules: [] });
  // 다음 시험은 데몬이 프로토콜을 선언하지 않은 기본 상태에서 시작한다.
  useWorkbenchStore.setState({ missionProtocol: null });
  vi.unstubAllGlobals();
});

function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function edit(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  act(() => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("명령 팔레트 키보드", () => {
  it("End와 Home은 비활성 결과를 건너뛰어 마지막·첫 활성 명령을 표시한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, "team");
    const rows = host.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
    expect(rows.length).toBeGreaterThan(1);
    expect(host.querySelector('[role="option"]')?.getAttribute("aria-disabled")).toBe("true");
    for (const [key, row] of [["End", rows[rows.length - 1]], ["Home", rows[0]]] as const) {
      const reveal = vi.fn();
      row.scrollIntoView = reveal;
      expect(press(input, key).defaultPrevented).toBe(true);
      expect(input.getAttribute("aria-activedescendant")).toBe(row.id);
      expect(row.getAttribute("aria-selected")).toBe("true");
      expect(reveal).toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
    }
  });

  it("IME 조합 중이거나 보조 키를 누른 방향키와 Home·End는 검색 입력에 맡긴다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    press(input, "ArrowDown");
    const selected = input.getAttribute("aria-activedescendant");
    for (const key of ["Home", "End", "ArrowUp", "ArrowDown"]) {
      for (const init of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
        expect(press(input, key, init).defaultPrevented).toBe(false);
        expect(input.getAttribute("aria-activedescendant")).toBe(selected);
      }
    }
  });

  it("PageDown·PageUp은 줄바꿈을 포함한 목록 높이만큼 이동하고 양 끝에서 멈춘다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const list = host.querySelector<HTMLElement>("#palette-listbox")!;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])'));
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!)!;
    Object.defineProperty(list, "clientHeight", { value: 60, configurable: true });
    // 두 번째 항목은 두 줄이다.
    rows.forEach((row, index) => Object.defineProperty(row, "offsetTop", {
      value: index * 20 + (index >= 2 ? 20 : 0),
    }));
    const reveal = vi.fn();
    rows[2].scrollIntoView = reveal;
    act(() => input.focus());
    expect(press(input, "PageDown").defaultPrevented).toBe(true);
    expect(active()).toBe(rows[2]);
    expect(active().getAttribute("aria-selected")).toBe("true");
    expect(reveal).toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    press(input, "PageUp");
    press(input, "PageUp");
    expect(active()).toBe(rows[0]);
    Object.defineProperty(list, "clientHeight", { value: 10000 });
    press(input, "PageDown");
    press(input, "PageDown");
    expect(active()).toBe(rows.at(-1));
  });

  it("조합 중이거나 보조 키를 누른 PageDown은 선택을 바꾸지 않는다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const first = input.getAttribute("aria-activedescendant");
    for (const init of [{ isComposing: true }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(press(input, "PageDown", init).defaultPrevented).toBe(false);
      expect(input.getAttribute("aria-activedescendant")).toBe(first);
    }
  });

  it.each([
    ["설정", "general"],
    ["settings", "general"],
    ["미션 설정", "missions"],
  ])("팔레트 검색어 '%s'에서 Enter를 누르면 해당 설정 화면을 연다", (query, group) => {
    const previous = useWorkbenchStore.getState();
    try {
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, query);
      press(input, "Enter");
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: group, modal: null });
    } finally {
      act(() => useWorkbenchStore.setState(previous));
    }
  });

  it.each(["Staging shell", "개발 서버"])("동명 탭의 검색 결과는 탭 막대 순서로 구분하고 방향키로 선택한 탭을 연다 (%s)", title => {
    const previous = useWorkbenchStore.getState();
    try {
      const tabs = [title, "Other", title.normalize("NFD")].map((name, i) => ({
        kind: "terminal" as const, id: String(i), title: name, root: null,
      }));
      act(() => useWorkbenchStore.setState({ tabs, activeTabId: tabs[0].id }));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, title);
      const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!)!;
      const first = active();
      press(input, "ArrowDown");
      const second = active();
      expect(second).not.toBe(first);
      expect(second.textContent?.normalize("NFC")).not.toBe(first.textContent?.normalize("NFC"));
      expect(first.textContent).toContain(t("app.tabTitle", { index: 1 }));
      expect(second.textContent).toContain(t("app.tabTitle", { index: 3 }));
      expect(document.activeElement).toBe(input);
      press(input, "Enter");
      expect(useWorkbenchStore.getState().activeTabId).toBe(tabs[2].id);
      expect(useWorkbenchStore.getState().modal).toBeNull();
    } finally {
      act(() => useWorkbenchStore.setState(previous));
    }
  });

  it("전역 검색에서 초점이 있던 탭이 닫히면 검색어를 유지하고 입력란으로 돌아간다", () => {
    const { tabs } = useWorkbenchStore.getState();
    try {
      const title = "xyz789";
      act(() => useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "closing", title, root: null }] }));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      edit(input, title);
      const result = host.querySelector<HTMLButtonElement>('[role="option"] button')!;
      act(() => result.focus());
      expect(document.activeElement).toBe(result);
      act(() => useWorkbenchStore.setState({ tabs: [] }));
      expect(document.activeElement === input).toBe(true);
      expect(input.value).toBe(title);
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      edit(input, "split");
      press(input, "ArrowDown");
      press(input, "Enter");
      expect(dispatchShortcut).toHaveBeenCalledWith("split-column");
    } finally {
      act(() => useWorkbenchStore.setState({ tabs }));
    }
  });

  it("배치 편집에서 새 탭 명령을 실행하면 터미널 화면으로 돌아간다", () => {
    const { page } = useWorkbenchStore.getState();
    try {
      act(() => {
        useWorkbenchStore.getState().setPage("layout");
        useWorkbenchStore.getState().openModal({ kind: "palette" });
      });
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, t("palette.newTab"));
      press(input, "Enter");
      expect(newTab).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().modal).toBeNull();
      expect(useWorkbenchStore.getState().page).toBe("terminal");
    } finally {
      act(() => useWorkbenchStore.getState().setPage(page));
    }
  });

  it.each(["templates", "recent"] as const)("전역 검색에서 %s 조회만 실패하면 다른 결과를 유지하고 재시도로 복구한다", async failed => {
    vi.useFakeTimers();
    try {
      let offline = true;
      const client = { terminalPalette: async (request: PaletteRequest) => {
        if (request.action !== "search" || (offline && request.scope === failed)) throw new Error("timeout");
        const entry = { id: request.scope, name: request.scope, pattern: "echo xyz789", at_ms: 1,
          pinned: false, outcome: request.scope === "recent" ? "sent" as const : null };
        return { kind: "page" as const, entries: [entry], total: 1 };
      } };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, "xyz789");
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const options = () => Array.from(host.querySelectorAll('[role="option"]'), row => row.textContent);
      expect(options()).toEqual([expect.stringContaining(failed === "templates" ? "recent" : "templates")]);
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("library." + failed));
      offline = false;
      act(() => alert.querySelector("button")!.click());
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(input.value).toBe("xyz789");
      expect(options()).toEqual([expect.stringContaining("templates"), expect.stringContaining("recent")]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ entries: null }, { entries: [null] }])("최근 명령 응답이 잘못돼도 템플릿을 유지하고 재시도로 복구한다 (%j)", async ({ entries }) => {
    vi.useFakeTimers();
    try {
      let recovered = false;
      const client = { terminalPalette: async (request: PaletteRequest) => {
        if (request.action !== "search") throw new Error("Unexpected request");
        if (request.scope === "recent") return { kind: "page", entries: recovered ? [] : entries, total: recovered ? 0 : 1 };
        return { kind: "page", entries: [{ id: "build", name: "Build", pattern: "echo xyz789", at_ms: 1, pinned: false }], total: 1 };
      } };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      edit(input, "xyz789");
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(host.querySelector('[role="option"]')?.textContent).toContain("Build");
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(t("library.recent"));
      recovered = true;
      act(() => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
      expect(host.querySelector("#palette-search-status")?.textContent).toBe(t("library.loading"));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(input.value).toBe("xyz789");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelector('[role="option"]')?.textContent).toContain("Build");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["한".repeat(171), Array(17).fill("word").join(" ")])("전역 검색 한도 초과 시 재시도 대신 검색어 수정과 지우기를 안내한다 (#%#)", async query => {
    vi.useFakeTimers();
    try {
      const client = { terminalPalette: vi.fn(async (request: PaletteRequest) => {
        if (request.action === "search" && request.query === query) throw { details: { reason_code: "palette_format" } };
        return { kind: "page" as const, entries: [], total: 0 };
      }) };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      edit(input, query);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("library.searchLimit"));
      expect(alert.textContent).not.toContain(t("library.retry"));
      expect(input.value).toBe(query);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-errormessage")).toBe(alert.id);
      const clear = alert.querySelector("button")!;
      expect(clear.textContent).toBe(t("library.clearSearch"));
      clear.focus();
      act(() => clear.click());
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("");
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelectorAll('[role="option"]').length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("전역 검색에서 호스트를 찾지 못하면 빈 결과 대신 재시도를 제공하고 조회 성공 뒤에만 결과 없음을 알린다", async () => {
    vi.useFakeTimers();
    try {
      const terminalPalette = vi.fn().mockResolvedValue({ kind: "page", entries: [], total: 0 });
      const client = { terminalPalette };
      let available = false;
      const paletteClient = () => available ? client : undefined;
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      edit(input, "xyz789");
      expect(host.textContent).not.toContain(t("library.none"));
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("library.error"));
      expect(terminalPalette).not.toHaveBeenCalled();

      const retry = alert.querySelector("button")!;
      const description = () => document.getElementById(input.getAttribute("aria-describedby")!)?.textContent;
      retry.focus();
      input.focus();
      expect(description()).toBe(t("library.error"));

      available = true;
      retry.focus();
      act(() => retry.click());
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("xyz789");
      expect(description()).toBe(t("library.loading"));
      expect(host.querySelector("#palette-search-status")?.textContent).toBe(t("library.loading"));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(terminalPalette.mock.calls.map(([request]) => [request.scope, request.query])).toEqual([
        ["templates", "xyz789"], ["recent", "xyz789"],
      ]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(description()).toBe(t("library.none"));
      expect(host.querySelector("#palette-search-status")?.textContent).toBe(t("library.none"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("전역 검색 결과가 없을 때 검색어 지우기로 입력 초점과 전체 목록의 첫 선택을 복원한다", async () => {
    vi.useFakeTimers();
    try {
      const client = { terminalPalette: vi.fn().mockResolvedValue({ kind: "page", entries: [], total: 0 }) };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      const clear = () => [...host.querySelectorAll("button")].find(button => button.textContent === t("library.clearSearch"));
      const options = () => host.querySelectorAll('[role="option"]');
      const count = options().length;
      press(input, "ArrowDown");
      edit(input, "xyz789");
      expect(clear()).toBeUndefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(options()).toHaveLength(0);
      expect(clear()).toBeDefined();
      clear()!.focus();
      act(() => clear()!.click());
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(clear()).toBeUndefined();
      expect(host.querySelector("#palette-search-status")).toBeNull();
      expect(options()).toHaveLength(count);
      expect(input.getAttribute("aria-activedescendant")).toBe(options()[0].id);
      expect(options()[0].getAttribute("aria-selected")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("전역 검색을 지우고 같은 검색어를 다시 입력해도 삭제된 이전 결과를 열지 않는다", async () => {
    vi.useFakeTimers();
    try {
      const entry = { id: "old", name: "xyz789", pattern: "echo xyz789", at_ms: 1, pinned: false, outcome: null };
      let deleted = false;
      const client = { terminalPalette: async (request: PaletteRequest) => {
        const entries = !deleted && request.action === "search" && request.scope === "templates" ? [entry] : [];
        return { kind: "page" as const, entries, total: entries.length };
      } };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const input = host.querySelector<HTMLInputElement>("#palette-query")!;
      edit(input, "xyz789");
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(host.querySelector('[role="option"]')?.textContent).toContain(entry.pattern);

      deleted = true;
      edit(input, "");
      expect(host.querySelectorAll('[role="option"]').length).toBeGreaterThan(1);
      edit(input, "xyz789");
      press(input, "Enter");
      expect(host.querySelector("#palette-query")).toBe(input);
      expect(host.querySelector("#palette-search-status")?.textContent).toBe(t("library.loading"));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(host.querySelector("#palette-search-status")?.textContent).toBe(t("library.none"));
      expect(host.querySelector('[role="option"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["ready", "pending"])("입력 권한을 잃어도 초안은 유지하고 이전 미리보기는 폐기한다 (%s)", async state => {
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const pane = { leafId: "a", viewId: "v", sessionId: "s", workloadId: null, title: "sh",
      cwd: null, phase: "live" as const, error: null, usage: null, flowBlocked: false };
    const access = (readOnly: boolean) => act(() => {
      useWorkbenchStore.setState({ focusedLeafId: "a", panes: { a: { ...pane, readOnly } } });
    });
    const reply = { kind: "preview", ticket: "one", command: "echo build", high_risk: true };
    let resolve!: () => void;
    const terminalPalette = vi.fn().mockResolvedValue(reply);
    if (state === "pending") terminalPalette.mockReturnValueOnce(new Promise(done => { resolve = () => done(reply); }));
    const client = { terminalPalette };
    const preview = () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!;
    const variable = () => host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    try {
      access(false);
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      act(() => host.querySelector<HTMLButtonElement>(".library-nav .library-add")!.click());
      edit(host.querySelector("textarea")!, "echo {{target}}");
      edit(variable(), "build");
      await act(async () => preview().click());
      if (state === "ready") act(() => host.querySelector<HTMLInputElement>(".library-preview input")!.click());
      access(true);
      expect(host.querySelector("textarea")!.value).toBe("echo {{target}}");
      expect(preview().disabled).toBe(true);
      access(false);
      if (state === "pending") await act(async () => resolve());
      expect(variable().value).toBe("build");
      expect(host.querySelector(".library-preview")).toBeNull();
      await act(async () => preview().click());
      expect(host.querySelector<HTMLButtonElement>(".library-preview button")!.disabled).toBe(true);
      expect(terminalPalette.mock.calls.map(([request]) => request.action)).toEqual(["preview", "preview"]);
    } finally {
      act(() => useWorkbenchStore.setState({ panes, focusedLeafId }));
    }
  });

  it("조합 표시 없는 키도 조합 종료 전에는 선택·실행·닫기를 하지 않는다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const selected = input.getAttribute("aria-activedescendant");
    act(() => { input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    for (const key of ["ArrowDown", "Home", "End", "Enter", "Escape"]) {
      expect(press(input, key).defaultPrevented).toBe(false);
      expect(input.getAttribute("aria-activedescendant")).toBe(selected);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    }
    expect(dispatchShortcut).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    press(input, "Enter");
    expect(dispatchShortcut).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("템플릿 검색 입력을 라벨과 연결하고 민감값을 지우면 해당 오류 연결도 제거한다", () => {
    const templates = Array.from(host.querySelectorAll(".library-nav button"))
      .find(button => button.textContent === t("library.templates")) as HTMLButtonElement;
    act(() => templates.click());
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const label = host.querySelector<HTMLLabelElement>("label.palette-query-label")!;
    expect(label.htmlFor).toBe(input.id);
    expect(label.textContent).toBe(t("library.search"));
    edit(input, "token=hidden-example");
    expect(input.value).toBe("[redacted]");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const message = () => document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(message().textContent).toBe(t("library.palette_sensitive"));
    expect(input.getAttribute("aria-errormessage")).toBe(message().id);
    edit(input, "");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(message().textContent).not.toBe(t("library.palette_sensitive"));
  });

  it.each(["한".repeat(171), Array(17).fill("word").join(" ")])("검색 한도 초과 시 연결 오류 대신 조건을 안내하고 지우면 목록을 복구한다 (#%#)", async query => {
    vi.useFakeTimers();
    try {
      const entry = { id: "build", name: "Build", pattern: "echo build", at_ms: 1, pinned: false, outcome: null };
      const terminalPalette = vi.fn(async (request: PaletteRequest) => {
        if (request.action === "search" && request.query === query) throw { details: { reason_code: "palette_format" } };
        return { kind: "page" as const, entries: [entry], total: 1 };
      });
      act(() => root.render(<CommandLibrary client={{ terminalPalette }} target="host"
        view={{ scope: "templates" }} navigate={vi.fn()} />));
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, query);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("library.searchLimit"));
      expect(input.getAttribute("aria-errormessage")).toBe(alert.id);
      expect(alert.querySelector("button")?.textContent).toBe(t("library.clearSearch"));
      act(() => alert.querySelector("button")!.click());
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      expect(terminalPalette).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "templates", query: "", offset: 0 }));
      expect(host.querySelector('[role="option"]')?.textContent).toContain("Build");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["templates", "recent"] as const)("%s에서 빈 검색을 지우면 해당 목록을 복구하고 전체로 돌아가면 필터를 초기화한다", async scope => {
    vi.useFakeTimers();
    try {
      const commands = { templates: ["build", "test"], recent: ["deploy", "status"] };
      const terminalPalette = vi.fn(async (request: PaletteRequest) => {
        if (request.action !== "search") throw new Error("Unexpected request");
        const entries = commands[request.scope].filter(name => name.includes(request.query)).map(name => ({
          id: name, name, pattern: "echo " + name, at_ms: 1, pinned: false,
          outcome: request.scope === "recent" ? "sent" as const : null,
        }));
        return { kind: "page" as const, entries, total: entries.length };
      });
      const client = { terminalPalette };
      act(() => root.render(<ControllerContext.Provider value={{ paletteClient: () => client } as unknown as SessionController}>
        <ModalHost platform="darwin" />
      </ControllerContext.Provider>));
      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const filter = (key: string) => [...host.querySelectorAll<HTMLButtonElement>(".library-nav button")]
        .find(button => button.textContent === t("library." + key))!;
      const options = () => [...host.querySelectorAll('[role="option"]')].map(row => row.textContent);
      await settle();
      const all = options();
      expect(all.length).toBeGreaterThan(0);
      act(() => filter(scope).click());
      await settle();
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      const rows = () => [...host.querySelectorAll('[role="option"] code')].map(row => row.textContent);
      const expected = commands[scope].map(name => "echo " + name);
      expect(rows()).toEqual(expected);
      edit(input, "missing");
      await settle();
      expect(options()).toEqual([]);
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      const status = host.querySelector('[role="status"]')!;
      expect(status.textContent).toContain(t("library.none"));
      const clear = status.querySelector("button")!;
      expect(clear.textContent).toBe(t("library.clearSearch"));
      act(() => clear.click());
      await settle();
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(filter(scope).getAttribute("aria-pressed")).toBe("true");
      expect(rows()).toEqual(expected);
      expect(status.textContent).toBe(t("library.count", { n: 2 }));
      expect(input.getAttribute("aria-activedescendant")).toBe("library-item-0");

      edit(input, commands[scope][1]);
      await settle();
      expect(rows()).toEqual(expected.slice(1));
      act(() => filter("all").click());
      await settle();
      expect(filter("all").getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelector<HTMLInputElement>("#palette-query")!.value).toBe("");
      expect(options()).toEqual(all);
    } finally {
      vi.useRealTimers();
    }
  });

  it("빈 검색 결과에서 검색어를 지우고 전체 명령 목록으로 복구한다", async () => {
    const entry = { id: "build", name: "Build", pattern: "npm run build", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn(async (request: PaletteRequest) => {
      const empty = request.action === "search" && request.query === "missing";
      return { kind: "page" as const, entries: empty ? [] : [entry], total: empty ? 0 : 1 };
    });
    await act(async () => {
      root.render(<CommandLibrary client={{ terminalPalette }} target="host" session="s"
        view={{ scope: "templates" }} navigate={vi.fn()} />);
      await new Promise(resolve => setTimeout(resolve, 60));
    });
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, "missing");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)); });
    const status = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(status.textContent).toContain(t("library.none"));
    const clear = [...status.querySelectorAll("button")].find(button => button.textContent === t("library.clearSearch"));
    expect(clear).not.toBeUndefined();

    act(() => clear!.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(host.querySelector('[role="option"]')?.textContent).toContain("Build");
    expect(status.textContent).toBe(t("library.count", { n: 1 }));
  });

  it("새 명령의 라벨과 오류를 각 입력에 연결하고 수정 후에는 오류 참조를 제거한다", () => {
    act(() => host.querySelector<HTMLButtonElement>(".library-nav .library-add")!.click());
    const fields = host.querySelector("fieldset")!;
    expect(document.getElementById(fields.getAttribute("aria-labelledby")!)?.textContent).toBe(t("library.new"));
    expect(document.getElementById(fields.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
    const name = fields.querySelector("input")!;
    const pattern = fields.querySelector("textarea")!;
    const error = (field: HTMLElement) => document.getElementById(field.getAttribute("aria-errormessage")!)?.textContent;
    edit(name, "token=hidden-example");
    expect(error(name)).toBe(t("library.palette_sensitive"));
    edit(name, "작업");
    expect(name.hasAttribute("aria-errormessage")).toBe(false);
    edit(pattern, "echo {{unfinished");
    expect(error(pattern)).toBe(t("library.palette_variables"));
    edit(pattern, "echo {{folder}}");
    expect(pattern.hasAttribute("aria-errormessage")).toBe(false);
    const variable = fields.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    for (const field of [name, pattern, variable, fields.querySelector('input[type="checkbox"]')!]) {
      expect(field.id).toBeTruthy();
      expect(field.closest("label")?.htmlFor).toBe(field.id);
    }
    edit(variable, "token=hidden-example");
    expect(error(variable)).toBe(t("library.palette_sensitive"));
    expect(host.innerHTML).not.toContain("hidden-example");
    edit(variable, "workspace");
    expect(variable.hasAttribute("aria-errormessage")).toBe(false);
    expect(fields.querySelector('[role="alert"]')).toBeNull();
    name.focus();
    press(name, "Tab");
    expect(document.activeElement).toBe(pattern);
    press(pattern, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(name);
  });

  it("템플릿 저장 필수값을 안내하고 이름 없이도 명령은 미리 볼 수 있다", () => {
    const terminalPalette = vi.fn();
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    const name = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    const pattern = host.querySelector("textarea")!;
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    const save = button("library.save");
    edit(name, "   ");
    edit(pattern, "echo build");
    act(() => save.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    expect(button("library.preview").disabled).toBe(false);
    expect(pattern.value).toBe("echo build");
    expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent).toBe(t("library.nameForSave"));
    edit(name, "빌드");
    edit(pattern, "   ");
    act(() => save.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    expect(name.value).toBe("빌드");
    expect(pattern.required).toBe(true);
    expect(document.getElementById(pattern.getAttribute("aria-errormessage")!)?.textContent).toBe(t("library.commandRequired"));
  });

  it("템플릿 본문이 여러 줄이면 입력을 유지하고 한 줄로 고친 뒤에만 저장한다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({ kind: "saved" });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    const name = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    const pattern = host.querySelector("textarea")!;
    const save = [...host.querySelectorAll("button")].find(b => b.textContent === t("library.save"))!;
    edit(name, "빌드");
    edit(pattern, "echo first\necho second");
    await act(async () => save.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    expect(pattern.value).toBe("echo first\necho second");
    expect(pattern.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(pattern.getAttribute("aria-errormessage")!)!;
    expect(error.textContent).toBe(t("library.singleLine"));
    expect(pattern.getAttribute("aria-describedby")).toContain(error.id);
    edit(pattern, "echo first");
    expect(error.isConnected).toBe(false);
    await act(async () => save.click());
    expect(terminalPalette).toHaveBeenCalledWith({ action: "save", name: "빌드", pattern: "echo first", pinned: false });
  });

  it.each(["library.save", "library.copy"])("이름에 탭이 있으면 저장과 미리보기를 막고 수정 후 저장한다 (%s)", async key => {
    const terminalPalette = vi.fn().mockResolvedValue({ kind: "saved" });
    const entry = { id: "one", name: "기존", pattern: "echo test", pinned: false, at_ms: 1, outcome: null };
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: key === "library.save" ? "new" : entry }} />));
    const name = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    if (key === "library.save") edit(host.querySelector("textarea")!, entry.pattern);
    edit(name, "빌드\t테스트");
    const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(label))!;
    const save = button(key);
    expect(save.disabled).toBe(true);
    expect(button("library.preview").disabled).toBe(true);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(name.getAttribute("aria-errormessage")!)!;
    expect(error.textContent).toBe(t("library.nameCharacters"));
    expect(terminalPalette).not.toHaveBeenCalled();
    edit(name, "빌드 테스트");
    expect(error.isConnected).toBe(false);
    expect(button("library.preview").disabled).toBe(false);
    await act(async () => save.click());
    expect(terminalPalette).toHaveBeenCalledWith({ action: "save", name: "빌드 테스트", pattern: entry.pattern, pinned: false });
  });

  it("템플릿 이름이 160바이트를 넘으면 이름 칸에 알리고 수정하면 기존 변수로 미리 볼 수 있다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo build", high_risk: false,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    const name = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
    const pattern = host.querySelector("textarea")!;
    edit(pattern, "echo {{target}}");
    edit(host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!, "build");
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    const save = button("library.save");
    const preview = button("library.preview");
    edit(name, "한".repeat(54));
    expect(name.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(name.getAttribute("aria-errormessage")!)!;
    expect(error.getAttribute("role")).toBe("alert");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    expect(error.textContent).toContain("162");
    expect(error.textContent).toContain("160");
    expect(save.disabled).toBe(true);
    expect(preview.disabled).toBe(true);
    act(() => { save.click(); preview.click(); });
    expect(terminalPalette).not.toHaveBeenCalled();

    const limit = "한".repeat(53) + "a";
    edit(name, " " + limit + " ");
    expect(error.isConnected).toBe(false);
    expect(name.hasAttribute("aria-invalid")).toBe(false);
    expect(name.hasAttribute("aria-errormessage")).toBe(false);
    expect(name.hasAttribute("aria-describedby")).toBe(false);
    expect(save.disabled).toBe(false);
    expect(preview.disabled).toBe(false);
    await act(async () => preview.click());
    expect(terminalPalette).toHaveBeenCalledWith({
      action: "preview", session_id: "s", name: limit, pattern: "echo {{target}}", values: { target: "build" },
    });
  });

  it("템플릿 본문이 4000바이트를 넘으면 제출을 막고 수정 후 저장 실패 시 같은 내용으로 재시도한다", async () => {
    let fail!: () => void;
    let succeed!: () => void;
    const terminalPalette = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }))
      .mockImplementationOnce(() => new Promise(resolve => { succeed = () => resolve({ kind: "saved", id: "template-1" }); }));
    const navigate = vi.fn();
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={navigate} view={{ scope: "templates", edit: "new" }} />));
    const pattern = host.querySelector("textarea")!;
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    const save = button("library.save");
    const preview = button("library.preview");
    edit(host.querySelector<HTMLInputElement>('input[id$="-name"]')!, "test");
    const limit = "echo " + "한".repeat(1331) + "ab";
    edit(pattern, limit + "c");
    expect(save.disabled).toBe(true);
    expect(preview.disabled).toBe(true);
    expect(pattern.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(pattern.getAttribute("aria-errormessage")!)!;
    expect(error.textContent).toContain("4001");
    expect(pattern.getAttribute("aria-describedby")).toContain(error.id);
    expect(terminalPalette).not.toHaveBeenCalled();

    edit(pattern, limit);
    expect(error.isConnected).toBe(false);
    expect(pattern.hasAttribute("aria-invalid")).toBe(false);
    expect(preview.disabled).toBe(false);
    const pin = host.querySelector<HTMLInputElement>('input[id$="-pin"]')!;
    act(() => pin.click());
    const request = { action: "save", name: "test", pattern: limit, pinned: true };
    act(() => { save.click(); save.click(); });
    expect(terminalPalette).toHaveBeenCalledOnce();
    expect(terminalPalette).toHaveBeenCalledWith(request);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("library.saving"));
    expect(host.querySelector("fieldset")!.disabled).toBe(true);
    await act(async () => fail());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("library.error"));
    expect(host.querySelector("fieldset")!.disabled).toBe(false);
    expect(pattern.value).toBe(limit);
    expect(pin.checked).toBe(true);
    act(() => save.click());
    expect(terminalPalette).toHaveBeenNthCalledWith(2, request);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("library.saving"));
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => succeed());
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(navigate).toHaveBeenCalledWith({ scope: "templates" });
  });

  it("템플릿 본문을 수정하면 남은 변수의 값만 이름별로 유지하고 이전 미리보기를 폐기한다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo src main", high_risk: false,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    const pattern = host.querySelector("textarea")!;
    const fields = () => Array.from(host.querySelectorAll<HTMLInputElement>('input[id*="-variable-"]'));
    const preview = host.querySelector<HTMLButtonElement>("fieldset .library-add")!;
    edit(pattern, "echo {{folder}} {{branch}}");
    edit(fields()[0], "src");
    edit(fields()[1], "main");
    await act(async () => preview.click());
    expect(host.querySelector(".library-preview")).not.toBeNull();

    edit(pattern, "echo -n {{folder}} {{branch}}");
    expect(host.querySelector(".library-preview")).toBeNull();
    expect(fields().map(field => field.value)).toEqual(["src", "main"]);
    edit(pattern, "echo {{branch}} {{folder}}");
    expect(fields().map(field => field.value)).toEqual(["main", "src"]);
    edit(pattern, "echo {{branch}}");
    await act(async () => preview.click());
    expect(terminalPalette).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview", pattern: "echo {{branch}}", values: { branch: "main" },
    }));
    edit(pattern, "echo {{branch}} {{folder}}");
    expect(fields().map(field => field.value)).toEqual(["main", ""]);
    expect(preview.disabled).toBe(true);
  });

  it("명령 변수별로 허용 문자와 UTF-8 한도를 안내하고 수정한 값만 미리 보낸다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo example", high_risk: false,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    edit(host.querySelector<HTMLInputElement>('input[id$="-name"]')!, "빌드");
    edit(host.querySelector("textarea")!, "echo {{folder}} {{branch}}");
    const [folder, branch] = host.querySelectorAll<HTMLInputElement>('input[id*="-variable-"]');
    const preview = host.querySelector<HTMLButtonElement>("fieldset .library-add")!;
    const save = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === t("library.save"))!;
    const limit = "가".repeat(85) + "1";
    edit(folder, "src/my folder");
    edit(branch, limit + "a");
    const error = (field: HTMLInputElement) => document.getElementById(field.getAttribute("aria-errormessage")!)?.textContent;
    expect(error(folder)).toBe(t("library.variableCharacters"));
    expect(error(branch)).toBe(t("library.variableTooLong", { bytes: 257, max: 256 }));
    expect(save.disabled).toBe(false);
    expect(preview.disabled).toBe(true);
    act(() => preview.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    edit(folder, "src/개발_1.2:@+-");
    expect(folder.hasAttribute("aria-invalid")).toBe(false);
    expect(preview.disabled).toBe(true);
    edit(branch, limit);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(preview.disabled).toBe(false);
    await act(async () => preview.click());
    expect(terminalPalette).toHaveBeenCalledWith(expect.objectContaining({
      action: "preview", values: { folder: "src/개발_1.2:@+-", branch: limit },
    }));
  });

  it("위험 확인란이 실제 전송 대상과 명령을 설명하고 명시적 확인 전에는 실행을 막는다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({
      kind: "preview", ticket: "one", command: "echo example", high_risk: true,
    });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: "new" }} />));
    edit(host.querySelector("textarea")!, "echo example");
    await act(async () => { host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click(); });
    const preview = host.querySelector<HTMLElement>(".library-preview")!;
    expect(document.activeElement).toBe(preview);
    expect(preview.tabIndex).toBe(0);
    const check = preview.querySelector("input")!;
    expect(check.closest("label")?.htmlFor).toBe(check.id);
    const [target, command] = check.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)!.textContent);
    expect(target).toContain("host");
    expect(command).toBe("echo example");
    expect(preview.querySelector("button")!.disabled).toBe(true);
    expect(terminalPalette).toHaveBeenCalledTimes(1);
  });

  it.each(["unsent", "blocked", "uncertain"] as const)("전달되지 않았거나 확인할 수 없는 결과에서는 변수 값을 유지해 다시 미리 본다 (%s)", async outcome => {
    const entry = { id: "one", name: "작업", pattern: "echo {{target}}", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn()
      .mockResolvedValueOnce({ kind: "preview", ticket: "one", command: "echo build", high_risk: false })
      .mockResolvedValueOnce({ kind: "execution", outcome })
      .mockResolvedValueOnce({ kind: "preview", ticket: "two", command: "echo build", high_risk: false });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const variable = host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    edit(variable, "build");
    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".library-preview .primary")!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t(`library.${outcome}`));
    expect(variable.value).toBe("build");

    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    expect(terminalPalette.mock.calls[2][0]).toMatchObject({ action: "preview", values: { target: "build" } });
  });

  it.each(["ko", "en"] as const)("실행 응답 시간 초과 시 실행이 계속될 수 있음을 알리고 재전송 없이 최근 실행을 연다 (%s)", async language => {
    const previous = useI18nStore.getState().language;
    const navigate = vi.fn();
    const terminalPalette = vi.fn()
      .mockResolvedValueOnce({ kind: "preview", ticket: "one", command: "echo build", high_risk: false })
      .mockRejectedValueOnce({ code: "BUSY", retryable: true, details: { reason_code: "rpc_deadline" } });
    try {
      act(() => useI18nStore.setState({ language }));
      act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
        navigate={navigate} view={{ scope: "templates", edit: "new" }} />));
      edit(host.querySelector("textarea")!, "echo build");
      await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
      await act(async () => host.querySelector<HTMLButtonElement>(".library-preview .primary")!.click());
      const alert = host.querySelector('[role="alert"]')!;
      expect(alert.textContent).toMatch(language === "ko"
        ? /응답.*계속 실행될 수 있습니다.*다시 실행하기 전에 터미널/
        : /timed out.*may still be running.*Check the terminal.*before/i);
      expect(host.querySelector(".library-preview")).toBeNull();
      const recent = [...host.querySelectorAll("button")].find(b => b.textContent === t("library.recent"))!;
      act(() => recent.click());
      expect(navigate).toHaveBeenCalledWith({ scope: "recent" });
      expect(terminalPalette).toHaveBeenCalledTimes(2);
    } finally {
      act(() => useI18nStore.setState({ language: previous }));
    }
  });

  it("sent 결과에서는 변수를 비워 다음 입력을 새로 시작한다", async () => {
    const entry = { id: "one", name: "작업", pattern: "echo {{target}}", at_ms: 1, pinned: false, outcome: null };
    const terminalPalette = vi.fn()
      .mockResolvedValueOnce({ kind: "preview", ticket: "one", command: "echo build", high_risk: false })
      .mockResolvedValueOnce({ kind: "execution", outcome: "sent" });
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const variable = host.querySelector<HTMLInputElement>('input[id$="-variable-0"]')!;
    edit(variable, "build");
    await act(async () => host.querySelector<HTMLButtonElement>("fieldset .library-add")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".library-preview .primary")!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("library.sent"));
    expect(variable.value).toBe("");
  });

  it("템플릿 삭제 확인 클릭이 취소되면 요청을 보내지 않고 다음 확인만 처리한다", async () => {
    const terminalPalette = vi.fn().mockResolvedValue({ kind: "saved" });
    const entry = { id: "one", name: "작업", pattern: "pwd", at_ms: 1, pinned: false, outcome: null };
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    act(() => trigger.click());
    const group = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    const confirm = group.querySelectorAll("button")[1];
    confirm.addEventListener("click", event => event.preventDefault(), { capture: true, once: true });
    await act(async () => confirm.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    expect(group.isConnected).toBe(true);
    await act(async () => confirm.click());
    expect(terminalPalette).toHaveBeenCalledTimes(1);
    expect(terminalPalette).toHaveBeenCalledWith({ action: "delete", id: entry.id });
  });

  it("템플릿 삭제 확인은 취소에 초점을 두고 Tab을 순환하며 Esc로 삭제 단추에 돌아간다", () => {
    const terminalPalette = vi.fn();
    const entry = { id: "one", name: "작업", pattern: "pwd", at_ms: 1, pinned: false, outcome: null };
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="host" session="s"
      navigate={vi.fn()} view={{ scope: "templates", edit: entry }} />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    act(() => trigger.click());
    const group = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    const [cancel, confirm] = group.querySelectorAll("button");
    expect(document.activeElement).toBe(cancel);
    expect(cancel.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.textContent).toBe(entry.name);
    for (const shiftKey of [true, false]) {
      press(cancel, "Tab", { shiftKey });
      expect(document.activeElement).toBe(confirm);
      press(confirm, "Tab", { shiftKey });
      expect(document.activeElement).toBe(cancel);
    }
    expect(press(cancel, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(group.isConnected).toBe(true);
    expect(press(cancel, "Escape").defaultPrevented).toBe(true);
    expect(group.isConnected).toBe(false);
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(terminalPalette).not.toHaveBeenCalled();
  });

  it("입력 라벨과 민감값 안내를 연결하고 값을 지우면 오류와 실행 차단을 해제한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const label = host.querySelector<HTMLLabelElement>('label[for="palette-query"]')!;
    expect(label.htmlFor).toBe(input.id);
    expect(label.textContent).toBe(t("palette.aria"));
    expect(document.getElementById(input.getAttribute("aria-controls")!)).toBe(host.querySelector('[role="listbox"]'));
    edit(input, "token=hidden-example");
    expect(input.value).toBe("[redacted]");
    expect(host.innerHTML).not.toContain("hidden-example");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("library.palette_sensitive"));
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    expect(input.getAttribute("aria-errormessage")).toBe(alert.id);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    press(input, "Enter");
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    edit(input, "");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(input.hasAttribute("aria-errormessage")).toBe(false);
    expect(alert.isConnected).toBe(false);
    expect(input.hasAttribute("aria-activedescendant")).toBe(true);
  });

  it("자동 입력 중지 명령이 앞에 추가돼도 방향키로 선택한 명령을 실행한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const rows = Array.from(host.querySelectorAll('[role="option"]:not([aria-disabled="true"])'));
    const index = rows.findIndex(row => row.textContent?.startsWith(t("palette.nextAwaiting")));
    expect(index).toBeGreaterThan(0);
    act(() => input.focus());
    for (let i = 0; i < index; i++) press(input, "ArrowDown");
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
    expect(active()).toBe(rows[index]);
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(document.activeElement).toBe(input);
    expect(active()?.textContent).toContain(t("palette.nextAwaiting"));
    press(input, "Enter");
    expect(pauseAllAutomation).not.toHaveBeenCalled();
    expect(dispatchShortcut).toHaveBeenCalledWith("next-awaiting");
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("목록 앞쪽이 갱신돼도 결과 단추의 초점을 유지하고 Escape로 닫는다", () => {
    const button = Array.from(host.querySelectorAll(".palette-list button"))
      .find(row => row.textContent?.startsWith(t("palette.nextAwaiting"))) as HTMLButtonElement;
    act(() => button.focus());
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(document.activeElement).toBe(button);
    press(button, "Escape");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(pauseAllAutomation).not.toHaveBeenCalled();
  });

  it("비활성 명령을 건너뛰고 검색 결과의 첫 실행 가능한 항목을 선택한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const selected = () => document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    // 단축키가 있는 명령은 라벨 뒤에 조합(kbd)이 붙는다 — 라벨로 찾는다.
    const before = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.startsWith(t("palette.resumeAll")))!;
    act(() => { before.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); });
    expect(selected()?.startsWith(t("palette.resumeAll"))).toBe(true);
    press(input, "PageDown");
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "PageUp");
    expect(selected()?.startsWith(t("palette.resumeAll"))).toBe(true);
    press(input, "ArrowDown");
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()?.startsWith(t("palette.resumeAll"))).toBe(true);

    edit(input, "team");
    expect(host.querySelectorAll('[role="option"][aria-disabled="true"]')).toHaveLength(3);
    expect(selected()).toBe(t("palette.missionSettings"));
    press(input, "ArrowUp");
    expect(selected()).toBe(t("palette.missionSettings"));
  });

  it("앱 업데이트가 필요한 명령을 검색하면 마우스를 올리지 않아도 사유를 읽을 수 있다", () => {
    act(() => useWorkbenchStore.setState({ missionProtocol: 99 }));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.missionNew"));
    expect(press(input, "Home").defaultPrevented).toBe(false);
    expect(press(input, "End").defaultPrevented).toBe(false);
    press(input, "Enter");
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    const reason = t("missions.newMission.updateApp");
    expect(host.textContent).toContain(reason);
    const descriptions = () => input.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent);
    expect(descriptions()).toEqual([reason, t("library.error")]);
    edit(input, t("palette.paste"));
    expect(host.textContent).not.toContain(reason);
    expect(descriptions()).toEqual([t("library.error")]);
  });

  it("실행 가능한 결과가 없으면 Enter로 닫히지 않고 다음 검색을 계속한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    for (const query of [t("palette.missionNew"), "no-such-command-12345"]) {
      edit(input, query);
      press(input, "ArrowDown");
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      expect(host.querySelector('[aria-selected="true"]')).toBeNull();
      press(input, "Enter");
      expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    }
    edit(input, t("palette.paste"));
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["paste"]]);
  });

  it.each([
    ["조합 중", { isComposing: true }],
    ["WebKit 후보 확정", { isComposing: false, keyCode: 229 }],
  ] as const)("%s Enter는 명령을 실행하지 않고 확정 후 Enter는 한 번 실행한다", (_, ime) => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const query = t("palette.paste");
    edit(input, query);
    // 선택된 행의 라벨 — 조합(kbd)은 접근 이름에 들어가지 않으므로 라벨로 확인한다.
    expect(host.querySelector('[aria-selected="true"]')?.textContent?.startsWith(query)).toBe(true);
    expect(press(input, "Enter", ime).defaultPrevented).toBe(false);
    expect(dispatchShortcut).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    expect(input.value).toBe(query);
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["paste"]]);
    expect(useWorkbenchStore.getState().modal).toBeNull();
  });

  it("후보 선택용 방향키는 입력기에 남겨 두고 일반 방향키로 선택한 명령만 실행한다", () => {
    const input = host.querySelector('[role="combobox"]')!;
    const selected = () => input.getAttribute("aria-activedescendant");
    const first = selected();
    expect(press(input, "ArrowDown", { isComposing: true }).defaultPrevented).toBe(false);
    expect(selected()).toBe(first);
    press(input, "ArrowDown");
    expect(selected()).not.toBe(first);
    expect(press(input, "ArrowUp", { keyCode: 229 }).defaultPrevented).toBe(false);
    press(input, "Enter");
    expect(dispatchShortcut.mock.calls).toEqual([["split-column"]]);
  });

  it.each(['[role="combobox"]', ".palette-list button"])("조합을 취소한 뒤 일반 Esc로 팔레트를 닫는다 (%s)", (selector) => {
    const target = host.querySelector<HTMLElement>(selector)!;
    act(() => target.focus());
    expect(press(target, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(useWorkbenchStore.getState().modal?.kind).toBe("palette");
    press(target, "Escape");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(dispatchShortcut).not.toHaveBeenCalled();
  });
});


describe("명령 팔레트 단축키 표시", () => {
  it.each([["ko", "keyboard shortcuts"], ["en", "키보드 단축키"], ["ko", "?"]] as const)(
    "화면 언어와 관계없이 단축키 안내를 검색해 Enter로 연다 (%s, %s)", (language, query) => {
      const previous = useI18nStore.getState().language;
      try {
        act(() => useI18nStore.setState({ language }));
        const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
        edit(input, query);
        expect(host.querySelector('[aria-selected="true"]')?.textContent).toContain(t("menu.native.shortcuts"));
        press(input, "Enter");
        expect(host.querySelector("#shortcut-help-title")?.textContent).toBe(t("menu.native.shortcuts"));
        expect(host.querySelector("#shortcut-help-hint")?.textContent).toBe(t("shortcutHelp.hint"));
      } finally {
        act(() => useI18nStore.setState({ language: previous }));
      }
    },
  );

  it.each([["Slash", "/"], ["Period", "."], ["BracketLeft", "["]])("사용자 지정 %s 키를 문자로 표시하고 안내한다", (code, key) => {
    const previous = usePreferences.getState().shortcutOverrides;
    try {
      act(() => usePreferences.setState({ shortcutOverrides: {
        "split-row": { code, meta: true, ctrl: false, shift: false },
      } }));
      edit(host.querySelector<HTMLInputElement>('[role="combobox"]')!, t("palette.splitRow"));
      const button = host.querySelector('[role="option"] button')!;
      expect(button.querySelector("kbd")?.textContent).toBe("⌘" + key);
      expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+" + key);
    } finally {
      act(() => usePreferences.setState({ shortcutOverrides: previous }));
    }
  });

  it.each(["layout", "terminal"] as const)("%s 화면에서 배치 편집 단축키의 안내와 실행 방향이 일치한다", page => {
    const previous = useWorkbenchStore.getState().page;
    try {
      act(() => {
        useWorkbenchStore.getState().setPage(page);
        useWorkbenchStore.getState().openModal({ kind: "palette" });
      });
      const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
      edit(input, t("layoutEditor.title"));
      const button = host.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Meta+Shift+G"]')!;
      expect(button.querySelector("kbd")?.textContent).toBe("⇧⌘G");
      const label = button.textContent;
      press(input, "Enter");
      expect(useWorkbenchStore.getState().page).toBe(page === "layout" ? "terminal" : "layout");
      expect(label).toContain(t(page === "layout" ? "layoutEditor.return" : "palette.layoutEditor"));
    } finally {
      act(() => useWorkbenchStore.getState().setPage(previous));
    }
  });

  it("단축키가 있는 명령은 행에 조합을 보여 주고 보조기술에는 aria-keyshortcuts로만 알린다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.splitRow"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent?.includes(t("palette.splitRow")))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    const hint = button.querySelector("kbd")!;
    // macOS 표기(⇧⌘D가 아니라 ⌘D — 좌우 분할은 Cmd+D).
    expect(hint.textContent).toBe("⌘D");
    // 화면에만 보이는 글자다 — 접근 이름에 섞이면 라벨과 조합이 두 번 읽힌다.
    expect(hint.getAttribute("aria-hidden")).toBe("true");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+D");
    expect(button.textContent).toBe(t("palette.splitRow") + "⌘D");
    // 행 높이를 위해 감싼 요소가 아니라 라벨 옆에 그대로 붙는다.
    expect(row.querySelectorAll("kbd")).toHaveLength(1);
  });

  it("단축키가 없는 명령은 예전 그대로다 — 조합도 aria-keyshortcuts도 없다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.renameTab"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent === t("palette.renameTab"))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    expect(button.querySelector("kbd")).toBeNull();
    expect(button.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(button.textContent).toBe(t("palette.renameTab"));
    expect(button.classList.contains("palette-with-shortcut")).toBe(false);
  });

  it("단축키와 같은 동작을 하는 새 AI 작업 명령도 조합을 보여 준다", () => {
    // 데몬이 프로토콜을 선언한 상태(쓸 수 있음)에서 본다.
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    edit(input, t("palette.missionNew"));
    const row = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(option => option.textContent?.includes(t("palette.missionNew")))!;
    expect(row).toBeDefined();
    const button = row.querySelector("button")!;
    expect(button.disabled).toBe(false);
    expect(button.querySelector("kbd")?.textContent).toBe("⇧⌘M");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+M");
  });
});

describe("자동 입력 전체 정지", () => {
  it("활성 규칙이 있을 때만 명령을 보여주고 Enter로 실행한다", () => {
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(host.textContent).not.toContain(t("palette.pauseAllAutomation"));
    act(() => useAutomationStore.setState({ rules: [{ status: "active" } as AutomationRule] }));
    expect(host.textContent).toContain(t("palette.pauseAllAutomation"));
    edit(input, t("palette.pauseAllAutomation"));
    press(input, "Enter");
    expect(pauseAllAutomation).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    act(() => useAutomationStore.setState({ rules: [] }));
    expect(host.textContent).not.toContain(t("palette.pauseAllAutomation"));
  });
});
