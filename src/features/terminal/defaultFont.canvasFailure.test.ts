import { afterEach, describe, expect, it, vi } from "vitest";
import { BASE_LINE_HEIGHT, checkFontStack, LATIN_FALLBACK_STACK, resolveDefaultFontFamily } from "./defaultFont";
import { createDefaultTerminalFactory } from "./xtermSetup";

afterEach(() => { vi.unstubAllGlobals(); });

describe("terminal font measurement failure", () => {
  it("creates the first terminal with default spacing when the font height probe throws", async () => {
    const factory = createDefaultTerminalFactory();
    await factory.prepare?.();
    const span = {
      style: {},
      getBoundingClientRect: () => { throw new Error("layout unavailable"); },
      remove: vi.fn(),
    };
    vi.stubGlobal("document", {
      body: { appendChild: vi.fn() },
      createElement: (tag: string) => tag === "span" ? span : { getContext: () => null },
    });
    const terminal = factory();
    try {
      expect(terminal.options?.lineHeight).toBe(BASE_LINE_HEIGHT);
      expect(span.remove).toHaveBeenCalledOnce();
    } finally {
      terminal.dispose();
    }
  });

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
