import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { CommandEditor, CommandLibrary } from "./CommandLibrary";

it("최근 실행이 비면 입력 권한에 맞게 안내하고 검색 결과가 없으면 검색어를 지워 목록으로 돌아간다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = { terminalPalette: vi.fn(async () => ({ kind: "page" as const, entries: [], total: 0 })) };
  const navigate = vi.fn();
  const show = (session?: string) => act(() => root.render(
    <CommandLibrary libraryOnly client={client} session={session} target="local"
      view={{ scope: "recent" }} navigate={navigate} />,
  ));
  const settle = () => act(async () => { await vi.runAllTimersAsync(); });
  const status = () => host.querySelector('[role="status"]')!;
  try {
    show();
    await settle();
    expect(status().textContent).toContain(t("library.palette_session"));
    expect(status().textContent).toContain(t("library.noRecent"));
    expect(status().textContent).not.toContain(t("library.firstRun"));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "missing");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect(status().textContent).toContain(t("library.none"));
    expect(status().textContent).not.toContain(t("library.noRecent"));
    const clear = status().querySelector("button")!;
    expect(clear.textContent).toBe(t("library.clearSearch"));
    act(() => clear.click());
    await settle();
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(status().textContent).toContain(t("library.palette_session"));
    show("writable");
    expect(status().textContent).toContain(t("library.firstRun"));
    act(() => host.querySelector<HTMLButtonElement>(".library-add")!.click());
    expect(navigate).toHaveBeenCalledWith({ scope: "recent", edit: "new" });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("최근 명령의 다음 구간 조회가 실패하면 Home은 검색어 편집에 남고 재시도는 같은 구간을 복구한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const entries = Array.from({ length: 80 }, (_, i) => ({
    id: String(i), name: "Build", pattern: "npm run build", at_ms: 80 - i, pinned: false, outcome: "sent" as const,
  }));
  const terminalPalette = vi.fn()
    .mockResolvedValueOnce({ kind: "page", entries: entries.slice(0, 72), total: 80 })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ kind: "page", entries: entries.slice(64), total: 80 });
  const client = { terminalPalette };
  const settle = () => act(async () => { await vi.runAllTimersAsync(); });
  try {
    act(() => root.render(<CommandLibrary client={client} target="local" navigate={vi.fn()}
      view={{ scope: "recent", search: { client, query: "build" } }} />));
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    Object.defineProperty(host.querySelector('[role="listbox"]')!, "clientHeight", { value: 396 });
    await settle();
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    await settle();
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    expect(retry.textContent).toBe(t("library.retry"));
    const home = new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(home); });
    expect(home.defaultPrevented).toBe(false);
    await settle();
    expect(terminalPalette).toHaveBeenCalledTimes(2);
    act(() => retry.click());
    await settle();
    expect(terminalPalette).toHaveBeenLastCalledWith(expect.objectContaining({ query: "build", offset: 64 }));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-79");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("템플릿 삭제 실패 후 Escape로 확인을 취소하면 오류를 닫고 삭제 버튼으로 돌아간다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entry = { id: "build", name: "Build", pattern: "npm run build", at_ms: 1, pinned: false, outcome: null };
  const terminalPalette = vi.fn().mockRejectedValue(new Error("offline"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(<CommandEditor client={{ terminalPalette }} target="local"
      view={{ scope: "templates", edit: entry }} navigate={vi.fn()} />));
    const remove = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    act(() => remove.click());
    expect(terminalPalette).not.toHaveBeenCalled();
    const confirm = host.querySelector<HTMLButtonElement>('[role="group"] button[aria-describedby]')!;
    await act(async () => confirm.click());
    expect(terminalPalette).toHaveBeenCalledWith({ action: "delete", id: entry.id });
    const alert = host.querySelector('[role="alert"]')!;
    expect(document.activeElement).toBe(alert);
    act(() => { alert.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(remove);
    expect(remove.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(terminalPalette).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("가려져 실행할 수 없는 명령은 선택하지 않고 방향키로 건너뛴다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entries = [
    { id: "hidden-first", name: "token=hidden-example", pattern: "echo first", at_ms: 1, pinned: false, outcome: null },
    { id: "build", name: "Build", pattern: "npm run build", at_ms: 2, pinned: false, outcome: null },
    { id: "hidden-middle", name: "token=hidden-example", pattern: "echo middle", at_ms: 3, pinned: false, outcome: null },
    { id: "test", name: "Test", pattern: "npm test", at_ms: 4, pinned: false, outcome: null },
  ];
  const terminalPalette = vi.fn(async () => ({ kind: "page" as const, entries, total: entries.length }));
  const navigate = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => {
      root.render(<CommandLibrary client={{ terminalPalette }} target="local" session="session-1"
        view={{ scope: "templates" }} navigate={navigate} />);
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options).toHaveLength(4);
    expect(options.filter(option => option.disabled)).toHaveLength(2);
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-1");
    expect(host.textContent).not.toContain("hidden-example");

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-3");
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(navigate).toHaveBeenCalledWith({ scope: "templates", edit: entries[3] });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("최근 명령에서 가려진 기록 뒤 첫 선택을 표시하고 같은 명령의 실행 기록을 위아래로 구분한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const entries = Array.from({ length: 20 }, (_, i) => ({
    id: String(i), name: i < 18 ? "[redacted]" : "Build", pattern: i < 18 ? "" : "npm run build",
    at_ms: 20 - i, pinned: false, outcome: "sent" as const,
  }));
  const terminalPalette = vi.fn(async () => ({ kind: "page" as const, entries, total: entries.length }));
  const navigate = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(<CommandLibrary client={{ terminalPalette }} target="local"
      view={{ scope: "recent" }} navigate={navigate} />));
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, "clientHeight", { value: 396 });
    const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const press = (key: string) => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    await act(async () => { await vi.runAllTimersAsync(); });
    press("Enter");
    expect(navigate).toHaveBeenCalledWith({ scope: "recent", edit: entries[18] });
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-18");
    expect(list.scrollTop).toBeGreaterThan(0);
    press("ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-19");
    press("ArrowUp");
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-18");

    act(() => root.render(<CommandLibrary key="empty" client={{ terminalPalette: async () => ({
      kind: "page", entries: [], total: 0,
    }) }} target="local" view={{ scope: "recent" }} navigate={navigate} />));
    await act(async () => { await vi.runAllTimersAsync(); });
    const empty = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
    for (const key of ["ArrowUp", "ArrowDown", "Enter"]) {
      act(() => { empty.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    }
    expect(empty.hasAttribute("aria-activedescendant")).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
