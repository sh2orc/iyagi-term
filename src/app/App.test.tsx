import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { App } from "./App";
import { t } from "../i18n";

describe("workbench shell", () => {
  beforeEach(() => vi.stubGlobal("navigator", { language: "ko-KR", languages: ["ko-KR"], userAgent: "test", platform: "MacIntel" }));
  afterEach(() => vi.unstubAllGlobals());
  it("renders the top bar, pending project check, and resource strip before restoration", () => {
    const html = renderToString(<App />);
    expect(html).toContain("top-bar");
    expect(html).toContain(t("terminal.newTerminal"));
    expect(html).toContain(t("settings.title"));
    expect(html).toContain(t("project.loading"));
    expect(html).not.toContain(t("app.empty.title"));
    expect(html).toContain("resource-strip");
    // 측정 전 상태도 "—"로 표시된다(U15).
    expect(html).toContain("—");
  });

  it("renders on the server without a layout effect warning", () => {
    const errors = vi.spyOn(console, "error");
    try {
      renderToString(<App />);
      expect(errors.mock.calls.flat().join("\n")).not.toContain("useLayoutEffect does nothing on the server");
    } finally {
      errors.mockRestore();
    }
  });
});
