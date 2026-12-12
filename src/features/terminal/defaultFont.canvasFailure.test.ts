import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFontStack, LATIN_FALLBACK_STACK, resolveDefaultFontFamily } from "./defaultFont";

afterEach(() => { vi.unstubAllGlobals(); });

describe("terminal font measurement failure", () => {
  it("uses the fallback stack if creating a canvas context throws", () => {
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => { throw new Error("canvas unavailable"); } }) });
    expect(resolveDefaultFontFamily()).toBe(LATIN_FALLBACK_STACK);
    expect(checkFontStack("Custom Mono, monospace")).toEqual({ named: ["Custom Mono"], missing: [] });
  });

  it("does not claim that fonts are missing if a measurement throws", () => {
    let calls = 0;
    const measure = () => {
      calls += 1;
      if (calls > 1) throw new Error("measurement unavailable");
      return 100;
    };
    expect(checkFontStack("Custom Mono, monospace", measure)).toEqual({ named: ["Custom Mono"], missing: [] });
  });
});
