/** xterm buffer APIs needed to keep the same text in view during zoom/reflow. */
export interface ViewportTerminal {
  cols?: number;
  getSelectionPosition?(): { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  select?(column: number, row: number, length: number): void;
  buffer?: {
    active: {
      type: "normal" | "alternate";
      baseY: number;
      viewportY: number;
      cursorY: number;
      getLine(index: number): { isWrapped: boolean; translateToString?(trim: boolean, start?: number, end?: number): string } | undefined;
    };
  };
  registerMarker?(cursorYOffset: number): { line: number; isDisposed: boolean; dispose(): void } | undefined;
  scrollToLine?(line: number): void;
}

export function scrollToAnchor(terminal: ViewportTerminal, line: number): void {
  // xterm 6's public scrollToLine adds a row delta to the OLD pixel offset.
  // Immediately after font/reflow changes those units no longer agree, and
  // queueSync can also retain _latestYDisp from before the resize. Synchronize
  // dimensions and set an absolute, non-animated position in the viewport.
  // Keep this version-specific adapter isolated, with a public-API fallback.
  const viewport = (terminal as { _core?: { _viewport?: {
    _sync?(): void;
    scrollToLine?(line: number, disableSmoothScroll: boolean): void;
  } } })._core?._viewport;
  if (viewport?._sync && viewport.scrollToLine) {
    viewport._sync();
    viewport.scrollToLine(line, true);
  } else {
    terminal.scrollToLine?.(line);
  }
}

/** Commit the current buffer position before revealing a completed zoom. */
export function syncViewport(terminal: ViewportTerminal): void {
  const buffer = terminal.buffer?.active;
  if (buffer) scrollToAnchor(terminal, buffer.viewportY);
}

function lineIdentity(line: { isWrapped: boolean } | undefined): object | undefined {
  // xterm 6's API creates a new wrapper on every getLine call, but its backing
  // BufferLine survives reflow. Markers can miscount inserted rows when a
  // narrower grid overflows the scrollback limit; the retained line is exact.
  return (line as { _line?: object } | undefined)?._line;
}

function findAnchor(
  buffer: NonNullable<ViewportTerminal["buffer"]>["active"],
  anchor: object,
  markerLine: number | undefined,
): number | undefined {
  // Reflow usually leaves an inaccurate marker close to the retained line.
  // Search outwards from it before traversing the rest of a large scrollback.
  if (markerLine !== undefined && markerLine >= 0 && buffer.getLine(markerLine)) {
    let above = markerLine - 1;
    let below = markerLine + 1;
    let reachedEnd = false;
    while (above >= 0 || !reachedEnd) {
      if (above >= 0 && lineIdentity(buffer.getLine(above--)) === anchor) return above + 1;
      if (!reachedEnd) {
        const candidate = buffer.getLine(below);
        if (!candidate) reachedEnd = true;
        else if (lineIdentity(candidate) === anchor) return below;
        below++;
      }
    }
    return undefined;
  }
  for (let row = 0; ; row++) {
    const candidate = buffer.getLine(row);
    if (!candidate) return undefined;
    if (lineIdentity(candidate) === anchor) return row;
  }
}

export function preserveViewport(terminal: ViewportTerminal, change: () => void): void {
  // xterm clears selection on row-count changes. Restore only a single
  // unchanged span on the same buffer line, never text that replaced it.
  const buffer = terminal.buffer?.active;
  const range = terminal.getSelectionPosition?.();
  if (!range || range.start.y !== range.end.y || buffer?.type !== "normal" || !terminal.select) {
    return preserveScroll(terminal, change);
  }
  const { start, end } = range;
  const line = buffer.getLine(start.y);
  const anchor = lineIdentity(line);
  const text = line?.translateToString?.(false, start.x, end.x);
  preserveScroll(terminal, change);
  if (!anchor || !text || terminal.buffer?.active !== buffer || terminal.getSelectionPosition?.() ||
      end.x > (terminal.cols ?? 0)) return;
  const current = buffer.getLine(start.y);
  if (lineIdentity(current) === anchor && current?.translateToString?.(false, start.x, end.x) === text) {
    terminal.select(start.x, start.y, end.x - start.x);
  }
}

/**
 * xterm adjusts viewportY with the screen's row count during resize, even when
 * the reader is in scrollback. Anchor the logical line instead: markers follow
 * reflow and scrollback trimming, whereas a saved numeric viewportY does not.
 * The live bottom and alternate screen retain xterm's cursor-based behavior.
 */
function preserveScroll(terminal: ViewportTerminal, change: () => void): void {
  const buffer = terminal.buffer?.active;
  if (!buffer || buffer.type !== "normal" || buffer.viewportY >= buffer.baseY ||
    !terminal.registerMarker || !terminal.scrollToLine) {
    change();
    return;
  }
  let line = buffer.viewportY;
  // A continuation row can disappear when columns grow. Mark the start of
  // the wrapped line and retain the reader's approximate character offset.
  while (line > 0 && buffer.getLine(line)?.isWrapped) line--;
  const anchor = lineIdentity(buffer.getLine(line));
  const offset = (buffer.viewportY - line) * (terminal.cols ?? 1);
  const marker = terminal.registerMarker(line - buffer.baseY - buffer.cursorY);
  try {
    change();
    if (terminal.buffer?.active === buffer) {
      if (buffer.baseY === 0) {
        // With no scrollback left, xterm 6 sees no pixel movement and keeps
        // its user-scroll flag. Recheck the bottom without moving the buffer.
        const core = (terminal as { _core?: { _bufferService?: { scrollLines(delta: number): void } } })._core;
        core?._bufferService?.scrollLines(0);
      }
      let target = marker && !marker.isDisposed ? marker.line : undefined;
      if (anchor && (target === undefined || lineIdentity(buffer.getLine(target)) !== anchor)) {
        target = findAnchor(buffer, anchor, target);
      }
      if (target !== undefined) {
        // Wide characters can leave a padding cell at each wrap. The estimated
        // offset must not carry the reader into the next logical line.
        const rows = Math.floor(offset / (terminal.cols ?? 1));
        for (let i = 0; i < rows && buffer.getLine(target + 1)?.isWrapped; i++) target++;
        scrollToAnchor(terminal, target);
      }
    }
  } finally {
    marker?.dispose();
  }
}
