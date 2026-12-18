/**
 * 터미널 팔레트 — pane 배경을 테마와 다른 명암으로 덮어쓸 때 글자색을
 * 같이 뒤집어야 하는지 고르는 부분(readablePaletteFor).
 */

import { describe, expect, it } from "vitest";
import {
  DARK_THEME,
  LIGHT_THEME,
  colorBrightness,
  isDarkColor,
  readablePaletteFor,
  terminalTheme,
} from "./terminalPalette";

/** 밝은 테마에서 claude tint가 만드는 면(paneBackground.tintedSurface). */
const TINTED_DARK = "#160c08";

describe("colorBrightness / isDarkColor", () => {
  it("검정·흰색의 양 끝을 잡는다", () => {
    expect(colorBrightness("#000000")).toBe(0);
    expect(colorBrightness("#ffffff")).toBe(255);
    expect(isDarkColor("#000000")).toBe(true);
    expect(isDarkColor("#ffffff")).toBe(false);
  });
  it("형식이 어긋나면 판단하지 않는다(null)", () => {
    expect(colorBrightness("red")).toBeNull();
    expect(isDarkColor("#12345")).toBeNull();
  });
});

describe("readablePaletteFor", () => {
  it("밝은 테마 + 어두운 pane 배경이면 어두운 테마 글자색으로 바꾼다", () => {
    expect(readablePaletteFor(TINTED_DARK, LIGHT_THEME.foreground)).toBe(DARK_THEME);
  });
  it("어두운 테마 + 사용자가 고른 밝은 배경이면 밝은 테마 글자색으로 바꾼다", () => {
    expect(readablePaletteFor("#fff8e1", DARK_THEME.foreground)).toBe(LIGHT_THEME);
  });
  it("명암이 테마와 같은 방향이면 그대로 둔다(null)", () => {
    expect(readablePaletteFor(TINTED_DARK, DARK_THEME.foreground)).toBeNull();
    expect(readablePaletteFor("#fff8e1", LIGHT_THEME.foreground)).toBeNull();
  });
  it("형식이 어긋나면 그대로 둔다(null)", () => {
    expect(readablePaletteFor("nope", LIGHT_THEME.foreground)).toBeNull();
    expect(readablePaletteFor(TINTED_DARK, "nope")).toBeNull();
  });
  it("서로 다른 명암으로 분류돼도 실제 대비가 부족하면 더 읽기 쉬운 팔레트를 고른다", () => {
    const background = "#808080";
    expect(isDarkColor(background)).not.toBe(isDarkColor(DARK_THEME.foreground));
    expect(contrast(background, DARK_THEME.foreground)).toBeLessThan(4.5);
    const replacement = readablePaletteFor(background, DARK_THEME.foreground);
    expect(replacement).toBe(LIGHT_THEME);
    expect(contrast(background, replacement!.foreground)).toBeGreaterThan(contrast(background, DARK_THEME.foreground));
  });
  it("기존 대비가 충분하거나 다른 기본 팔레트가 더 나쁘면 현재 색을 보존한다", () => {
    expect(readablePaletteFor("#555555", DARK_THEME.foreground)).toBeNull();
    expect(readablePaletteFor("#808080", LIGHT_THEME.foreground)).toBeNull();
  });
});

describe("terminalTheme", () => {
  it.each(["dark", "light"] as const)("%s 배경에서 ANSI 90 상태 문구를 읽을 수 있다", (name) => {
    const theme = terminalTheme(name);
    const brightBlack = theme.brightBlack ?? "#555753"; // xterm 기본 ANSI 8
    expect(contrast(brightBlack, theme.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("이름으로 두 팔레트를 고른다", () => {
    expect(terminalTheme("light")).toBe(LIGHT_THEME);
    expect(terminalTheme("dark")).toBe(DARK_THEME);
  });
});

/** WCAG 대비(1..21). */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("밝은 테마의 밝은 변형", () => {
  it("굵은·밝은 글자색도 보통 글자색만큼 배경에서 읽힌다", () => {
    // 예전에는 밝은 변형이 없어 xterm 기본값(#eeeeec·#fce94f…)이 쓰여 굵은 흰색·노랑이 거의 안 보였다.
    const base = ["red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
    const floor = Math.min(...base.map((name) => contrast(LIGHT_THEME[name], LIGHT_THEME.background)));
    const palette = LIGHT_THEME as Record<string, string>;
    for (const name of base) {
      const bright = palette[`bright${name[0].toUpperCase()}${name.slice(1)}`];
      expect(bright, name).toBeDefined();
      expect(contrast(bright, LIGHT_THEME.background), name).toBeGreaterThanOrEqual(floor);
    }
  });
});
