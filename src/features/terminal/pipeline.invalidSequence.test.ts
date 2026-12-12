import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("ignores invalid output sequence numbers before decoding or reporting activity", async () => {
  const writes: string[] = [];
  const callbacks: Array<() => void> = [];
  const terminal: PipelineTerminal = {
    write(bytes, callback) {
      writes.push(new TextDecoder().decode(bytes));
      if (callback) callbacks.push(callback);
    },
    resize() {},
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const onLiveOutput = vi.fn();
  const pipeline = new SessionPipeline(
    { client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" },
    { onLiveOutput },
  );
  try {
    await pipeline.attach();
    const event = (seq: string, data_b64: string) => ({
      session_id: "session", epoch: "epoch", seq, kind: "output" as const, data_b64, raw_len: 1,
    });
    for (const seq of ["NaN", "1e0", "1.5", "0", "9223372036854775808", "18446744073709551615"]) {
      expect(() => pipeline.handleOutput(event(seq, "!"))).not.toThrow();
    }
    expect(onLiveOutput).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    pipeline.handleOutput(event("1", "QQ=="));
    while (callbacks.length) callbacks.shift()?.();
    expect(writes).toEqual(["A"]);
    expect(pipeline.ackedThrough).toBe(1);
    expect(onLiveOutput).toHaveBeenCalledTimes(1);
  } finally {
    pipeline.dispose();
  }
});
