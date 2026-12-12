import { expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("releases an incomplete output frame when the system clock moves backwards", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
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
  try {
    await pipeline.attach();
    const text = "\x1b[?25lframe";
    const bytes = new TextEncoder().encode(text);
    pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: "1", kind: "output", data_b64: bytesToBase64(bytes), raw_len: bytes.length });
    await vi.advanceTimersByTimeAsync(16);
    expect(writes).toEqual([]);
    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(16);
    expect(writes).toEqual([text]);
    expect(pipeline.ackedThrough).toBe(1);
  } finally {
    pipeline.dispose();
    vi.useRealTimers();
  }
});
