import { expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";
import { loadClearMark, saveClearMark } from "./clearMarks";
import { createMemorySnapshotStore } from "./replaySnapshot";
import type { AttachParams } from "../../generated/AttachParams";
import { maxSequence } from "./sequence";

it.each([
  ["9007199254740992", "9007199254740993"],
  ["9223372036854775806", "9223372036854775807"],
])("applies and acknowledges consecutive u64 output sequences %s and %s", async (first, last) => {
  vi.useFakeTimers();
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
    sessionAttach: async () => ({
      epoch: "epoch", replay_from_seq: first, last_seq: last, cols: 80, rows: 24,
    }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" });
  try {
    await pipeline.attach();
    const event = (seq: string, data_b64: string) => ({
      session_id: "session", epoch: "epoch", seq, kind: "output" as const, data_b64, raw_len: 1,
    });
    pipeline.handleOutput(event(last, "Qg=="));
    pipeline.handleOutput(event(first, "QQ=="));
    while (callbacks.length) callbacks.shift()?.();
    expect(writes.join("")).toBe("AB");
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.sessionAck).toHaveBeenCalledWith(expect.objectContaining({ through_seq: last }));
  } finally {
    pipeline.dispose();
    vi.useRealTimers();
  }
});

it("retains large snapshot and clear sequences through storage and reconnect", async () => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  });
  const store = createMemorySnapshotStore();
  const snapshot = {
    sessionId: "session", seq: "9007199254740993", clearMark: "9007199254740992",
    cols: 80, rows: 24, data: "screen", terminalTitle: null, mcodeStatus: null, historyRebuilder: false, savedAt: 1,
  };
  const pending: Array<() => void> = [];
  const writes: string[] = [];
  const clear = vi.fn();
  const terminal: PipelineTerminal = {
    reset() {},
    resize() {},
    write(bytes, callback) {
      writes.push(new TextDecoder().decode(bytes));
      if (callback) pending.push(callback);
    },
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: vi.fn(async (_params: AttachParams) => ({
      epoch: "epoch", replay_from_seq: "9007199254740994", last_seq: "9007199254740994", cols: 80, rows: 24,
    })),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  try {
    await store.save(snapshot);
    expect(await store.load("session")).toEqual(snapshot);
    saveClearMark("session", "9007199254740993");
    expect(maxSequence("9007199254740992", loadClearMark("session")!)).toBe("9007199254740993");
    // A lagging view clears an older record before this session reconnects.
    saveClearMark("session", "9007199254740992");
    const pipeline = new SessionPipeline({
      client, terminal, sessionId: "session", viewId: "view", uuid: () => "id",
      clearAfterSeq: loadClearMark("session"), clearTerminal: clear,
    }, { onCleared: (seq) => saveClearMark("session", seq) });
    try {
      await pipeline.attach(false, await store.load("session"));
      expect(client.sessionAttach.mock.calls[0][0]).toMatchObject({ resume_from_seq: "9007199254740994" });
      while (pending.length) pending.shift()?.();
      expect(clear).toHaveBeenCalledTimes(1);
      pipeline.handleOutput({ session_id: "session", epoch: "epoch", seq: "9007199254740994", kind: "output", data_b64: "QQ==", raw_len: 1 });
      while (pending.length) pending.shift()?.();
      expect(writes).toEqual(["screen", "A"]);
      expect(pipeline.snapshotSeq).toBe("9007199254740994");
      pipeline.clearScreen();
      expect(loadClearMark("session")).toBe("9007199254740994");
    } finally {
      pipeline.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("falls back to journal replay when a snapshot is already at the protocol maximum", async () => {
  const terminal: PipelineTerminal = {
    write(_bytes, callback) { callback?.(); },
    resize() {},
    onData: () => ({ dispose() {} }),
  };
  const client = {
    sessionAttach: vi.fn(async (_params: AttachParams) => ({
      epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24,
    })),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", uuid: () => "id" });
  try {
    await pipeline.attach(false, { seq: "9223372036854775807", cols: 80, rows: 24, data: "screen" });
    expect(client.sessionAttach.mock.calls[0][0]).not.toHaveProperty("resume_from_seq");
    expect(pipeline.currentMode).toBe("live");
  } finally {
    pipeline.dispose();
  }
});
