import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("does not strand resize and output when the system clock moves backwards", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const order: string[] = [];
  const terminal: PipelineTerminal = {
    write(bytes, callback) { order.push(new TextDecoder().decode(bytes)); callback?.(); },
    resize(cols, rows) { order.push(`${cols}x${rows}`); },
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" });
  const resize = (seq: string, cols: number) => ({
    session_id: "session", epoch: "epoch", seq, kind: "resize" as const, data_b64: "", raw_len: 0, cols, rows: 30,
  });
  try {
    await pipeline.attach();
    pipeline.handleOutput(resize("1", 90));
    vi.advanceTimersByTime(10);
    pipeline.handleOutput(resize("2", 100));
    pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: "3", kind: "output", data_b64: "QQ==", raw_len: 1 });
    expect(order).toEqual(["90x30"]);
    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(150);
    expect(order).toEqual(["90x30", "100x30", "A"]);
    expect(pipeline.ackedThrough).toBe(3);
  } finally {
    pipeline.dispose();
    vi.useRealTimers();
  }
});
