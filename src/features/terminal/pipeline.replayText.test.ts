/**
 * 재생 출력 텍스트 콜백: live 출력은 onOutputText로, 재생 출력은 onReplayText로 간다.
 * 재생은 묶음 창 없이 즉시 적용되므로 재생 콜백은 handleOutput에서 동기적으로 불린다.
 */

import { describe, expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";
import type { PipelineClient } from "../daemon/client";
import type { AttachResult } from "../../generated/AttachResult";
import type { SessionOutput } from "../../generated/SessionOutput";
import { bytesToBase64 } from "../daemon/base64";

function fakeTerminal(): PipelineTerminal {
  return {
    reset: () => undefined,
    // xterm 계열 fake: 파싱 완료 콜백을 동기로 부른다.
    write: (_data: Uint8Array, callback?: () => void) => callback?.(),
    resize: () => undefined,
    onData: () => ({ dispose: () => undefined }),
  };
}

function attachResult(epoch: string, fromSeq: number, lastSeq: number): AttachResult {
  return { epoch, replay_from_seq: String(fromSeq), last_seq: String(lastSeq), cols: 80, rows: 24 };
}

/** lastSeq까지가 재생 대상 — 그 뒤 레코드가 live다. */
function fakeClient(epoch: string, fromSeq: number, lastSeq: number): PipelineClient {
  return {
    sessionAttach: async () => attachResult(epoch, fromSeq, lastSeq),
    sessionInput: async () => ({ input_id: "i", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "r", applied_seq: "0" }),
    sessionAck: () => undefined,
  };
}

function outputEvent(epoch: string, seq: number, text: string): SessionOutput {
  const bytes = new TextEncoder().encode(text);
  return {
    session_id: "s1",
    epoch,
    seq: String(seq),
    kind: "output",
    data_b64: bytesToBase64(bytes),
    raw_len: bytes.length,
  };
}

describe("SessionPipeline 재생 출력 텍스트", () => {
  it("재생 출력은 onReplayText로, live 출력은 onOutputText로 간다", async () => {
    const onOutputText = vi.fn();
    const onReplayText = vi.fn();
    const pipeline = new SessionPipeline({
      client: fakeClient("e1", 1, 1), sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
    }, { onOutputText, onReplayText });
    await pipeline.attach();
    pipeline.handleOutput(outputEvent("e1", 1, "replayed"));
    expect(onReplayText).toHaveBeenCalledWith("replayed");
    expect(onOutputText).not.toHaveBeenCalled();
    pipeline.handleOutput(outputEvent("e1", 2, "live"));
    await vi.waitFor(() => expect(onOutputText).toHaveBeenCalledWith("live"));
    expect(onReplayText).toHaveBeenCalledTimes(1);
    pipeline.dispose();
  });

  it("콜백이 없으면 재생 출력도 조용히 넘긴다", async () => {
    const pipeline = new SessionPipeline({
      client: fakeClient("e1", 1, 1), sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
    });
    await pipeline.attach();
    expect(() => pipeline.handleOutput(outputEvent("e1", 1, "replayed"))).not.toThrow();
    pipeline.dispose();
  });
});
