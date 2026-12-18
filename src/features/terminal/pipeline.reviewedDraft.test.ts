import { expect, it } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";
import type { PipelineClient } from "../daemon/client";
import type { InputParams } from "../../generated/InputParams";
import type { SummaryDraftSendParams } from "../../generated/SummaryDraftSendParams";
import { base64ToBytes, bytesToBase64 } from "../daemon/base64";

const terminal = (): PipelineTerminal => ({
  reset: () => undefined,
  write: (_data: Uint8Array, callback?: () => void) => callback?.(),
  resize: () => undefined,
  onData: () => ({ dispose: () => undefined }),
});

const output = (seq: number, text: string) => {
  const bytes = new TextEncoder().encode(text);
  return { session_id: "s1", epoch: "e1", seq: String(seq), kind: "output" as const, data_b64: bytesToBase64(bytes), raw_len: bytes.length };
};

const text = (b64: string) => new TextDecoder().decode(base64ToBytes(b64));

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** Every RPC waits until the test answers it, so ordering is observable. */
function recordingClient(withDraft = true) {
  const log: string[] = [];
  const answers: Array<(fail?: unknown) => void> = [];
  const pending = <T>(entry: string, value: T) => new Promise<T>((resolve, reject) => {
    log.push(entry);
    answers.push((fail) => (fail === undefined ? resolve(value) : reject(fail)));
  });
  const client: PipelineClient = {
    sessionAttach: async () => ({ epoch: "e1", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: (params: InputParams) => pending(`input:${text(params.data_b64)}`, { input_id: params.input_id, accepted_bytes: 1 }),
    sessionResize: async () => ({ resize_id: "r", applied_seq: "0" }),
    sessionAck: () => undefined,
    ...(withDraft ? {
      summaryDraftSend: (params: SummaryDraftSendParams) =>
        pending(`draft:${text(params.data_b64)}@${params.expected_output_seq}`, {
          input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length,
        }),
    } : {}),
  };
  const answer = async (fail?: unknown) => { answers.shift()!(fail); await settle(); };
  return { client, log, answer };
}

async function livePipeline(client: PipelineClient): Promise<SessionPipeline> {
  let n = 0;
  const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal: terminal(), uuid: () => `id-${++n}` });
  await pipeline.attach();
  pipeline.handleOutput(output(1, "$ "));
  await settle();
  return pipeline;
}

it("sends a reviewed draft after earlier input and ahead of input typed meanwhile", async () => {
  const { client, log, answer } = recordingClient();
  const pipeline = await livePipeline(client);
  try {
    expect(pipeline.sendInput("a")).toBe(true);
    await settle();
    // Reviewed at seq 5, but this view has shown only seq 1: never vouch for more.
    const draft = pipeline.sendReviewedDraft("ls\r", "5", () => true);
    expect(pipeline.sendInput("b")).toBe(true);
    await settle();
    expect(log).toEqual(["input:a"]);
    await answer();
    expect(log).toEqual(["input:a", "draft:ls\r@1"]);
    await answer();
    expect(await draft).toBe(true);
    expect(log).toEqual(["input:a", "draft:ls\r@1", "input:b"]);
    await answer();
  } finally {
    pipeline.dispose();
  }
});

it.each([
  "queued-only", "unknown", "partial", "wrong input ID", "missing byte count", "invalid queued flag",
  "bridge deadline", "legacy bridge deadline", "unstructured bridge failure",
  "queued after ownership change", "unknown after ownership change",
  "connection closed during rpc", "daemon connection closed",
] as const)("blocks reviewed drafts after an unconfirmed input (%s) until a later write is confirmed", async outcome => {
  const { client, log, answer } = recordingClient();
  const previous = outcome === "partial" ? "한" : "a";
  const input = client.sessionInput;
  client.sessionInput = async params => {
    const result = await input(params);
    if (text(params.data_b64) !== previous) return result;
    // Malformed IPC replies can violate the generated InputResult contract.
    if (outcome === "missing byte count") return { input_id: result.input_id } as typeof result;
    if (outcome === "invalid queued flag") return { ...result, queued: "true" } as unknown as typeof result;
    if (outcome === "wrong input ID") return { ...result, input_id: "other", queued: false };
    if (outcome === "partial") return { ...result, queued: false, accepted_bytes: 1 };
    return { ...result, queued: true, accepted_bytes: 0 };
  };
  const pipeline = await livePipeline(client);
  try {
    pipeline.sendInput(previous);
    await settle();
    const draft = pipeline.sendReviewedDraft("ls\r", "1", () => true);
    if (outcome === "queued after ownership change" || outcome === "unknown after ownership change") {
      pipeline.setReadOnly(true);
      pipeline.setReadOnly(false);
    }
    if (outcome === "connection closed during rpc" || outcome === "daemon connection closed") {
      await answer({ code: "DAEMON_UNAVAILABLE", message: outcome });
      await pipeline.attach();
      pipeline.handleOutput(output(1, "$ "));
      await settle();
    } else if (outcome === "bridge deadline") {
      await answer({ code: "BUSY", message: "deadline elapsed", details: { reason_code: "rpc_deadline" } });
    } else if (outcome === "legacy bridge deadline") {
      await answer({ code: "BUSY", message: "rpc timed out" });
    } else if (outcome === "unstructured bridge failure") {
      await answer(new Error("IPC response lost"));
    } else {
      await answer(outcome === "unknown" || outcome === "unknown after ownership change"
        ? { code: "INPUT_OUTCOME_UNKNOWN", message: "previous write outcome unknown" } : undefined);
    }
    expect(log).toEqual([`input:${previous}`]);
    expect(await draft).toBe(false);
    const retry = pipeline.sendReviewedDraft("ls\r", "1", () => true);
    await settle();
    expect(log).toEqual([`input:${previous}`]);
    expect(await retry).toBe(false);
    expect(pipeline.sendInput("\x15")).toBe(true);
    await settle();
    await answer();
    const fresh = pipeline.sendReviewedDraft("pwd\r", "1", () => true);
    await settle();
    expect(log).toEqual([`input:${previous}`, "input:\x15", "draft:pwd\r@1"]);
    await answer();
    expect(await fresh).toBe(true);
  } finally {
    pipeline.dispose();
  }
});

it("keeps the reviewed output bound while a draft waits behind earlier input", async () => {
  const { client, log, answer } = recordingClient();
  const refusal = { code: "INVALID_STATE", details: { reason_code: "OUTPUT_CHANGED" } };
  client.summaryDraftSend = async (params) => {
    log.push(`draft@${params.expected_output_seq}`);
    if (BigInt(params.expected_output_seq) < 2n) throw refusal;
    return { input_id: params.input_id, accepted_bytes: base64ToBytes(params.data_b64).length };
  };
  const pipeline = await livePipeline(client);
  try {
    pipeline.sendInput("a");
    await settle();
    // The summary already covers seq 2, but only seq 1 is visible at submission.
    expect(pipeline.ackedThrough).toBe(1);
    const draft = pipeline.sendReviewedDraft("ls\r", "2", () => true).catch(error => error);
    pipeline.handleOutput(output(2, "new prompt"));
    await settle();
    expect(pipeline.ackedThrough).toBe(2);
    expect(log).toEqual(["input:a"]);
    await answer();
    expect(await draft).toBe(refusal);
    expect(log).toEqual(["input:a", "draft@1"]);
  } finally {
    pipeline.dispose();
  }
});

it("sends nothing when the review went stale, the view lost control, or earlier input failed", async () => {
  const { client, log, answer } = recordingClient();
  const pipeline = await livePipeline(client);
  try {
    expect(await pipeline.sendReviewedDraft("ls\r", "1", () => false)).toBe(false);
    pipeline.setReadOnly(true);
    expect(await pipeline.sendReviewedDraft("ls\r", "1", () => true)).toBe(false);
    pipeline.setReadOnly(false);
    expect(log).toEqual([]);

    pipeline.sendInput("a");
    await settle();
    const draft = pipeline.sendReviewedDraft("ls\r", "1", () => true);
    await answer({ code: "INVALID_STATE", message: "session is not running", retryable: false });
    expect(await draft).toBe(false);
    expect(log).toEqual(["input:a"]);
  } finally {
    pipeline.dispose();
  }
});

it("passes the daemon's refusal through and keeps later input flowing", async () => {
  const { client, log, answer } = recordingClient();
  const pipeline = await livePipeline(client);
  try {
    const draft = pipeline.sendReviewedDraft("ls\r", "1", () => true);
    await settle();
    const refusal = { code: "INVALID_STATE", message: "changed", retryable: false, details: { reason_code: "OUTPUT_CHANGED" } };
    const rejected = expect(draft).rejects.toBe(refusal);
    await answer(refusal);
    await rejected;
    pipeline.sendInput("x");
    await settle();
    expect(log).toEqual(["draft:ls\r@1", "input:x"]);
    await answer();
  } finally {
    pipeline.dispose();
  }
});

it("refuses without falling back to session.input when the client has no guarded method", async () => {
  const { client, log } = recordingClient(false);
  const pipeline = await livePipeline(client);
  try {
    await expect(pipeline.sendReviewedDraft("ls\r", "1", () => true)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(log).toEqual([]);
  } finally {
    pipeline.dispose();
  }
});
