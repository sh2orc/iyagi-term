import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

afterEach(() => { vi.useRealTimers(); });

describe("trimmed replay resize and newer fits", () => {
  it.each([false, true])("keeps the newer size while a repaint restore is pending (clear: %s)", async (repaint) => {
    vi.useFakeTimers();
    const terminal: PipelineTerminal = {
      write(_bytes, callback) { callback?.(); },
      resize: vi.fn(),
      onData: () => ({ dispose() {} }),
    };
    const sessionResize = vi.fn(async (_params: { cols: number; rows: number }) => ({ resize_id: "resize", applied_seq: "2" }));
    const client = {
      sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "2", last_seq: "1", cols: 80, rows: 24 }),
      sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
      sessionResize,
      sessionAck: vi.fn(),
    };
    const pipeline = new SessionPipeline({
      client, terminal, sessionId: "session", viewId: "view", uuid: () => "id",
      repaintTrimmedReplay: () => repaint,
    });
    try {
      pipeline.requestResize(80, 24);
      await pipeline.attach();
      // While the temporary size is in flight, the user resizes the pane.
      pipeline.requestResize(120, 30);
      await vi.advanceTimersByTimeAsync(150);
      expect(sessionResize.mock.calls.map(([params]) => ({ cols: params.cols, rows: params.rows }))).toEqual([
        repaint ? { cols: 79, rows: 24 } : { cols: 80, rows: 23 },
        { cols: 120, rows: 30 },
      ]);
    } finally {
      pipeline.dispose();
    }
  });
});
