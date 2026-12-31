import { describe, expect, it, vi } from "vitest";
import { deferTerminalPaints, skipPausedSelectionPaints } from "./paintGate";

describe("covered terminal painting", () => {
  it("paints all skipped rows with the latest grid after uncovering, then permits partial paints", () => {
    let covered = true;
    const paints: number[][] = [];
    class RenderService {
      _renderRows(start: number, end: number) { paints.push([start, end]); }
    }
    const service = new RenderService();
    const original = service._renderRows;
    const term = { rows: 24, refresh: vi.fn(), _core: { _renderService: service } };
    const gate = deferTerminalPaints(term, () => covered);
    service._renderRows(2, 5);
    service._renderRows(10, 15);
    expect(paints).toEqual([]);
    term.rows = 30;
    covered = false;
    service._renderRows(0, 0); // Cursor blink must also catch up skipped text.
    service._renderRows(3, 3);
    expect(paints).toEqual([[0, 29], [3, 3]]);
    gate.dispose();
    expect(service._renderRows).toBe(original);
    expect(Object.hasOwn(service, "_renderRows")).toBe(false);
    expect(term.refresh).not.toHaveBeenCalled(); // No extra paint after commit.
  });

  it("retries all skipped rows if the first paint after a pane resize fails", () => {
    let covered = true;
    const paint = vi.fn().mockImplementationOnce(() => { throw new Error("paint failed"); });
    const service = { _renderRows: paint };
    const term = { rows: 24, refresh: vi.fn(), _core: { _renderService: service } };
    const gate = deferTerminalPaints(term, () => covered);
    service._renderRows(2, 10);
    covered = false;
    expect(() => service._renderRows(0, 0)).toThrow("paint failed");
    term.rows = 30;
    service._renderRows(3, 3);
    service._renderRows(4, 4);
    expect(paint.mock.calls).toEqual([[0, 23], [0, 29], [4, 4]]);
    gate.dispose();
    expect(term.refresh).not.toHaveBeenCalled();
  });

  it("remains transparent to renderer replacement and disposal is idempotent", () => {
    let renderer = vi.fn();
    const service = { _renderRows(start: number, end: number) { renderer(start, end); } };
    const original = service._renderRows;
    const term = { rows: 24, refresh: vi.fn(), _core: { _renderService: service } };
    const gate = deferTerminalPaints(term, () => true);
    service._renderRows(0, 23);
    expect(renderer).not.toHaveBeenCalled();
    renderer = vi.fn(); // WebGL context loss installs the DOM fallback.
    gate.dispose();
    gate.dispose();
    expect(service._renderRows).toBe(original);
    expect(term.refresh.mock.calls).toEqual([[0, 23]]);
    service._renderRows(0, 23);
    expect(renderer.mock.calls).toEqual([[0, 23]]);
  });

  it("falls back to the snapshot alone if xterm's private surface is unavailable", () => {
    const term = { rows: 24, refresh: vi.fn() };
    const gate = deferTerminalPaints(term, () => true);
    expect(() => gate.dispose()).not.toThrow();
    expect(term.refresh).not.toHaveBeenCalled();
  });
});

describe("selection redraw of a paused terminal", () => {
  // The shape of xterm 6's RenderService: the renderer rebuilds every row on a selection change.
  class RenderService {
    _isPaused = false;
    _needsFullRefresh = false;
    _needsSelectionRefresh = false;
    _selectionState: { start: unknown; end: unknown; columnSelectMode: boolean } = { start: undefined, end: undefined, columnSelectMode: false };
    renderer = vi.fn();
    handleSelectionChanged(start: unknown, end: unknown, columnSelectMode: boolean) {
      Object.assign(this._selectionState, { start, end, columnSelectMode });
      this.renderer(start, end, columnSelectMode);
    }
  }

  it("keeps the selection and asks for a repaint on resume instead of drawing while paused", () => {
    const service = new RenderService();
    skipPausedSelectionPaints({ _core: { _renderService: service } });
    service._isPaused = true;
    // One call per scrolled write of a background terminal.
    for (let line = 0; line < 30; line++) service.handleSelectionChanged([0, 40 - line], [5, 40 - line], false);
    expect(service.renderer).not.toHaveBeenCalled();
    expect(service._selectionState).toEqual({ start: [0, 11], end: [5, 11], columnSelectMode: false });
    // xterm repaints rows on resume when _needsFullRefresh is set, then the selection.
    expect(service._needsFullRefresh).toBe(true);
    expect(service._needsSelectionRefresh).toBe(true);
  });

  it("draws at once while the terminal is on screen", () => {
    const service = new RenderService();
    skipPausedSelectionPaints({ _core: { _renderService: service } });
    service.handleSelectionChanged([1, 2], [3, 2], true);
    expect(service.renderer.mock.calls).toEqual([[[1, 2], [3, 2], true]]);
    expect(service._needsFullRefresh).toBe(false);
    expect(service._needsSelectionRefresh).toBe(false);
    // Paused, then shown again: later changes draw directly once more.
    service._isPaused = true;
    service.handleSelectionChanged(undefined, undefined, false);
    service._isPaused = false;
    service.handleSelectionChanged([0, 0], [1, 0], false);
    expect(service.renderer.mock.calls).toEqual([[[1, 2], [3, 2], true], [[0, 0], [1, 0], false]]);
  });

  it("leaves a terminal without these internals untouched", () => {
    const handleSelectionChanged = vi.fn();
    const unknown = { handleSelectionChanged };
    skipPausedSelectionPaints({});
    skipPausedSelectionPaints({ _core: {} });
    skipPausedSelectionPaints({ _core: { _renderService: unknown } }); // no pause flag: another xterm version
    expect(unknown.handleSelectionChanged).toBe(handleSelectionChanged);
  });
});
