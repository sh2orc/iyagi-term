import { describe, expect, it, vi } from "vitest";
import type { ISearchResultChangeEvent } from "@xterm/addon-search";
import { createTerminalSearch, searchDecorations } from "./terminalSearch";

/** SearchAddon 흉내: 강조(decorations)를 주면 찾는 동안 결과 수를 알린다 — 실제 addon과 같은 순서. */
function fakeAddon(matches: number) {
  const listeners = new Set<(event: ISearchResultChangeEvent) => void>();
  let index = -1;
  const find = (step: number) => (_query: string, options?: { decorations?: unknown }) => {
    if (matches > 0) index = (index + step + matches) % matches;
    if (options?.decorations) for (const listener of listeners) listener({ resultIndex: matches > 0 ? index : -1, resultCount: matches });
    return matches > 0;
  };
  return {
    findNext: vi.fn(find(1)),
    findPrevious: vi.fn(find(-1)),
    clearDecorations: vi.fn(),
    onDidChangeResults: (listener: (event: ISearchResultChangeEvent) => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    listeners,
  };
}

describe("터미널 스크롤백 검색", () => {
  it("모든 일치를 강조하며 찾고 몇 개 중 몇 번째인지 돌려준다 — 구독은 남기지 않는다", () => {
    const addon = fakeAddon(6);
    const search = createTerminalSearch(() => addon, () => false);
    expect(search.search("term", "alpha", "next")).toEqual({ found: true, index: 1, count: 6 });
    expect(search.search("term", "alpha", "next")).toEqual({ found: true, index: 2, count: 6 });
    expect(search.search("term", "alpha", "previous")).toEqual({ found: true, index: 1, count: 6 });
    expect(addon.findNext).toHaveBeenLastCalledWith("alpha", { decorations: searchDecorations(false), caseSensitive: false, regex: false });
    expect(addon.listeners.size).toBe(0);
  });

  it("없으면 위치 없이 못 찾았다고 하고, addon이 없으면 찾지 않는다", () => {
    expect(createTerminalSearch(() => fakeAddon(0), () => true).search("term", "zzz", "next"))
      .toEqual({ found: false, index: null, count: null });
    expect(createTerminalSearch(() => null, () => true).search("term", "zzz", "next"))
      .toEqual({ found: false, index: null, count: null });
  });

  it("대소문자 구분·정규식을 addon에 넘기고, 잘못된 정규식은 찾기 전에 알린다", () => {
    const addon = fakeAddon(3);
    const search = createTerminalSearch(() => addon, () => false);
    expect(search.search("term", "err(or)?|fail", "next", { caseSensitive: true, regex: true }))
      .toEqual({ found: true, index: 1, count: 3 });
    expect(addon.findNext).toHaveBeenLastCalledWith("err(or)?|fail", { decorations: searchDecorations(false), caseSensitive: true, regex: true });
    addon.findNext.mockClear();
    // addon은 찾는 도중 RegExp가 SyntaxError를 던진다 — 그 전에 멈춘다.
    expect(search.search("term", "Err(or", "next", { caseSensitive: false, regex: true }))
      .toEqual({ found: false, index: null, count: null, invalidPattern: true });
    expect(addon.findNext).not.toHaveBeenCalled();
    // 정규식을 끄면 같은 글자도 그대로 찾는다.
    expect(search.search("term", "Err(or", "next", { caseSensitive: false, regex: false }).found).toBe(true);
  });

  it("다른 터미널을 찾거나 닫으면 앞서 남긴 강조를 지운다", () => {
    const first = fakeAddon(2);
    const second = fakeAddon(3);
    const search = createTerminalSearch((terminal) => (terminal === "a" ? first : second), () => true);
    search.search("a", "x", "next");
    search.search("a", "x", "next");
    expect(first.clearDecorations).not.toHaveBeenCalled();
    search.search("b", "x", "next");
    expect(first.clearDecorations).toHaveBeenCalledTimes(1);
    search.clear();
    expect(second.clearDecorations).toHaveBeenCalledTimes(1);
    search.clear();
    expect(second.clearDecorations).toHaveBeenCalledTimes(1);
  });

  it("잘못된 정규식이나 검색할 수 없는 터미널로 바뀌면 이전 결과 강조를 지운다", () => {
    const first = fakeAddon(2);
    const second = fakeAddon(3);
    const search = createTerminalSearch((terminal) => terminal === "a" ? first : terminal === "b" ? second : null, () => false);
    search.search("a", "build", "next");
    expect(search.search("b", "(", "previous", { caseSensitive: false, regex: true }))
      .toEqual({ found: false, index: null, count: null, invalidPattern: true });
    expect(first.clearDecorations).toHaveBeenCalledTimes(1);
    expect(second.findPrevious).not.toHaveBeenCalled();
    search.clear();
    expect(first.clearDecorations).toHaveBeenCalledTimes(1);

    search.search("b", "deploy", "next");
    expect(search.search("missing", "deploy", "next")).toEqual({ found: false, index: null, count: null });
    expect(second.clearDecorations).toHaveBeenCalledTimes(1);
    search.clear();
    expect(second.clearDecorations).toHaveBeenCalledTimes(1);
  });

  it("같은 터미널의 유효하지 않은 정규식도 남아 있던 강조를 지운다", () => {
    const addon = fakeAddon(2);
    const search = createTerminalSearch(() => addon, () => true);
    search.search("a", "build", "next");
    search.search("a", "[", "next", { caseSensitive: true, regex: true });
    expect(addon.clearDecorations).toHaveBeenCalledOnce();
    expect(addon.findNext).toHaveBeenCalledTimes(1);
  });

  it("강조 배경은 addon이 받는 #RRGGBB이고, 밝은·어두운 테마에서 글자가 읽히는 쪽이다", () => {
    for (const light of [true, false]) {
      const colors = searchDecorations(light);
      for (const value of Object.values(colors)) expect(value).toMatch(/^#[0-9a-f]{6}$/);
      const luminance = (hex: string) => parseInt(hex.slice(1, 3), 16) * 0.299 + parseInt(hex.slice(3, 5), 16) * 0.587 + parseInt(hex.slice(5, 7), 16) * 0.114;
      expect(luminance(colors.matchBackground!) > 128).toBe(light);
    }
  });
});
