import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("drains a large output backlog in order across a resize barrier", async () => {
  vi.useFakeTimers();
  const operations: string[] = [];
  const callbacks: Array<() => void> = [];
  const terminal: PipelineTerminal = {
    write(bytes, callback) {
      operations.push(new TextDecoder().decode(bytes));
      if (callback) callbacks.push(callback);
    },
    resize(cols, rows) { operations.push(`${cols}x${rows}`); },
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" });
  const output = (seq: number, data_b64: string) => ({
    session_id: "session", epoch: "epoch", seq: String(seq), kind: "output" as const, data_b64, raw_len: 1,
  });
  try {
    await pipeline.attach();
    pipeline.handleOutput(output(1, "QQ=="));
    for (let seq = 2; seq <= 2401; seq++) pipeline.handleOutput(output(seq, "YQ=="));
    pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: "2402", kind: "resize", data_b64: "", raw_len: 0, cols: 120, rows: 40 });
    for (let seq = 2403; seq <= 5002; seq++) pipeline.handleOutput(output(seq, "Yg=="));
    expect(operations).toEqual(["A"]);
    while (callbacks.length) callbacks.shift()?.();
    await vi.advanceTimersByTimeAsync(120);
    while (callbacks.length) callbacks.shift()?.();
    expect(operations).toEqual(["A", "a".repeat(2400), "120x40", "b".repeat(2600)]);
    expect(pipeline.ackedThrough).toBe(5002);
  } finally {
    pipeline.dispose();
    vi.useRealTimers();
  }
});
