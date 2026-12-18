import { describe, expect, it } from "vitest";
import { auxiliaryInput, isMobileLayout, mobileSubmission } from "./mobileInput";
import { detectPlatform } from "../terminal/shortcuts";

describe("mobile terminal input", () => {
  it("uses native input submission with an explicit carriage return", () => {
    expect(mobileSubmission("echo 한글")).toBe("echo 한글\r");
    expect(mobileSubmission("")).toBe("\r");
  });

  it("keeps plain commands and empty Enter intact while protecting literal tabs and line breaks", () => {
    expect(mobileSubmission("", true)).toBe("\r");
    expect(mobileSubmission("echo 한글", true)).toBe("echo 한글\r");
    expect(mobileSubmission("a\tb", true)).toBe("\x1b[200~a\tb\x1b[201~\r");
    expect(mobileSubmission("a\r\nb", true)).toBe("\x1b[200~a\rb\x1b[201~\r");
    expect(mobileSubmission("a\r\nb", false)).toBe("a\r\nb\r");
  });

  it("maps every auxiliary key and modifier without invoking app shortcuts", () => {
    expect(auxiliaryInput("esc", false, false)).toBe("\x1b");
    expect(auxiliaryInput("tab", false, false)).toBe("\t");
    expect(auxiliaryInput("up", false, false)).toBe("\x1b[A");
    expect(auxiliaryInput("down", false, false)).toBe("\x1b[B");
    expect(auxiliaryInput("left", false, false)).toBe("\x1b[D");
    expect(auxiliaryInput("right", false, false)).toBe("\x1b[C");
    expect(auxiliaryInput("pipe", false, false)).toBe("|");
    expect(auxiliaryInput("tilde", false, false)).toBe("~");
    expect(auxiliaryInput("slash", false, false)).toBe("/");
    expect(auxiliaryInput("pipe", true, false)).toBe("\x1c");
    expect(auxiliaryInput("slash", true, false)).toBe("\x1f");
    expect(auxiliaryInput("up", true, false)).toBe("\x1b[1;5A");
    expect(auxiliaryInput("slash", false, true)).toBe("\x1b/");
  });

  it.each([
    ["up", "A"], ["down", "B"], ["right", "C"], ["left", "D"],
  ] as const)("encodes Alt and Ctrl+Alt with the %s arrow", (key, final) => {
    expect(auxiliaryInput(key, false, true)).toBe(`\x1b[1;3${final}`);
    expect(auxiliaryInput(key, true, true)).toBe(`\x1b[1;7${final}`);
    expect(auxiliaryInput(key, true, false)).toBe(`\x1b[1;5${final}`);
    expect(auxiliaryInput(key, false, false)).toBe(`\x1b[${final}`);
    expect(auxiliaryInput(key, false, false, true)).toBe(`\x1bO${final}`);
    expect(auxiliaryInput(key, false, true, true)).toBe(`\x1b[1;3${final}`);
    expect(auxiliaryInput(key, true, true, true)).toBe(`\x1b[1;7${final}`);
  });
});

describe("mobile platform and lifecycle", () => {
  it("detects Android before generic Linux and enables the narrow layout", () => {
    expect(detectPlatform("Mozilla/5.0 (Linux; Android 15) WebView", "Linux armv8l")).toBe("android");
    expect(isMobileLayout(390, "android")).toBe(true);
    expect(isMobileLayout(600, "linux")).toBe(true);
    expect(isMobileLayout(601, "linux")).toBe(false);
  });
});
