import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("reports activity only after live output decodes successfully", async () => {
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
    const event = (data_b64: string) => ({
      session_id: "session", epoch: "epoch", seq: "1", kind: "output" as const, data_b64, raw_len: 1,
    });
    expect(() => pipeline.handleOutput(event("!"))).toThrow();
    expect(onLiveOutput).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    pipeline.handleOutput(event("QQ=="));
    while (callbacks.length) callbacks.shift()?.();
    expect(writes).toEqual(["A"]);
    expect(pipeline.ackedThrough).toBe(1);
    expect(onLiveOutput).toHaveBeenCalledTimes(1);
  } finally {
    pipeline.dispose();
  }
});
