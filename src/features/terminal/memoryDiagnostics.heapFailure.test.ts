import { afterEach, expect, it, vi } from "vitest";
import { collectMemoryDiagnostics, formatMemoryDiagnostics } from "./memoryDiagnostics";

afterEach(() => vi.unstubAllGlobals());

it("keeps pane diagnostics available when webview heap access throws", () => {
  vi.stubGlobal("performance", { get memory() { throw new Error("heap access denied"); } });
  const diagnostics = collectMemoryDiagnostics({ panes: {} }, { scrollbackLines: 2000 });
  expect(diagnostics.jsHeap).toBeNull();
  expect(formatMemoryDiagnostics(diagnostics)).toContain("JS heap: not available");
});

it.each([Number.NaN, Infinity, -1])("does not present an invalid heap value (%s) as a measurement", (invalid) => {
  for (const key of ["usedJSHeapSize", "totalJSHeapSize", "jsHeapSizeLimit"]) {
    vi.stubGlobal("performance", { memory: { usedJSHeapSize: 0, totalJSHeapSize: 100, jsHeapSizeLimit: 200, [key]: invalid } });
    expect(collectMemoryDiagnostics({ panes: {} }, { scrollbackLines: 2000 }).jsHeap).toBeNull();
  }
});

it("preserves valid heap measurements, including zero usage", () => {
  vi.stubGlobal("performance", { memory: { usedJSHeapSize: 0, totalJSHeapSize: 100, jsHeapSizeLimit: 200 } });
  expect(collectMemoryDiagnostics({ panes: {} }, { scrollbackLines: 2000 }).jsHeap)
    .toEqual({ usedBytes: 0, totalBytes: 100, limitBytes: 200 });
});
