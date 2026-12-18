import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { CommandLibrary } from "./CommandLibrary";

const page = (offset: number, label: string) => ({
  kind: "page" as const, total: 120,
  entries: Array.from({ length: 72 }, (_, i) => ({
    id: String(offset + i), name: label + (offset + i), pattern: "echo ok", at_ms: 1, pinned: false,
  })),
});

it("최근 명령 1만 건에서 방향키로 이동하면 새 행의 시각만 변환하고 언어 변경 시 다시 표시한다", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const { language, setLanguage } = useI18nStore.getState();
  const times = vi.spyOn(Date.prototype, "toLocaleString");
  const result = page(0, "cmd");
  result.total = 10000;
  result.entries.forEach((entry, i) => { entry.at_ms = (i + 1) * 60000; });
  const client = { terminalPalette: vi.fn().mockResolvedValue(result) };
  try {
    act(() => root.render(<CommandLibrary client={client} target="local" navigate={vi.fn()} view={{ scope: "recent" }} />));
    const input = host.querySelector("input")!;
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, "clientHeight", { value: 396 });
    await act(async () => { await vi.runAllTimersAsync(); });
    const rows = () => [...list.querySelectorAll('[role="option"]')];
    const initial = rows();
    expect(initial).toHaveLength(18);
    times.mockClear();
    for (let i = 0; i < 30; i++) {
      act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    }
    expect(input.getAttribute("aria-activedescendant")).toBe("library-item-30");
    expect(client.terminalPalette).toHaveBeenCalledOnce();
    const added = Number(rows().at(-1)!.getAttribute("aria-posinset")) - initial.length;
    expect(times).toHaveBeenCalledTimes(added);
    times.mockClear();
    const next = language === "ko" ? "en" : "ko";
    act(() => setLanguage(next));
    expect(times).toHaveBeenCalledTimes(rows().length);
    expect(times).toHaveBeenCalledWith(next);
  } finally {
    act(() => root.unmount());
    times.mockRestore();
    setLanguage(language);
    vi.useRealTimers();
  }
});

it("페이지 전환 중 겹치는 명령만 표시하고 새 응답 전에는 이전 명령을 열지 않는다", async () => {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let resolve!: (value: ReturnType<typeof page>) => void;
  const terminalPalette = vi.fn().mockResolvedValueOnce(page(0, "old"))
    .mockImplementation(() => new Promise(done => { resolve = done; }));
  const navigate = vi.fn();
  const client = { terminalPalette };
  try {
    act(() => root.render(<CommandLibrary client={client} target="local" navigate={navigate}
      view={{ scope: "recent" }} />));
    const input = host.querySelector("input")!;
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, "clientHeight", { value: 396 });
    const scroll = (index: number) => act(() => {
      list.scrollTop = index * 66;
      list.dispatchEvent(new Event("scroll"));
    });
    const enter = () => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const row = (index: number) => host.querySelector<HTMLButtonElement>("#library-item-" + index);
    await act(async () => { await vi.runAllTimersAsync(); });
    scroll(36);
    expect(row(36)?.textContent).toContain("old36");
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(terminalPalette).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 32 }));
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(row(36)?.disabled).toBe(true);
    act(() => row(36)!.click());
    enter();
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => resolve(page(32, "new")));
    expect(list.getAttribute("aria-busy")).toBe("false");
    expect(row(36)?.textContent).toContain("new36");
    enter();
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ edit: expect.objectContaining({ name: "new36" }) }));

    scroll(35);
    expect(row(31)).toBeNull();
    expect(row(32)?.textContent).toContain("new32");
    expect(row(35)?.textContent).toContain("new35");
    for (const query of ["other", ""]) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      scroll(36);
      expect(list.querySelector('[role="option"]')).toBeNull();
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

it("구간 조회 실패와 재시도 중에도 이전 행을 유지하고 성공한 응답으로만 교체한다", async () => {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let finish!: (value: ReturnType<typeof page>) => void;
  const terminalPalette = vi.fn()
    .mockResolvedValueOnce(page(0, "old"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise(done => { finish = done; }));
  const client = { terminalPalette };
  const navigate = vi.fn();
  const settle = () => act(async () => { await vi.runAllTimersAsync(); });
  try {
    act(() => root.render(<CommandLibrary client={client} target="local" navigate={navigate}
      view={{ scope: "recent", search: { client, query: "echo" } }} />));
    await settle();
    const input = host.querySelector("input")!;
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, "clientHeight", { value: 396 });
    const row = () => host.querySelector<HTMLButtonElement>("#library-item-36")!;
    act(() => {
      list.scrollTop = 36 * 66;
      list.dispatchEvent(new Event("scroll"));
    });
    expect(row().textContent).toContain("old36");
    await settle();
    const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    expect(retry).not.toBeNull();
    expect(list.getAttribute("aria-busy")).toBe("false");
    expect(row()).not.toBeNull();
    expect(row().textContent).toContain("old36");
    expect(row().disabled).toBe(true);
    act(() => retry.click());
    await settle();
    expect(terminalPalette).toHaveBeenCalledTimes(3);
    expect(terminalPalette.mock.calls[1][0]).toMatchObject({ offset: 32, query: "echo" });
    expect(terminalPalette.mock.calls[2]).toEqual(terminalPalette.mock.calls[1]);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("echo");
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(row().textContent).toContain("old36");
    expect(row().disabled).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => finish(page(32, "new")));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(list.getAttribute("aria-busy")).toBe("false");
    expect(row().textContent).toContain("new36");
    expect(row().disabled).toBe(false);
    expect(input.getAttribute("aria-activedescendant")).toBe(row().id);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
