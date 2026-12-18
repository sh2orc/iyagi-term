import { expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";

it("작은 출력 4096개를 합친 뒤 xterm 완료를 기다리는 동안 원본 버퍼를 중복 보관하지 않는다", async () => {
  const writes: Uint8Array[] = [];
  let finish!: () => void;
  const terminal: PipelineTerminal = {
    write(bytes, callback) { writes.push(bytes); finish = callback!; },
    resize() {},
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", outputCoalesceMs: 16 });
  try {
    await pipeline.attach();
    const data = bytesToBase64(new Uint8Array(16).fill(65));
    const { pending, received } = pipeline as unknown as {
      pending: { bytes?: Uint8Array }[];
      received: Map<bigint, unknown>;
    };
    const buffered = vi.spyOn(received, "set");
    for (let seq = 1; seq <= 4096; seq++) {
      pipeline.handleOutput({
        session_id: "session", epoch: "epoch", seq: String(seq), kind: "output", data_b64: data, raw_len: 16,
      });
    }
    expect(writes).toHaveLength(1);
    expect(new TextDecoder().decode(writes[0])).toBe("A".repeat(65536));
    expect(pipeline.ackedThrough).toBe(0);
    expect(client.sessionAck).not.toHaveBeenCalled();
    expect(pending).toHaveLength(4096);
    expect(pending.reduce((sum, r) => sum + (r.bytes?.byteLength ?? 0), 0)).toBe(0);
    finish();
    expect(pipeline.ackedThrough).toBe(4096);
    // 순서대로 도착한 출력은 누락된 레코드를 기다리는 버퍼를 거칠 필요가 없다.
    expect(buffered.mock.calls.length).toBe(0);
  } finally {
    pipeline.dispose();
  }
});

it("지속 출력에서 대기열이 비기 전에도 렌더링을 마친 바이트를 놓는다", async () => {
  const size = 16 * 1024;
  const callbacks: Array<() => void> = [];
  const written: number[] = [];
  const terminal: PipelineTerminal = {
    write(bytes, callback) {
      for (let i = 0; i < bytes.length; i += size) written.push(bytes[i]);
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
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", outputCoalesceMs: 16 });
  try {
    await pipeline.attach();
    // 64 KiB 쓰기마다 다음 묶음과 한 레코드를 남겨 큐가 계속 차 있는 상태를 유지한다.
    for (let seq = 1; seq <= 261; seq++) {
      pipeline.handleOutput({
        session_id: "session", epoch: "epoch", seq: String(seq), kind: "output",
        data_b64: bytesToBase64(new Uint8Array(size).fill(seq)), raw_len: size,
      });
      if (seq >= 9 && (seq - 9) % 4 === 0) callbacks.shift()!();
    }
    expect(pipeline.ackedThrough).toBe(256);
    const { pending } = pipeline as unknown as { pending: { consumed: boolean; bytes?: Uint8Array }[] };
    const retained = pending.reduce((sum, r) => sum + (r.consumed ? r.bytes?.byteLength ?? 0 : 0), 0);
    while (callbacks.length) callbacks.shift()!();
    expect(pipeline.ackedThrough).toBe(261);
    expect(written).toEqual(Array.from({ length: 261 }, (_, i) => (i + 1) % 256));
    expect(retained).toBe(0);
  } finally {
    pipeline.dispose();
  }
});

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
    callbacks.shift()!();
    expect(operations).toEqual(["A", "a".repeat(2400)]);
    // 2,400개 레코드를 쓴 한 번의 완료 콜백에서 진행 시각을 레코드마다 읽지 않는다.
    const clock = vi.spyOn(Date, "now");
    try {
      callbacks.shift()!();
      expect(clock.mock.calls.length).toBeLessThan(10);
    } finally {
      clock.mockRestore();
    }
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
