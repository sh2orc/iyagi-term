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

describe("못 찾은 검색어는 다시 훑지 않는다", () => {
  /** 버퍼 글자에 검색어가 있으면 찾는 addon 흉내(대소문자 무시) — 실제 addon처럼 못 찾으면 터미널 선택을 지운다. */
  function textAddon(buffer: () => string, terminal?: { clearSelection(): void }) {
    const listeners = new Set<(event: ISearchResultChangeEvent) => void>();
    const find = (query: string, options?: { decorations?: unknown; caseSensitive?: boolean }) => {
      const found = (options?.caseSensitive ? buffer() : buffer().toLowerCase())
        .includes(options?.caseSensitive ? query : query.toLowerCase());
      if (options?.decorations) for (const listener of listeners) listener({ resultIndex: found ? 0 : -1, resultCount: found ? 1 : 0 });
      if (!found) terminal?.clearSelection();
      return found;
    };
    return {
      findNext: vi.fn(find),
      findPrevious: vi.fn(find),
      clearDecorations: vi.fn(),
      onDidChangeResults: (listener: (event: ISearchResultChangeEvent) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    };
  }

  /** 출력(쓰기)과 크기 변경을 알리는 터미널 흉내 — xterm의 onWriteParsed·onResize처럼. */
  function fakeTerminal() {
    const writes = new Set<() => void>();
    const resizes = new Set<() => void>();
    return {
      clearSelection: vi.fn(),
      onWriteParsed: (listener: () => void) => { writes.add(listener); return { dispose: () => writes.delete(listener) }; },
      onResize: (listener: () => void) => { resizes.add(listener); return { dispose: () => resizes.delete(listener) }; },
      write: () => { for (const listener of [...writes]) listener(); },
      resize: () => { for (const listener of [...resizes]) listener(); },
      listeners: () => writes.size + resizes.size,
    };
  }

  const none = { found: false, index: null, count: null };

  it("못 찾은 검색어에 글자를 더 붙이거나 같은 검색어로 다시 찾면 기록을 다시 훑지 않고 없다고 한다", () => {
    const terminal = fakeTerminal();
    const addon = textAddon(() => "alpha beta", terminal);
    const search = createTerminalSearch(() => addon, () => false);
    expect(search.search(terminal, "alph", "next").found).toBe(true);
    expect(search.search(terminal, "alphaz", "next")).toEqual(none);
    expect(addon.findNext).toHaveBeenCalledTimes(2);

    addon.findNext.mockClear();
    terminal.clearSelection.mockClear();
    expect(search.search(terminal, "alphaze", "next")).toEqual(none);
    expect(search.search(terminal, "alphaz", "previous")).toEqual(none);
    // 못 찾았을 때 addon이 하던 일(선택·강조 지우기)은 그대로 한다.
    expect(addon.findNext).not.toHaveBeenCalled();
    expect(addon.findPrevious).not.toHaveBeenCalled();
    expect(terminal.clearSelection).toHaveBeenCalledTimes(2);
    // 검색어가 앞선 것으로 시작하지 않으면(지운 경우) 직접 찾는다.
    expect(search.search(terminal, "alpha", "next").found).toBe(true);
    expect(addon.findNext).toHaveBeenCalledTimes(1);
    expect(terminal.listeners()).toBe(0);
  });

  it("못 찾은 뒤 출력이 오거나 창 크기가 바뀌면 감시를 해제하고 다시 찾는다", () => {
    const terminal = fakeTerminal();
    let text = "alpha beta";
    const addon = textAddon(() => text, terminal);
    const search = createTerminalSearch(() => addon, () => false);
    expect(search.search(terminal, "alphaz", "next")).toEqual(none);
    expect(terminal.listeners()).toBe(2);
    // 출력에 그 검색어가 들어오면 — 앞선 검색어로 시작해도 직접 찾아야 한다.
    text = "alpha beta alphaze!";
    terminal.write();
    expect(terminal.listeners()).toBe(0);
    expect(search.search(terminal, "alphaze", "next").found).toBe(true);
    expect(terminal.listeners()).toBe(0);
    expect(search.search(terminal, "alphazx", "next")).toEqual(none);
    expect(terminal.listeners()).toBe(2);
    text = "alpha beta alphaze! alphazxy?";
    terminal.resize();
    expect(terminal.listeners()).toBe(0);
    expect(search.search(terminal, "alphazxy", "next").found).toBe(true);
    expect(terminal.listeners()).toBe(0);
  });

  it("못 찾은 뒤 다시 찾으면 기록이 지워지고, 다른 터미널의 기록은 쓰지 않는다", () => {
    const first = fakeTerminal();
    const second = fakeTerminal();
    let text = "alpha";
    const a = textAddon(() => text, first);
    const b = textAddon(() => "0zzqx", second);
    const search = createTerminalSearch((terminal) => (terminal === first ? a : b), () => false);
    expect(search.search(first, "zzq", "next")).toEqual(none);
    // 다른 터미널에서는 그 기록이 성립하지 않는다 — "zzq"로 시작해도 직접 찾는다.
    expect(search.search(second, "zzqx", "next").found).toBe(true);
    expect(b.findNext).toHaveBeenCalledTimes(1);
    // 기록은 가장 최근 검색 하나뿐이다 — 다른 터미널에서 찾았으면 처음 터미널도 다시 직접 찾는다.
    expect(search.search(first, "zzqx", "next")).toEqual(none);
    expect(a.findNext).toHaveBeenCalledTimes(2);
    // 찾으면 기록이 지워진다 — 그 뒤에 못 찾은 것은 다시 직접 찾는다.
    expect(search.search(first, "alp", "next").found).toBe(true);
    expect(search.search(first, "alpq", "next")).toEqual(none);
    expect(search.search(first, "alpq", "next")).toEqual(none);
    expect(a.findNext).toHaveBeenCalledTimes(4);
  });

  it("대소문자를 구분해 못 찾으면 구분하는 검색에만, 구분하지 않고 못 찾으면 둘 다에 쓴다", () => {
    const terminal = fakeTerminal();
    const addon = textAddon(() => "gamma", terminal);
    const search = createTerminalSearch(() => addon, () => false);
    const sensitive = { caseSensitive: true, regex: false };
    const plain = { caseSensitive: false, regex: false };
    expect(search.search(terminal, "GAM", "next", sensitive)).toEqual(none);
    // 같은 글자라도 구분하지 않고 찾으면 있다("gamma") — 구분해 못 찾은 기록은 쓸 수 없다.
    addon.findNext.mockClear();
    expect(search.search(terminal, "GAM", "next", plain).found).toBe(true);
    expect(addon.findNext).toHaveBeenCalledTimes(1);
    // 구분하지 않고 못 찾은 것("GAMMAZ")은 구분하는 검색에도 성립한다.
    expect(search.search(terminal, "GAMMAZ", "next", plain)).toEqual(none);
    addon.findNext.mockClear();
    expect(search.search(terminal, "GAMMAZX", "next", sensitive)).toEqual(none);
    expect(search.search(terminal, "GAMMAZX", "next", plain)).toEqual(none);
    expect(addon.findNext).not.toHaveBeenCalled();
  });

  it("그리스어 마지막 시그마처럼 뒤에 붙은 글자에 따라 소문자가 달라지면 직접 찾는다", () => {
    const terminal = fakeTerminal();
    const addon = textAddon(() => "ΟΔΟΣΑ", terminal);
    const search = createTerminalSearch(() => addon, () => false);
    // "ΟΔΟΣ"는 홀로 쓰일 때 마지막 시그마(ς)로 바뀌어 버퍼의 "οδοσα"(σ)에 없다.
    expect(search.search(terminal, "ΟΔΟΣ", "next")).toEqual(none);
    // 글자가 더 붙은 "ΟΔΟΣΑ"는 σ로 바뀌어 있다 — 앞선 검색어로 시작하지만 찾아야 한다.
    expect(search.search(terminal, "ΟΔΟΣΑ", "next").found).toBe(true);
    expect(addon.findNext).toHaveBeenCalledTimes(2);
  });

  it("정규식 검색에는 쓰지 않고, 정규식으로 못 찾은 것도 기록하지 않는다", () => {
    const terminal = fakeTerminal();
    const addon = textAddon(() => "bbb", terminal);
    const search = createTerminalSearch(() => addon, () => false);
    expect(search.search(terminal, "a", "next")).toEqual(none);
    // "a*"는 "a"로 시작하지만 정규식은 뜻이 다르다 — 직접 찾는다.
    search.search(terminal, "a*", "next", { caseSensitive: false, regex: true });
    expect(addon.findNext).toHaveBeenCalledTimes(2);
    addon.findNext.mockClear();
    expect(search.search(terminal, "q", "next", { caseSensitive: false, regex: true })).toEqual(none);
    expect(search.search(terminal, "qx", "next", { caseSensitive: false, regex: true })).toEqual(none);
    expect(addon.findNext).toHaveBeenCalledTimes(2);
    // 정규식으로 못 찾은 "q"를 글자 그대로 이어 쓰면 직접 찾는다.
    search.search(terminal, "qx", "next");
    expect(addon.findNext).toHaveBeenCalledTimes(3);
  });

  it("빈 검색어는 기록하지 않는다 — 기록하면 모든 검색어가 없게 된다", () => {
    const terminal = fakeTerminal();
    const always = fakeAddon(0);
    const search = createTerminalSearch(() => always, () => false);
    search.search(terminal, "", "next");
    expect(terminal.listeners()).toBe(0);
    search.search(terminal, "alpha", "next");
    expect(always.findNext).toHaveBeenCalledTimes(2);
    // 못 찾은 터미널에는 쓰기·크기 변경 감시 두 개만 붙고, 더 찾아도 늘지 않는다.
    expect(terminal.listeners()).toBe(2);
    search.search(terminal, "alphab", "next");
    expect(always.findNext).toHaveBeenCalledTimes(2);
    expect(terminal.listeners()).toBe(2);
  });
});
