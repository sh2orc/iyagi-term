import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { preserveViewport, syncViewport, type ViewportTerminal } from "./viewport";

function fixture(viewportY = 40) {
  const buffer = { type: "normal" as "normal" | "alternate", baseY: 100, viewportY, cursorY: 20,
    getLine: (_line: number) => ({ isWrapped: false }) };
  const marker = { line: viewportY, isDisposed: false, dispose: vi.fn() };
  const terminal = { cols: 80, buffer: { active: buffer },
    registerMarker: vi.fn(() => marker), scrollToLine: vi.fn() } satisfies ViewportTerminal;
  return { buffer, marker, terminal };
}

describe("preserveViewport", () => {
  it("resumes following output when a taller pane makes all scrollback visible", async () => {
    const terminal = new Terminal({ cols: 80, rows: 5, scrollback: 100, allowProposedApi: true });
    const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve));
    try {
      await write("line\r\n".repeat(8));
      const buffer = terminal.buffer.active;
      expect(buffer.viewportY).toBe(buffer.baseY);
      terminal.scrollToTop();
      await write("more\r\n");
      expect(buffer.viewportY).toBe(0);
      expect(buffer.baseY).toBeGreaterThan(0);

      preserveViewport(terminal, () => terminal.resize(80, 8));
      await write("still reading\r\n");
      expect(buffer.viewportY).toBe(0);
      expect(buffer.baseY).toBeGreaterThan(0);

      preserveViewport(terminal, () => terminal.resize(80, 11));
      expect(buffer.baseY).toBe(0);
      await write("latest\r\n");
      expect(buffer.baseY).toBe(1);
      expect(buffer.viewportY).toBe(buffer.baseY);
    } finally {
      terminal.dispose();
    }
  });

  it("keeps the last wide character in view when wrapped rows merge", async () => {
    const terminal = new Terminal({ cols: 81, rows: 5, scrollback: 100, allowProposedApi: true });
    try {
      const text = "界".repeat(80) + "終";
      await new Promise<void>(resolve => terminal.write(text + "\r\n" + "next\r\n".repeat(12), resolve));
      terminal.scrollToLine(2);
      const buffer = terminal.buffer.active;
      const top = () => buffer.getLine(buffer.viewportY)?.translateToString(true);
      expect(top()).toBe("終");
      preserveViewport(terminal, () => terminal.resize(162, 5));
      expect(top()).toBe(text);
    } finally {
      terminal.dispose();
    }
  });

  it("synchronizes the scrollbar and cancels a stale scroll target before zoom is revealed", () => {
    const { buffer, terminal } = fixture(100);
    const viewport = { _sync: vi.fn(), scrollToLine: vi.fn() };
    const term = Object.assign(terminal, { _core: { _viewport: viewport } });
    buffer.viewportY = 140;
    syncViewport(term);
    expect(viewport._sync).toHaveBeenCalledOnce();
    expect(viewport.scrollToLine).toHaveBeenCalledWith(140, true);
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
  });

  it("keeps the marked text in view when row changes move the viewport", () => {
    const { buffer, marker, terminal } = fixture();
    preserveViewport(terminal, () => { buffer.viewportY += 3; });
    expect(terminal.registerMarker).toHaveBeenCalledWith(-80);
    expect(terminal.scrollToLine).toHaveBeenCalledWith(40);
    expect(marker.dispose).toHaveBeenCalledOnce();
  });

  it("follows reflow and trimming instead of restoring the old row number", () => {
    const { marker, terminal } = fixture();
    preserveViewport(terminal, () => { marker.line = 65; });
    expect(terminal.scrollToLine).toHaveBeenCalledWith(65);
  });

  it("anchors wrapped text at its first row so merging does not delete the marker", () => {
    const { buffer, marker, terminal } = fixture(42);
    buffer.getLine = (line) => ({ isWrapped: line === 41 || line === 42 });
    preserveViewport(terminal, () => {
      terminal.cols = 160;
      marker.line = 25;
      buffer.getLine = (line) => ({ isWrapped: line === 26 });
    });
    expect(terminal.registerMarker).toHaveBeenCalledWith(-80);
    expect(terminal.scrollToLine).toHaveBeenCalledWith(26);
  });

  it.each([false, true])("follows the retained line when reflow invalidates its marker (disposed: %s)", (disposed) => {
    const { buffer, marker, terminal } = fixture();
    const identity = {};
    let anchorRow = 40;
    buffer.getLine = ((row: number) => row < 100 ? { isWrapped: false, _line: row === anchorRow ? identity : {} } : undefined) as typeof buffer.getLine;
    preserveViewport(terminal, () => {
      anchorRow = 25;
      marker.line = 10;
      marker.isDisposed = disposed;
    });
    expect(terminal.scrollToLine).toHaveBeenCalledWith(25);
    expect(marker.dispose).toHaveBeenCalledOnce();
  });

  it.each([-2, 2])("finds a retained line near an inaccurate marker without scanning the scrollback (%i)", (delta) => {
    const { buffer, marker, terminal } = fixture(50_000);
    buffer.baseY = 100_000;
    const identity = {};
    let anchorRow = 50_000;
    const getLine = vi.fn((row: number) => row >= 0 && row < 100_000
      ? { isWrapped: false, _line: row === anchorRow ? identity : undefined }
      : undefined);
    buffer.getLine = getLine as typeof buffer.getLine;

    preserveViewport(terminal, () => {
      marker.line = 70_000;
      anchorRow = marker.line + delta;
      getLine.mockClear();
    });

    expect(terminal.scrollToLine).toHaveBeenCalledWith(70_000 + delta);
    expect(getLine.mock.calls.length).toBeLessThan(10);
    expect(marker.dispose).toHaveBeenCalledOnce();
  });

  it("does not scroll when a retained line was trimmed despite a live marker", () => {
    const { buffer, marker, terminal } = fixture();
    const identity = {};
    let retained = true;
    buffer.getLine = ((row: number) => row >= 0 && row < 100
      ? { isWrapped: false, _line: retained && row === 40 ? identity : undefined }
      : undefined) as typeof buffer.getLine;
    preserveViewport(terminal, () => { retained = false; marker.line = 10; });
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
    expect(marker.dispose).toHaveBeenCalledOnce();
  });

  it.each(["bottom", "alternate"])("retains xterm behavior for %s", (mode) => {
    const { buffer, terminal } = fixture(mode === "bottom" ? 100 : 40);
    if (mode === "alternate") buffer.type = "alternate";
    const change = vi.fn();
    preserveViewport(terminal, change);
    expect(change).toHaveBeenCalledOnce();
    expect(terminal.registerMarker).not.toHaveBeenCalled();
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
  });

  it("does not jump when the anchor was removed or the active buffer changed", () => {
    const { marker, terminal } = fixture();
    preserveViewport(terminal, () => { marker.isDisposed = true; });
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
    marker.isDisposed = false;
    preserveViewport(terminal, () => { terminal.buffer.active = { ...terminal.buffer.active }; });
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
    expect(marker.dispose).toHaveBeenCalledTimes(2);
  });
});
