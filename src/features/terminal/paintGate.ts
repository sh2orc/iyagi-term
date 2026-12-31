interface PaintTerminal {
  rows: number;
  refresh(start: number, end: number): void;
}

interface RenderService {
  _renderRows(start: number, end: number): void;
}

/**
 * Skip covered frames without pausing parsing, write callbacks or resize metrics.
 * xterm 6 has no public paint-only suspension API. Intercept the render-service
 * entry point, including already queued RAFs, rather than the renderer itself:
 * a skipped frame must not emit onRender and masquerade as a completed paint.
 * Keep this version-specific adapter optional and independent of DOM/WebGL.
 */
export function deferTerminalPaints(terminal: PaintTerminal, covered: () => boolean): { dispose(): void } {
  const service = (terminal as PaintTerminal & {
    _core?: { _renderService?: RenderService };
  })._core?._renderService;
  if (typeof service?._renderRows !== "function") return { dispose() {} };

  const original = service._renderRows;
  const descriptor = Object.getOwnPropertyDescriptor(service, "_renderRows");
  let dirty = false;
  let disposed = false;
  function renderRows(this: RenderService, start: number, end: number): void {
    if (!disposed && covered()) {
      dirty = true;
      return;
    }
    // Skipped row ranges are no longer in xterm's debouncer. The first real
    // paint must include them all, even if triggered by only a cursor blink.
    if (!dirty) return original.call(this, start, end);
    // A successful render can synchronously dispose the preview via onRender.
    dirty = false;
    try {
      original.call(this, 0, terminal.rows - 1);
    } catch (error) {
      dirty = true;
      throw error;
    }
  }
  service._renderRows = renderRows;

  return { dispose() {
    if (disposed) return;
    disposed = true;
    if (service._renderRows === renderRows) {
      if (descriptor) Object.defineProperty(service, "_renderRows", descriptor);
      else delete (service as Partial<RenderService>)._renderRows;
    }
    if (dirty) {
      dirty = false;
      // Input, unmount or a stalled redraw can cancel the preview before its
      // final paint. Never leave the live renderer displaying a skipped frame.
      terminal.refresh(0, terminal.rows - 1);
    }
  } };
}

interface PausableRenderService {
  _isPaused: boolean;
  _needsFullRefresh: boolean;
  _needsSelectionRefresh: boolean;
  _selectionState: { start: unknown; end: unknown; columnSelectMode: boolean };
  handleSelectionChanged(start: unknown, end: unknown, columnSelectMode: boolean): void;
}

/**
 * Do not redraw the selection of a terminal xterm has paused (off screen: a background tab).
 * xterm 6 refreshes the selection after every scroll, and its DOM renderer answers by rebuilding
 * every row, paused or not. Many background terminals printing at once spent about 2 ms per
 * write on rows nobody sees, ahead of the visible terminal's output. While paused, keep only
 * the selection state; the service's own resume path repaints the rows and then the selection,
 * as it already does for a resize (`_pausedResizeTask`). No-op if these internals are missing.
 */
export function skipPausedSelectionPaints(terminal: object): void {
  const service = (terminal as { _core?: { _renderService?: Partial<PausableRenderService> } })._core?._renderService;
  if (typeof service?.handleSelectionChanged !== "function" || typeof service._isPaused !== "boolean" ||
    typeof service._selectionState !== "object" || service._selectionState === null) return;
  const original = service.handleSelectionChanged;
  service.handleSelectionChanged = function (this: PausableRenderService, start, end, columnSelectMode) {
    if (!this._isPaused) return original.call(this, start, end, columnSelectMode);
    Object.assign(this._selectionState, { start, end, columnSelectMode });
    this._needsSelectionRefresh = true;
    this._needsFullRefresh = true;
  };
}
