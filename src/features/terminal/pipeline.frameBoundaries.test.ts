import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

afterEach(() => { vi.useRealTimers(); });

function makePipeline(writes: string[]): SessionPipeline {
  const terminal: PipelineTerminal = {
    write(bytes, callback) { writes.push(new TextDecoder().decode(bytes)); callback?.(); },
    resize() {},
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  return new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id", outputCoalesceMs: 16 });
}

function output(pipeline: SessionPipeline, seq: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: String(seq), kind: "output", data_b64: bytesToBase64(bytes), raw_len: bytes.length });
}

describe("cursor controls split across output records", () => {
  it("handles a control split into single-byte records", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const pipeline = makePipeline(writes);
    const hide = "\x1b[?25l";
    const show = "\x1b[?25h";
    try {
      await pipeline.attach();
      let seq = 0;
      for (const byte of hide) output(pipeline, ++seq, byte);
      output(pipeline, ++seq, "frame");
      await vi.advanceTimersByTimeAsync(16);
      expect(writes).toEqual([]);
      for (const byte of show) output(pipeline, ++seq, byte);
      await vi.advanceTimersByTimeAsync(16);
      expect(writes).toEqual([`${hide}frame${show}`]);
    } finally {
      pipeline.dispose();
    }
  });

  it.each([1, 2, 3, 4, 5])("waits for the rest of a frame when hide is split at %i", async (split) => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const pipeline = makePipeline(writes);
    const hide = "\x1b[?25l";
    try {
      await pipeline.attach();
      output(pipeline, 1, hide.slice(0, split));
      output(pipeline, 2, `${hide.slice(split)}frame`);
      await vi.advanceTimersByTimeAsync(16);
      expect(writes).toEqual([]);
      output(pipeline, 3, "done\x1b[?25h");
      await vi.advanceTimersByTimeAsync(16);
      expect(writes).toEqual([`${hide}framedone\x1b[?25h`]);
    } finally {
      pipeline.dispose();
    }
  });

  it.each([1, 2, 3, 4, 5])("renders without an extra hold when show is split at %i", async (split) => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const pipeline = makePipeline(writes);
    const show = "\x1b[?25h";
    try {
      await pipeline.attach();
      output(pipeline, 1, `\x1b[?25lframe${show.slice(0, split)}`);
      output(pipeline, 2, show.slice(split));
      await vi.advanceTimersByTimeAsync(16);
      expect(writes).toEqual([`\x1b[?25lframe${show}`]);
    } finally {
      pipeline.dispose();
    }
  });
});
