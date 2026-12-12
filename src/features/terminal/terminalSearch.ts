/**
 * 스크롤백 검색(Cmd+F / Ctrl+Shift+F): 다음·이전 일치로 옮기면서 모든 일치 항목을 강조하고, 몇 개 중 몇 번째인지
 * 돌려준다. 예전에는 "일치 항목으로 이동했습니다"만 말해 같은 말을 몇 번 더 눌러야 끝인지, 화면 어디에 또
 * 있는지 알 수 없었다. 강조는 SearchAddon의 decorations로 그리고, 결과 수는 그때만 오는 onDidChangeResults로
 * 받는다(findNext 안에서 동기로 온다). 강조는 대화상자를 닫거나 검색어를 바꿀 때 지운다.
 *
 * 대소문자 구분·정규식은 addon 옵션을 그대로 넘긴다(VS Code·iTerm2 찾기와 같다). 잘못된 정규식은 addon이
 * 찾는 도중 SyntaxError를 던지므로 먼저 확인해 `invalidPattern`으로 돌려준다.
 */

import type { ISearchOptions, ISearchResultChangeEvent, SearchAddon } from "@xterm/addon-search";

export interface SearchOutcome {
  found: boolean;
  /** 지금 고른 일치가 몇 번째인가(1부터). 모르거나 강조 상한(1000개)을 넘으면 null. */
  index: number | null;
  /** 일치 항목 수. 모르면 null. */
  count: number | null;
  /** 정규식으로 찾았는데 식이 잘못됐다 — 찾지 않았다. */
  invalidPattern?: true;
}

export const NO_SEARCH_MATCH: SearchOutcome = { found: false, index: null, count: null };

/** 찾기 옵션 — 기본은 대소문자를 가리지 않는 글자 그대로 찾기. */
export interface SearchFlags {
  caseSensitive: boolean;
  regex: boolean;
}

export const PLAIN_SEARCH: SearchFlags = { caseSensitive: false, regex: false };

type SearchPort = Pick<SearchAddon, "findNext" | "findPrevious" | "onDidChangeResults" | "clearDecorations">;

/**
 * 일치 항목 강조색. addon은 배경색으로 #RRGGBB만 받는다. 글자색은 그대로라 밝은 테마는 옅은 노랑,
 * 어두운 테마는 짙은 호박색 위에 놓아 글자가 읽히게 한다. 지금 일치는 더 진한 배경과 테두리로 가른다.
 */
export function searchDecorations(light: boolean): NonNullable<ISearchOptions["decorations"]> {
  return light
    ? {
        matchBackground: "#fff0a8",
        matchBorder: "#d4a800",
        matchOverviewRuler: "#d4a800",
        activeMatchBackground: "#ffc94d",
        activeMatchBorder: "#b36b00",
        activeMatchColorOverviewRuler: "#b36b00",
      }
    : {
        matchBackground: "#4d3d00",
        matchBorder: "#a68a1f",
        matchOverviewRuler: "#a68a1f",
        activeMatchBackground: "#8a5a00",
        activeMatchBorder: "#ffc94d",
        activeMatchColorOverviewRuler: "#ffc94d",
      };
}

/** 한 번 찾고 결과 위치를 읽는다. */
export function searchWithCount(
  addon: SearchPort,
  query: string,
  direction: "next" | "previous",
  decorations: NonNullable<ISearchOptions["decorations"]>,
  flags: SearchFlags = PLAIN_SEARCH,
): SearchOutcome {
  let latest = null as ISearchResultChangeEvent | null;
  const subscription = addon.onDidChangeResults((event) => {
    latest = event;
  });
  try {
    const options = { decorations, caseSensitive: flags.caseSensitive, regex: flags.regex };
    const found = direction === "next" ? addon.findNext(query, options) : addon.findPrevious(query, options);
    if (!found || !latest || latest.resultCount <= 0) return { found, index: null, count: null };
    return { found, index: latest.resultIndex >= 0 ? latest.resultIndex + 1 : null, count: latest.resultCount };
  } finally {
    subscription.dispose();
  }
}

/** 앱 하나의 검색 — 강조를 남긴 터미널을 기억했다가 다른 터미널을 찾거나 닫을 때 지운다. */
export function createTerminalSearch(getAddon: (terminal: unknown) => SearchPort | null, light: () => boolean) {
  let highlighted: SearchPort | null = null;
  const clear = (): void => {
    highlighted?.clearDecorations();
    highlighted = null;
  };
  return {
    search(terminal: unknown, query: string, direction: "next" | "previous", flags: SearchFlags = PLAIN_SEARCH): SearchOutcome {
      const addon = getAddon(terminal);
      if (!addon) {
        clear();
        return NO_SEARCH_MATCH;
      }
      if (flags.regex) {
        try {
          RegExp(query, "g"); // addon과 같은 생성 — 식이 잘못됐으면 찾기 전에 알린다.
        } catch {
          clear();
          return { ...NO_SEARCH_MATCH, invalidPattern: true };
        }
      }
      if (highlighted !== addon) clear();
      highlighted = addon;
      return searchWithCount(addon, query, direction, searchDecorations(light()), flags);
    },
    clear,
  };
}
