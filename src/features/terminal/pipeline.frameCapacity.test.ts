import { expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it.each([true, false])("does not hold a full or blocked output batch (exactly full: %s)", async (exactlyFull) => {
  vi.useFakeTimers();
  const writes: string[] = [];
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
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id", outputCoalesceMs: 16 });
  const first = "\x1b[?25l" + "x".repeat(16_384 - 6);
  const middle = "y".repeat(16_384);
  const last = "z".repeat(exactlyFull ? 16_384 : 16_383);
  const show = "\x1b[?25h";
  const chunks = [first, middle, middle, last, ...(exactlyFull ? [] : ["!!"]), show];
  try {
    await pipeline.attach();
    for (const [index, text] of chunks.entries()) {
      const bytes = new TextEncoder().encode(text);
      pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: String(index + 1), kind: "output", data_b64: bytesToBase64(bytes), raw_len: bytes.length });
    }
    await vi.advanceTimersByTimeAsync(16);
    expect(writes).toEqual([first + middle + middle + last, exactlyFull ? show : `!!${show}`]);
    expect(pipeline.ackedThrough).toBe(chunks.length);
  } finally {
    pipeline.dispose();
    vi.useRealTimers();
  }
});
