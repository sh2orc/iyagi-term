import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

afterEach(() => { vi.useRealTimers(); });

describe("trimmed replay repaint at the minimum terminal size", () => {
  it.each([
    { repaint: true, cols: 2, rows: 24, nudge: { cols: 3, rows: 24 } },
    { repaint: false, cols: 80, rows: 2, nudge: { cols: 80, rows: 3 } },
    { repaint: true, cols: 1000, rows: 24, nudge: { cols: 999, rows: 24 } },
    { repaint: false, cols: 80, rows: 1000, nudge: { cols: 80, rows: 999 } },
  ])("sends a valid temporary size and restores the original: $cols x $rows", async ({ repaint, cols, rows, nudge }) => {
    vi.useFakeTimers();
    const terminal: PipelineTerminal = {
      write(_bytes, callback) { callback?.(); },
      resize: vi.fn(),
      onData: () => ({ dispose() {} }),
    };
    const sessionResize = vi.fn(async ({ cols: width, rows: height }: { cols: number; rows: number }) => {
      if (width < 2 || width > 1000 || height < 2 || height > 1000) throw new Error("invalid terminal dimensions");
      return { resize_id: "resize", applied_seq: "1" };
    });
    const client = {
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "2", last_seq: "1", cols, rows }),
      sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
      sessionResize,
      sessionAck: vi.fn(),
    };
    const pipeline = new SessionPipeline({
      client, terminal, sessionId: "session", viewId: "view", uuid: () => "id",
      repaintTrimmedReplay: () => repaint,
    });
    try {
      pipeline.requestResize(cols, rows);
      await pipeline.attach();
      await vi.advanceTimersByTimeAsync(150);
      expect(sessionResize.mock.calls.map(([params]) => ({ cols: params.cols, rows: params.rows })))
        .toEqual([nudge, { cols, rows }]);
    } finally {
      pipeline.dispose();
    }
  });
});
