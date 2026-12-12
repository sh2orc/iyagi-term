import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("continues ordered output when an activity subscriber throws", async () => {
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
  const error = new Error("activity subscriber failed");
  const onLiveOutput = vi.fn().mockImplementationOnce(() => { throw error; });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const pipeline = new SessionPipeline(
    { client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" },
    { onLiveOutput },
  );
  const event = (seq: string, data_b64: string) => ({
    session_id: "session", epoch: "epoch", seq, kind: "output" as const, data_b64, raw_len: 1,
  });
  try {
    await pipeline.attach();
    expect(() => pipeline.handleOutput(event("1", "QQ=="))).not.toThrow();
    pipeline.handleOutput(event("2", "Qg=="));
    expect(writes.join("")).toBe("AB");
    expect(pipeline.ackedThrough).toBe(2);
    expect(onLiveOutput).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith("Terminal activity notification failed", error);
  } finally {
    pipeline.dispose();
    log.mockRestore();
  }
});
