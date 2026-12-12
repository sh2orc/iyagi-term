import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("ignores duplicate buffered output before decoding and preserves record order", async () => {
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
  const liveOutput = vi.fn();
  const pipeline = new SessionPipeline(
    { client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" },
    { onLiveOutput: liveOutput },
  );
  try {
    await pipeline.attach();
    const event = (seq: string, data_b64: string) => ({
      session_id: "session", epoch: "epoch", seq, kind: "output" as const, data_b64, raw_len: 1,
    });
    pipeline.handleOutput(event("2", "Qg=="));
    expect(() => pipeline.handleOutput(event("2", "!"))).not.toThrow();
    pipeline.handleOutput(event("1", "QQ=="));
    while (callbacks.length) callbacks.shift()?.();
    expect(writes.join("")).toBe("AB");
    expect(pipeline.ackedThrough).toBe(2);
    expect(liveOutput).toHaveBeenCalledTimes(2);
  } finally {
    pipeline.dispose();
  }
});
