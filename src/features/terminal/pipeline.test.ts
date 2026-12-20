/**
 * 재생 막힘 회복 결함 수정의 회귀 검증:
 *  1) attach RPC 상한 — 응답을 잃은 attach가 "기록 재생 중…"에 영원히 묶여
 *     있지 않게 한다(ATTACH_TIMEOUT_MS 뒤 실패, 재시도 가능, 늦은 응답 무시).
 *  2) 막힘 와치독 반복 — 알린 뒤에도 점검을 잇는다. 회복이 조용히 실패해도
 *     (재시도가 이미 걸린 attach에 묶이면) 계속 알린다.
 *  3) 터미널 초기화 지연 — reset을 attach 응답 직후가 아니라 첫 재생 기록·
 *     스냅샷 조각 쓰기 직전에 내려 attach 응답과 첫 바이트 사이의 빈 화면
 *     틈을 없앤다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionPipeline, type PipelineTerminal } from "./pipeline";
import type { PipelineClient } from "../daemon/client";
import type { AttachResult } from "../../generated/AttachResult";
import type { SessionOutput } from "../../generated/SessionOutput";
import { bytesToBase64 } from "../daemon/base64";

/** pipeline.ts의 상수와 같은 값 — 경계(±1ms) 판정에 쓴다. */
const ATTACH_TIMEOUT_MS = 15000;
const REPLAY_STALL_MS = 15000;
const REPLAY_STALL_CHECK_MS = 5000;
const REPLAY_DEADLINE_MS = 120000;

interface RecordingTerminal extends PipelineTerminal {
  writes: Uint8Array[];
  /** reset·write·resize 호출 순서(초기화 시점 검증용). */
  calls: string[];
}

function fakeTerminal(): RecordingTerminal {
  const writes: Uint8Array[] = [];
  const calls: string[] = [];
  return {
    writes,
    calls,
    reset: () => calls.push("reset"),
    write: (data: Uint8Array, callback?: () => void) => {
      calls.push(`write:${new TextDecoder().decode(data)}`);
      writes.push(data);
      callback?.(); // xterm 계열 fake: 파싱 완료 콜백을 동기로 부른다.
    },
    resize: (cols: number, rows: number) => calls.push(`resize:${cols}x${rows}`),
    onData: () => ({ dispose: () => undefined }),
  };
}

function attachResult(epoch: string, fromSeq: number, lastSeq: number): AttachResult {
  return { epoch, replay_from_seq: String(fromSeq), last_seq: String(lastSeq), cols: 80, rows: 24 };
}

/** lastSeq를 주지 않으면 빈 저널(from 앞에 적용할 기록이 없다). */
function fakeClient(epoch: string, fromSeq = 1, lastSeq = fromSeq - 1): PipelineClient {
  return {
    sessionAttach: async () => attachResult(epoch, fromSeq, lastSeq),
    sessionInput: async params => ({ input_id: params.input_id, accepted_bytes: atob(params.data_b64).length }),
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

it("종료 후 늦게 도착한 출력은 화면에 적용하되 활동 표시를 되살리지 않는다", async () => {
  const terminal = fakeTerminal();
  const onLiveOutput = vi.fn();
  const pipeline = new SessionPipeline({
    client: fakeClient("e1"), sessionId: "s1", viewId: "v1", terminal, uuid: () => "u",
  }, { onLiveOutput });
  await pipeline.attach();
  pipeline.handleOutput(outputEvent("e1", 1, "before"));
  expect(onLiveOutput).toHaveBeenCalledTimes(1);
  pipeline.markExited();
  pipeline.handleOutput(outputEvent("e1", 2, "after"));
  expect(onLiveOutput).toHaveBeenCalledTimes(1);
  expect(terminal.writes.map(bytes => new TextDecoder().decode(bytes))).toEqual(["before", "after"]);
  pipeline.dispose();
});

it("read-only recovery rejects input until control is explicitly restored", async () => {
  const send = vi.fn(async () => ({ input_id: "i", accepted_bytes: 1 }));
  const pipeline = new SessionPipeline({
    client: { ...fakeClient("e1"), sessionInput: send },
    sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  });
  pipeline.setReadOnly(true);
  await pipeline.attach(false, null, { access: "reader" });
  expect(pipeline.sendInput("a")).toBe(false);
  expect(await pipeline.sendLargeInput("paste")).toBe(false);
  expect(send).not.toHaveBeenCalled();
  pipeline.setReadOnly(false);
  expect(await pipeline.sendLargeInput("x")).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  pipeline.dispose();
});

it("ignores a late replay request but retains a new epoch request arriving before its attach reply", async () => {
  let finish!: (reply: AttachResult) => void;
  let calls = 0;
  const client = {
    ...fakeClient("old"),
    sessionAttach: () => ++calls === 1 ? Promise.resolve(attachResult("old", 1, 0))
      : new Promise<AttachResult>((resolve) => { finish = resolve; }),
  };
  const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u" });
  try {
    await pipeline.attach();
    const attach = pipeline.attach(true);
    const old = vi.fn();
    const current = vi.fn();
    pipeline.whenReplayRequired("old", old);
    pipeline.whenReplayRequired("new", current);
    expect(old).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
    finish(attachResult("new", 1, 0));
    await attach;
    await Promise.resolve();
    expect(old).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
    pipeline.whenReplayRequired("old", old);
    expect(old).not.toHaveBeenCalled();
  } finally {
    pipeline.dispose();
  }
});

it("재연결 요청이 거절돼도 기존 연결에서 대기 중 받은 출력과 후속 출력을 한 번씩 이어 쓴다", async () => {
  const terminal = fakeTerminal();
  const client = fakeClient("old");
  const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal, uuid: () => "u" });
  try {
    await pipeline.attach();
    pipeline.handleOutput(outputEvent("old", 1, "A"));
    client.sessionAttach = async () => { throw new Error("attach rejected"); };
    const pending = pipeline.attach(true);
    pipeline.handleOutput(outputEvent("other", 2, "X"));
    pipeline.handleOutput(outputEvent("old", 2, "B"));
    pipeline.handleOutput(outputEvent("old", 2, "B"));
    await expect(pending).rejects.toThrow("attach rejected");
    pipeline.handleOutput(outputEvent("old", 3, "C"));
    expect(terminal.writes.map(bytes => new TextDecoder().decode(bytes)).join("")).toBe("ABC");
    expect(pipeline.ackedThrough).toBe(3);
    expect(terminal.calls).not.toContain("reset");
  } finally {
    pipeline.dispose();
  }
});

it("rejects a new attach after disposal even while the old attach is pending", async () => {
  let reply!: (result: AttachResult) => void;
  const sessionAttach = vi.fn(() => new Promise<AttachResult>((resolve) => { reply = resolve; }));
  const onModeChange = vi.fn();
  const pipeline = new SessionPipeline({
    client: { ...fakeClient("old"), sessionAttach },
    sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  }, { onModeChange });
  const pending = pipeline.attach();
  pipeline.dispose();

  await expect(pipeline.attach()).rejects.toThrow("pipeline disposed");
  expect(sessionAttach).toHaveBeenCalledTimes(1);

  const replacement = new SessionPipeline({
    client: fakeClient("new"), sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  });
  try {
    await replacement.attach();
    reply(attachResult("old", 1, 0));
    await pending;
    expect(onModeChange).not.toHaveBeenCalled();
    expect(replacement.currentEpoch).toBe("new");
    expect(replacement.currentMode).toBe("live");
  } finally {
    replacement.dispose();
  }
});

it("waits for submitted draft acceptance and reports discarded input", async () => {
  let finish!: (result: { input_id: string; accepted_bytes: number }) => void;
  const send = vi.fn(() => new Promise<{ input_id: string; accepted_bytes: number }>((resolve) => { finish = resolve; }));
  const pipeline = new SessionPipeline({
    client: { ...fakeClient("e1"), sessionInput: send },
    sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  });
  await pipeline.attach();
  let settled = false;
  const pending = pipeline.sendLargeInput("draft\r", { waitForAcceptance: true }).then((result) => { settled = true; return result; });
  await Promise.resolve();
  expect(settled).toBe(false);
  finish({ input_id: "u", accepted_bytes: 6 });
  expect(await pending).toBe(true);
  const interrupted = pipeline.sendLargeInput("other\r", { waitForAcceptance: true });
  pipeline.setReadOnly(true);
  finish({ input_id: "u", accepted_bytes: 6 });
  expect(await interrupted).toBe(false);
  pipeline.dispose();
});

it("rechecks a reviewed draft after earlier queued input finishes", async () => {
  let finish!: (result: { input_id: string; accepted_bytes: number }) => void;
  const send = vi.fn(() => new Promise<{ input_id: string; accepted_bytes: number }>((resolve) => { finish = resolve; }));
  const pipeline = new SessionPipeline({
    client: { ...fakeClient("e1"), sessionInput: send },
    sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  });
  await pipeline.attach();
  pipeline.sendInput("first");
  let fresh = true;
  const pending = pipeline.sendLargeInput("draft\r", { waitForAcceptance: true, beforeEnqueue: () => fresh });
  fresh = false;
  finish({ input_id: "u", accepted_bytes: 5 });
  expect(await pending).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await pipeline.sendLargeInput("a".repeat(4097), { beforeEnqueue: () => true })).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  pipeline.dispose();
});

it("discards queued input when ownership is lost while a send is in flight", async () => {
  let finishFirst: (() => void) | undefined;
  const sent: string[] = [];
  const send: PipelineClient["sessionInput"] = async (params) => {
    sent.push(params.data_b64);
    if (sent.length === 1) await new Promise<void>((resolve) => { finishFirst = resolve; });
    return { input_id: params.input_id, accepted_bytes: 1 };
  };
  const ownershipLost = vi.fn();
  const pipeline = new SessionPipeline({
    client: { ...fakeClient("e1"), sessionInput: send },
    sessionId: "s1", viewId: "v1", terminal: fakeTerminal(), uuid: () => "u",
  }, { onInputOwnershipLost: ownershipLost });
  await pipeline.attach();
  expect(pipeline.sendInput("first")).toBe(true);
  expect(pipeline.sendInput("queued")).toBe(true);
  pipeline.setReadOnly(true);
  finishFirst?.();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  expect(sent).toHaveLength(1);
  expect(ownershipLost).toHaveBeenCalledTimes(1);
  pipeline.setReadOnly(false);
  expect(await pipeline.sendLargeInput("after control")).toBe(true);
  expect(sent).toHaveLength(2);
  pipeline.dispose();
});

describe("SessionPipeline attach RPC 상한", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("응답을 잃은 attach는 상한 뒤 실패하고, 이어서 다시 attach할 수 있다", async () => {
    // 첫 attach는 응답이 사라진다(재시작 직후 브리지 등) — resolve를 쥐고 놓지 않는다.
    const held: { resolve: ((result: AttachResult) => void) | null } = { resolve: null };
    let nextAttach: () => Promise<AttachResult> = () =>
      new Promise<AttachResult>((resolve) => {
        held.resolve = resolve;
      });
    const client: PipelineClient = {
      ...fakeClient("e1"),
      sessionAttach: () => nextAttach(),
    };
    const pipeline = new SessionPipeline({
      client,
      sessionId: "s1",
      viewId: "v1",
      terminal: fakeTerminal(),
      uuid: () => "u",
    });

    const first = pipeline.attach();
    expect(pipeline.isAttachPending).toBe(true);
    const outcome = expect(first).rejects.toThrow("session attach timed out");
    vi.advanceTimersByTime(ATTACH_TIMEOUT_MS);
    await outcome;
    // 상한 걸림 → finally가 attachRun을 비워 다음 재시도가 가능하다.
    expect(pipeline.isAttachPending).toBe(false);

    // 타임아웃이 이미 이긴 뒤 늦게 도착한 응답은 무시된다 — 끝난 attach가 되살아나지 않는다.
    held.resolve?.(attachResult("e-late", 1, 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.currentMode).toBe("detached");
    expect(pipeline.currentEpoch).toBeNull();

    // attachRun이 비웠으므로 다시 붙을 수 있다 — 정상 응답이면 live가 된다.
    nextAttach = async () => attachResult("e2", 1, 0);
    await pipeline.attach();
    expect(pipeline.currentEpoch).toBe("e2");
    expect(pipeline.currentMode).toBe("live");
    expect(pipeline.isAttachPending).toBe(false);
  });

  it("정상 응답은 상한보다 빨라 항상 이긴다 — 상한 뒤에도 아무 일도 일어나지 않는다", async () => {
    const pipeline = new SessionPipeline({
      client: fakeClient("e1"),
      sessionId: "s1",
      viewId: "v1",
      terminal: fakeTerminal(),
      uuid: () => "u",
    });
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");
    await vi.advanceTimersByTimeAsync(ATTACH_TIMEOUT_MS + REPLAY_STALL_CHECK_MS);
    expect(pipeline.currentMode).toBe("live");
  });
});

describe("SessionPipeline 재생 막힘 와치독", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("알림 뒤에도 점검을 잇는다 — 회복이 조용히 실패해도 다시 알리고, 진행이 오면 멈춘다", async () => {
    const stalls = vi.fn();
    const epoch = "e1";
    // 레코드 1..3을 재생해야 하는 저널 — 기록을 주지 않으면 재생이 막혀 있다.
    const pipeline = new SessionPipeline(
      {
        client: fakeClient(epoch, 1, 3),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onReplayStalled: stalls },
    );
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");

    // REPLAY_STALL_MS(15s) 경과 — 첫 알림.
    vi.advanceTimersByTime(REPLAY_STALL_MS);
    expect(stalls).toHaveBeenCalledTimes(1);

    // 여기서 회복(재attach)이 일어나지 않거나 이미 걸린 attach에 묶여 아무
    // 일도 하지 않아도, 점검 간격(5s)마다 다시 알린다.
    vi.advanceTimersByTime(REPLAY_STALL_CHECK_MS);
    expect(stalls).toHaveBeenCalledTimes(2);

    // 레코드를 끝까지 먹인다 — 재생이 끝나 live로 나가면 점검도 멈춘다.
    for (let seq = 1; seq <= 3; seq += 1) {
      pipeline.handleOutput(outputEvent(epoch, seq, `r${seq}`));
    }
    expect(pipeline.currentMode).toBe("live");
    vi.advanceTimersByTime(3 * REPLAY_STALL_MS);
    expect(stalls).toHaveBeenCalledTimes(2);
  });
});

describe("SessionPipeline 재생 기한", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("진행이 있어도 기한을 넘기면 기한 콜백이 발동하고, 실패로 치운 뒤에는 더 알리지 않는다", async () => {
    const epoch = "e1";
    const stalls = vi.fn();
    let pipeline!: SessionPipeline;
    // 실패 전환(컨트롤러의 failReplayDeadline)이 하는 일 — 붙어 있던 pipeline을 치운다.
    const deadlines = vi.fn(() => pipeline.dispose());
    // 끝이 먼 저널 — 기록이 계속 consum되어도 기한 안에 끝나지 않는다.
    pipeline = new SessionPipeline(
      {
        client: fakeClient(epoch, 1, 1_000_000),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onReplayStalled: stalls, onReplayDeadlineExceeded: deadlines },
    );
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");

    // 점검 간격(5s)마다 기록 하나 — 진행은 이어지므로 막힘 판정(15s 무진행)에 걸리지 않는다.
    const untilDeadline = REPLAY_DEADLINE_MS / REPLAY_STALL_CHECK_MS - 1;
    for (let seq = 1; seq <= untilDeadline; seq += 1) {
      pipeline.handleOutput(outputEvent(epoch, seq, `r${seq}`));
      vi.advanceTimersByTime(REPLAY_STALL_CHECK_MS);
    }
    expect(pipeline.currentMode).toBe("replay");
    expect(deadlines).not.toHaveBeenCalled();
    expect(stalls).not.toHaveBeenCalled();

    // 기한(120s)을 넘긴다 — 진행이 있었어도 재생이 끝나지 않았으면 실패로 전환한다.
    pipeline.handleOutput(outputEvent(epoch, untilDeadline + 1, "last"));
    vi.advanceTimersByTime(REPLAY_STALL_CHECK_MS);
    expect(deadlines).toHaveBeenCalledTimes(1);
    expect(stalls).not.toHaveBeenCalled();

    // 실패로 치운 뒤에는 더 알리지 않는다 — 실패 오버레이가 조용히 되살아나지 않게.
    vi.advanceTimersByTime(3 * REPLAY_DEADLINE_MS);
    expect(deadlines).toHaveBeenCalledTimes(1);
    expect(stalls).not.toHaveBeenCalled();
  });

  it("기한과 막힘이 같은 틱에 걸리면 기한만 알린다 — 실패로 끝낸 pane을 재접속 경로가 되살리지 않는다", async () => {
    const epoch = "e1";
    const stalls = vi.fn();
    const deadlines = vi.fn();
    // 레코드 1..3을 줘야 하는 저널인데 아무것도 주지 않는다 — 진행이 없다.
    const pipeline = new SessionPipeline(
      {
        client: fakeClient(epoch, 1, 3),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onReplayStalled: stalls, onReplayDeadlineExceeded: deadlines },
    );
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");

    // 기한 직전까지는 막힘 알림만 반복된다(진행이 없으므로 15초부터).
    vi.advanceTimersByTime(REPLAY_DEADLINE_MS - REPLAY_STALL_CHECK_MS);
    expect(deadlines).not.toHaveBeenCalled();
    const stallsBefore = stalls.mock.calls.length;
    expect(stallsBefore).toBeGreaterThan(0);

    // 기한을 넘긴 틱에는 기한만 알린다.
    vi.advanceTimersByTime(REPLAY_STALL_CHECK_MS);
    expect(deadlines).toHaveBeenCalledTimes(1);
    expect(stalls.mock.calls.length).toBe(stallsBefore);
    pipeline.dispose();
  });

  it("기한 전에 재생이 끝나면 기한 콜백 없이 live로 넘어간다", async () => {
    const epoch = "e1";
    const stalls = vi.fn();
    const deadlines = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: fakeClient(epoch, 1, 3),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onReplayStalled: stalls, onReplayDeadlineExceeded: deadlines },
    );
    await pipeline.attach();
    for (let seq = 1; seq <= 3; seq += 1) pipeline.handleOutput(outputEvent(epoch, seq, `r${seq}`));
    expect(pipeline.currentMode).toBe("live");
    vi.advanceTimersByTime(3 * REPLAY_DEADLINE_MS);
    expect(deadlines).not.toHaveBeenCalled();
    expect(stalls).not.toHaveBeenCalled();
    pipeline.dispose();
  });

  it("앱이 잠든 시간은 기한에 넣지 않는다 — 깨어난 직후 첫 틱이 정상 재생을 실패로 끝내지 않는다", async () => {
    const epoch = "e1";
    const stalls = vi.fn();
    const deadlines = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: fakeClient(epoch, 1, 1_000_000),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onReplayStalled: stalls, onReplayDeadlineExceeded: deadlines },
    );
    await pipeline.attach();
    // 시계만 10분 뒤로 — 타이머는 돌지 않는다(앱이 잠든 상태).
    vi.setSystemTime(Date.now() + 10 * 60_000);
    // 깨어나자마자 재생이 이어진다.
    pipeline.handleOutput(outputEvent(epoch, 1, "r1"));
    vi.advanceTimersByTime(REPLAY_STALL_CHECK_MS);
    expect(deadlines).not.toHaveBeenCalled();
    expect(stalls).not.toHaveBeenCalled();
    pipeline.dispose();
  });
});

describe("SessionPipeline 터미널 초기화 지연(reset)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resetTerminal 초기화는 attach 응답이 아니라 첫 기록 쓰기 직전에 내린다", async () => {
    const terminal = fakeTerminal();
    const epoch = "e1";
    const pipeline = new SessionPipeline({
      client: fakeClient(epoch, 1, 2),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
    });
    await pipeline.attach(true);
    // attach 응답 직후에는 아직 초기화하지 않는다 — 첫 바이트가 올 때까지
    // 빈 화면이 드러나지 않게.
    expect(terminal.calls).toEqual([]);

    pipeline.handleOutput(outputEvent(epoch, 1, "hello"));
    // reset이 첫 write보다 먼저, 정확히 한 번.
    expect(terminal.calls).toEqual(["reset", "write:hello"]);

    // 이어지는 기록에는 다시 초기화하지 않는다.
    pipeline.handleOutput(outputEvent(epoch, 2, "!"));
    expect(terminal.calls).toEqual(["reset", "write:hello", "write:!"]);
    expect(pipeline.currentMode).toBe("live");
  });

  it("스냅샷 복원에서는 격자 맞춤 뒤, 첫 조각 쓰기 직전에 초기화한다(resize → reset → write)", async () => {
    const terminal = fakeTerminal();
    const snapshot = { seq: 3, cols: 100, rows: 30, data: "SNAP" };
    const epoch = "e1";
    // 데몬이 스냅샷 바로 다음(seq 4)부터 재생한다고 받아들였다.
    const pipeline = new SessionPipeline({
      client: fakeClient(epoch, 4, 4),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
    });
    await pipeline.attach(false, snapshot);
    expect(pipeline.currentMode).toBe("replay"); // 스냅샷 뒤 남은 기록(seq 4) 대기
    expect(terminal.calls).toEqual(["resize:100x30", "reset", "write:SNAP"]);

    pipeline.handleOutput(outputEvent(epoch, 4, "tail"));
    expect(terminal.calls).toEqual(["resize:100x30", "reset", "write:SNAP", "write:tail"]);
    expect(pipeline.currentMode).toBe("live");
  });

  it("빈 저널 재생에서는 초기화를 소비하지 않는다 — 지난 화면은 같은 세션의 마지막 상태다", async () => {
    const terminal = fakeTerminal();
    const pipeline = new SessionPipeline({
      client: fakeClient("e1", 1, 0),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
    });
    await pipeline.attach(true);
    // 적용할 기록이 없으면 reset을 내리지 않는다(의도된 동작) — 이 화면은
    // 이미 같은 세션이 그려 놓은 것이다.
    expect(pipeline.currentMode).toBe("live");
    expect(terminal.calls).toEqual([]);
  });
});

describe("SessionPipeline 재생 중 크기 맞춤", () => {
  it("재생이 끝나기 전에도 최신 fit을 곧바로 데몬에 보낸다 — 크기 기록이 저널 꼬리에 실린다", async () => {
    const resizes: Array<{ cols: number; rows: number }> = [];
    const client: PipelineClient = {
      ...fakeClient("e1", 1, 2), // 기록 두 개가 아직 오지 않은 재생
      sessionResize: async (params) => {
        resizes.push({ cols: params.cols, rows: params.rows });
        // applied_seq가 재생 꼬리(2)를 가리킨다 — 데몬이 크기 기록을 저널에
        // 실었다는 뜻이므로 파이프라인은 로컬 격자 정렬을 하지 않는다.
        return { resize_id: "r", applied_seq: "2" };
      },
    };
    const terminal = fakeTerminal();
    const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal, uuid: () => "u" });
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    pipeline.requestResize(132, 40);
    await Promise.resolve();
    expect(resizes).toEqual([{ cols: 132, rows: 40 }]);
    // xterm 격자는 저널의 크기 기록을 따른다 — RPC만으로는 바꾸지 않는다.
    expect(terminal.calls).not.toContain("resize:132x40");
  });

  it("끝난 세션은 재생이 끝난 뒤 로컬로만 맞춘다(PTY가 없다)", async () => {
    const resizes: number[] = [];
    const client: PipelineClient = {
      ...fakeClient("e1", 1, 1),
      sessionAttach: async () => ({ ...attachResult("e1", 1, 1), exited: true }) as AttachResult,
      sessionResize: async () => {
        resizes.push(1);
        return { resize_id: "r", applied_seq: "0" };
      },
    };
    const terminal = fakeTerminal();
    const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal, uuid: () => "u" });
    await pipeline.attach();
    pipeline.requestResize(132, 40);
    await Promise.resolve();
    expect(resizes).toEqual([]);
    expect(terminal.calls).not.toContain("resize:132x40");
    pipeline.handleOutput(outputEvent("e1", 1, "bye"));
    expect(pipeline.currentMode).toBe("exited");
    expect(terminal.calls).toContain("resize:132x40");
    expect(resizes).toEqual([]);
  });
});

describe("SessionPipeline 크기 기록이 생략된 resize", () => {
  it("데몬이 이미 그 크기라 기록을 쓰지 않으면 xterm 격자를 직접 맞춘다", async () => {
    const client: PipelineClient = {
      ...fakeClient("e1"),
      // applied_seq가 이미 소비한 기록(빈 저널의 0)을 가리킨다 = 새 기록 없음.
      sessionResize: async () => ({ resize_id: "r", applied_seq: "0" }),
    };
    const terminal = fakeTerminal();
    const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal, uuid: () => "u" });
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");
    pipeline.requestResize(100, 40);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(terminal.calls).toContain("resize:100x40");
  });
});

describe("SessionPipeline 프레임 붙잡기(커서 숨김으로 끝난 묶음)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function livePipeline(terminal: RecordingTerminal): SessionPipeline {
    return new SessionPipeline({
      client: fakeClient("e1"),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
      outputCoalesceMs: 16,
    });
  }

  it.each([
    ["일반", "hello world\n".repeat(1280)],
    ["ANSI 색상", "\x1b[32mhello\x1b[0m\n".repeat(1024)],
  ])("%s 로그 60 KiB의 프레임 판정은 레코드 경계만 JS에서 읽는다", async (_, chunk) => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    try {
      for (let seq = 1; seq <= 4; seq++) pipeline.handleOutput(outputEvent("e1", seq, chunk));
      let reads = 0;
      const records = pipeline["pending"];
      const buffers = records.map(record => record.bytes!);
      // 네이티브 검색과 JS의 개별 바이트 접근을 구분한다.
      records.forEach((record, index) => {
        record.bytes = new Proxy(buffers[index], {
          get(target, key) {
            if (typeof key === "string" && /^\d+$/.test(key)) reads++;
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      expect(pipeline["pendingFrameOpen"]()).toBe(false);
      expect(reads).toBeLessThanOrEqual(4 * 5);
      records.forEach((record, index) => { record.bytes = buffers[index]; });
      await vi.advanceTimersByTimeAsync(16);
      expect(terminal.writes.map(bytes => new TextDecoder().decode(bytes))).toEqual([chunk.repeat(4)]);
    } finally {
      pipeline.dispose();
    }
  });

  it("출력 4096건의 끝에 커서 숨김이 있으면 대기 중 앞선 레코드를 다시 순회하지 않는다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    try {
      const line = "hello world\n";
      for (let seq = 1; seq < 4096; seq++) pipeline.handleOutput(outputEvent("e1", seq, line));
      pipeline.handleOutput(outputEvent("e1", 4096, "\x1b[?25l"));
      const pending = pipeline["pending"];
      let reads = 0;
      pipeline["pending"] = new Proxy(pending, {
        get(target, key) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key);
        },
      });
      await vi.advanceTimersByTimeAsync(48);
      pipeline["pending"] = pending;
      expect(terminal.writes).toHaveLength(0);
      expect(reads).toBeLessThan(20);
      pipeline.handleOutput(outputEvent("e1", 4097, "\x1b[?25h"));
      await vi.advanceTimersByTimeAsync(16);
      expect(terminal.writes.map(bytes => new TextDecoder().decode(bytes))).toEqual([line.repeat(4095) + "\x1b[?25l\x1b[?25h"]);
    } finally {
      pipeline.dispose();
    }
  });

  it("색상 로그 끝의 커서 숨김이 물음표 앞에서 나뉘면 다음 레코드와 이어서 판정한다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    try {
      const log = "\x1b[32mhello\x1b[0m\n".repeat(1024);
      pipeline.handleOutput(outputEvent("e1", 1, log + "\x1b["));
      pipeline.handleOutput(outputEvent("e1", 2, "?25l"));
      await vi.advanceTimersByTimeAsync(16);
      expect(terminal.writes).toHaveLength(0);
      pipeline.handleOutput(outputEvent("e1", 3, "\x1b[?25h" + log));
      await vi.advanceTimersByTimeAsync(16);
      expect(new TextDecoder().decode(terminal.writes[0])).toBe(log + "\x1b[?25l\x1b[?25h" + log);
    } finally {
      pipeline.dispose();
    }
  });

  it("큰 로그 앞의 커서 숨김이 레코드 둘에 걸쳐도 표시 명령까지 기다린다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    const log = "a".repeat(32 * 1024);
    pipeline.handleOutput(outputEvent("e1", 1, "\x1b"));
    pipeline.handleOutput(outputEvent("e1", 2, "[?25l" + log));
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.writes).toHaveLength(0);
    pipeline.handleOutput(outputEvent("e1", 3, "\x1b[?25h"));
    await vi.advanceTimersByTimeAsync(16);
    expect(new TextDecoder().decode(terminal.writes[0])).toBe("\x1b[?25l" + log + "\x1b[?25h");
    pipeline.dispose();
  });

  it("기본 창에서 64 KiB가 꽉 찬 순간 다음 프레임을 기다리지 않고 쓴다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    const chunk = "a".repeat(1024);
    for (let seq = 1; seq <= 63; seq++) pipeline.handleOutput(outputEvent("e1", seq, chunk));
    expect(terminal.writes).toHaveLength(0);
    pipeline.handleOutput(outputEvent("e1", 64, chunk));
    expect(terminal.writes.map(write => write.length)).toEqual([64 * 1024]);
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.writes).toHaveLength(1);
    pipeline.dispose();
  });

  it("열린 프레임의 조각은 다음 조각을 기다렸다가 한 번에 쓴다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");
    pipeline.handleOutput(outputEvent("e1", 1, "\x1b[?25l\x1b[Hfirst"));
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.writes).toHaveLength(0); // 커서가 숨겨진 채 끝났다 — 붙잡는다
    pipeline.handleOutput(outputEvent("e1", 2, "second\x1b[?25h"));
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.writes).toHaveLength(1);
    expect(new TextDecoder().decode(terminal.writes[0])).toBe("\x1b[?25l\x1b[Hfirstsecond\x1b[?25h");
  });

  it("상한(80ms)이 지나면 열린 채라도 쓴다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    pipeline.handleOutput(outputEvent("e1", 1, "\x1b[?25lonly"));
    await vi.advanceTimersByTimeAsync(16 * 6);
    expect(terminal.writes).toHaveLength(1);
  });

  it("커서를 보인 채 끝난 묶음은 창이 끝나는 대로 쓴다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    pipeline.handleOutput(outputEvent("e1", 1, "\x1b[?25lframe\x1b[?25h"));
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.writes).toHaveLength(1);
  });
});

describe("SessionPipeline 크기 레코드는 출력 묶음 창을 기다리지 않는다", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function livePipeline(terminal: RecordingTerminal, outputCoalesceMs = 16): SessionPipeline {
    return new SessionPipeline({
      client: fakeClient("e1"),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
      outputCoalesceMs,
    });
  }

  function resizeEvent(epoch: string, seq: number, cols: number, rows: number): SessionOutput {
    return {
      session_id: "s1",
      epoch,
      seq: String(seq),
      kind: "resize",
      data_b64: "",
      raw_len: 0,
      cols,
      rows,
    };
  }

  it("출력이 열어 둔 묶음 창 뒤에 크기 레코드가 오면 타이머를 기다리지 않고 곧바로 처리된다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");

    pipeline.handleOutput(outputEvent("e1", 1, "out"));
    // 출력만 왔다 — 묶음 창이 열렸을 뿐, 아직 아무것도 쓰지 않았다.
    expect(terminal.calls).toEqual([]);

    pipeline.handleOutput(resizeEvent("e1", 2, 100, 40));
    // 타이머를 한 틱도 돌리지 않았는데 장벽(크기 레코드)이 열린 창을 곧바로
    // 닫는다 — 앞서 밀린 출력과 크기 변경이 같은 틱에서 순서대로 적용된다.
    expect(terminal.calls).toEqual(["write:out", "resize:100x40"]);
  });

  it("크기 레코드가 없으면 기존 묶음 동작 그대로다(회귀 방지) — 출력만 있으면 여전히 창만큼 기다린다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    pipeline.handleOutput(outputEvent("e1", 1, "a"));
    expect(terminal.calls).toEqual([]); // 창이 열렸을 뿐 아직 쓰지 않았다
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.calls).toEqual(["write:a"]);
  });

  it("크기 레코드를 소비한 뒤에는 pendingResizes가 되돌아가 다음 출력이 다시 창만큼 기다린다(카운터 누수 없음)", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();

    pipeline.handleOutput(outputEvent("e1", 1, "out"));
    pipeline.handleOutput(resizeEvent("e1", 2, 100, 40));
    expect(terminal.calls).toEqual(["write:out", "resize:100x40"]);

    // 장벽을 지난 뒤 다음 출력 — 카운터가 남아 있다면(누수) 창을 열지 않고
    // 곧바로 쓴다. 새 창을 여는지로 카운터가 0으로 돌아갔는지 관찰한다.
    pipeline.handleOutput(outputEvent("e1", 3, "next"));
    expect(terminal.calls).toEqual(["write:out", "resize:100x40"]); // 아직 안 썼다 — 새 창이 열렸다
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.calls).toEqual(["write:out", "resize:100x40", "write:next"]);
  });
});

describe("SessionPipeline 입력 전송 실패 알림", () => {
  it("데몬이 입력을 거절하면 onInputError로 code째 알린다 — 조용히 삼키지 않는다", async () => {
    const stale = Object.assign(new Error("epoch does not match any attached view"), { code: "STALE_EPOCH" });
    const onInputError = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: { ...fakeClient("e1"), sessionInput: async () => { throw stale; } },
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onInputError },
    );
    await pipeline.attach();
    expect(pipeline.sendInput("ls\n")).toBe(true);
    await vi.waitFor(() => expect(onInputError).toHaveBeenCalledTimes(1));
    expect((onInputError.mock.calls[0][0] as { code?: string }).code).toBe("STALE_EPOCH");
  });

  it("브리지가 던진 {code,message} 객체도 code를 잃지 않는다", async () => {
    const onInputError = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: {
          ...fakeClient("e1"),
          sessionInput: async () => { throw { code: "DAEMON_UNAVAILABLE", message: "timeout" }; },
        },
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onInputError },
    );
    await pipeline.attach();
    pipeline.sendInput("x");
    await vi.waitFor(() => expect(onInputError).toHaveBeenCalled());
    const err = onInputError.mock.calls[0][0] as Error & { code?: string };
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("DAEMON_UNAVAILABLE");
  });
  it("브리지 객체의 details(reason_code)도 보존한다 — 입력 막힘·가드 정지를 가르는 근거", async () => {
    const onInputError = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: {
          ...fakeClient("e1"),
          sessionInput: async () => {
            throw { code: "BUSY", message: "not reading", details: { reason_code: "INPUT_STALLED" } };
          },
        },
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onInputError },
    );
    await pipeline.attach();
    pipeline.sendInput("x");
    await vi.waitFor(() => expect(onInputError).toHaveBeenCalled());
    const err = onInputError.mock.calls[0][0] as Error & { details?: { reason_code?: string } };
    expect(err.details?.reason_code).toBe("INPUT_STALLED");
  });

  it("받아들여진 청크마다 onInputDelivered를 알린다", async () => {
    const onInputDelivered = vi.fn();
    const pipeline = new SessionPipeline(
      {
        client: fakeClient("e1"),
        sessionId: "s1",
        viewId: "v1",
        terminal: fakeTerminal(),
        uuid: () => "u",
      },
      { onInputDelivered },
    );
    await pipeline.attach();
    pipeline.sendInput("ls\n");
    await vi.waitFor(() => expect(onInputDelivered).toHaveBeenCalledTimes(1));
  });
});

describe("SessionPipeline 겹쳐진 resize 기록 접기(창 끌기)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function livePipeline(terminal: RecordingTerminal): SessionPipeline {
    return new SessionPipeline({
      client: fakeClient("e1"),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
      outputCoalesceMs: 16,
    });
  }

  function resizeEvent(epoch: string, seq: number, cols: number, rows: number): SessionOutput {
    return {
      session_id: "s1",
      epoch,
      seq: String(seq),
      kind: "resize",
      data_b64: "",
      raw_len: 0,
      cols,
      rows,
    };
  }

  it("resize 직후 출력 4096건이 두 번에 몰려와도 같은 시각의 다시 그리기 예약은 재사용한다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    pipeline.handleOutput(resizeEvent("e1", 1, 100, 30));
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      for (let seq = 2; seq <= 4097; seq++) {
        if (seq === 2050) vi.advanceTimersByTime(8);
        pipeline.handleOutput(outputEvent("e1", seq, seq < 2050 ? "a" : "b"));
      }
      const scheduled = timers.mock.calls.filter(([, ms]) => ms === 16).length;
      vi.advanceTimersByTime(15);
      expect(terminal.writes).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(terminal.calls).toEqual(["resize:100x30", "write:" + "a".repeat(2048) + "b".repeat(2048)]);
      expect(pipeline.ackedThrough).toBe(4097);
      expect(scheduled).toBeLessThanOrEqual(2);
    } finally {
      timers.mockRestore();
      pipeline.dispose();
    }
  });

  it("연쇄 resize는 첫 단계만 즉시 적용하고 나머지는 마지막 것 하나로 접는다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("live");

    // 창 끌기 한 번: 8ms 간격의 드래그 단계가 차례로 도착한 모습.
    pipeline.handleOutput(resizeEvent("e1", 1, 100, 30));
    expect(terminal.calls).toEqual(["resize:100x30"]); // 첫 단계는 홀드 없이 즉시
    await vi.advanceTimersByTimeAsync(8);
    pipeline.handleOutput(resizeEvent("e1", 2, 104, 31)); // 직전과 8ms — 버스트
    await vi.advanceTimersByTimeAsync(8);
    pipeline.handleOutput(resizeEvent("e1", 3, 108, 32)); // 앞 것을 소비로 접는다
    await vi.advanceTimersByTimeAsync(8);
    pipeline.handleOutput(resizeEvent("e1", 4, 112, 33));
    // 이어지는 연쇄는 홀드를 늘리고, 간격 창(60ms)이 닫히기 전까지 계속
    // 잡고 있다 — 마지막 도착(t=24) 뒤 59ms에도 아직.
    expect(terminal.calls).toEqual(["resize:100x30"]);
    await vi.advanceTimersByTimeAsync(59);
    expect(terminal.calls).toEqual(["resize:100x30"]);
    await vi.advanceTimersByTimeAsync(1);
    // 연쇄 전체의 재접기는 마지막 격자 한 번뿐이다.
    expect(terminal.calls).toEqual(["resize:100x30", "resize:112x33"]);

    // 연쇄가 끊긴 뒤의 resize는 다시 홀드 없이 즉시 적용한다(단계 리셋).
    await vi.advanceTimersByTimeAsync(30);
    pipeline.handleOutput(resizeEvent("e1", 5, 120, 36));
    expect(terminal.calls).toEqual(["resize:100x30", "resize:112x33", "resize:120x36"]);

    // 접힌 기록도 소비는 됐다 — 뒤이은 출력이 막히지 않고 곧바로 흐른다.
    pipeline.handleOutput(outputEvent("e1", 6, "after"));
    await vi.advanceTimersByTimeAsync(16);
    expect(terminal.calls).toEqual([
      "resize:100x30", "resize:112x33", "resize:120x36", "write:after",
    ]);
  });

  it("홀수 resize(줌 한 번)는 홀드하지 않고 즉시 적용한다 — 지연 0", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();

    pipeline.handleOutput(resizeEvent("e1", 1, 100, 30));
    expect(terminal.calls).toEqual(["resize:100x30"]);
    // GAP(60ms)보다 한참 뒤의 resize도 마찬가지로 즉시다.
    await vi.advanceTimersByTimeAsync(200);
    pipeline.handleOutput(resizeEvent("e1", 2, 120, 36));
    expect(terminal.calls).toEqual(["resize:100x30", "resize:120x36"]);
  });

  it("버스트 간격(60ms) 안의 느린 드래그(40ms 간격)도 마지막 것만 남긴다", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();
    pipeline.handleOutput(resizeEvent("e1", 1, 100, 30)); // 연쇄의 첫 단계 — 즉시 적용.
    for (let seq = 2; seq <= 4; seq++) {
      await vi.advanceTimersByTimeAsync(40); // 40ms 간격 — 60ms 창 안이지만 옛 홀드 상한(32ms)보다 느리다.
      pipeline.handleOutput(resizeEvent("e1", seq, 100 + seq * 4, 30 + seq));
    }
    await vi.advanceTimersByTimeAsync(200); // 드래그 종료 — 간격 창이 닫히면 마지막 크기 적용.
    expect(terminal.calls).toEqual(["resize:100x30", "resize:116x34"]);
  });

  it("홀드가 돌던 중 epoch가 바뀌면 낡은 홀드가 새 재생을 미루지 않는다", async () => {
    const terminal = fakeTerminal();
    // 첫 attach는 e1, 재접속 attach는 e2로 응답한다.
    const replies = [attachResult("e1", 1, 1), attachResult("e2", 1, 1)];
    const client: PipelineClient = {
      ...fakeClient("e1"),
      sessionAttach: async () => replies.shift() ?? attachResult("e2", 1, 1),
    };
    const pipeline = new SessionPipeline({
      client,
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
      outputCoalesceMs: 16,
    });
    await pipeline.attach();
    pipeline.handleOutput(resizeEvent("e1", 1, 100, 30));
    await vi.advanceTimersByTimeAsync(40);
    pipeline.handleOutput(resizeEvent("e1", 2, 108, 32)); // 홀드 시작.
    // 재접속(막힘 회복 등)으로 epoch 회전 — 재생 첫 기록이 낡은 홀드에 묶이면 안 된다.
    await pipeline.attach(true);
    pipeline.handleOutput(outputEvent("e2", 1, "fresh"));
    await vi.advanceTimersByTimeAsync(0);
    expect(terminal.calls).toContain("write:fresh");
    pipeline.dispose();
  });

  it("쓰기가 진행 중인 사이 도착한 연속 resize도 마지막 것만 적용한다", async () => {
    // 파싱 완료 콜백을 쥐고 있는 터미널 — write가 끝나지 않아 pump가 막힌 상태.
    const writes: Uint8Array[] = [];
    const calls: string[] = [];
    // 클로저 안에서만 대입되는 let은 TS 흐름 분석이 null로 좁힌 채 놔두므로
    // 홀더 객체로 읽는다(속성 접근은 선언 타입을 그대로 쓴다).
    const pending: { write: (() => void) | null } = { write: null };
    const terminal: RecordingTerminal = {
      writes,
      calls,
      reset: () => calls.push("reset"),
      write: (data: Uint8Array, callback?: () => void) => {
        calls.push(`write:${new TextDecoder().decode(data)}`);
        writes.push(data);
        pending.write = callback ?? null;
      },
      resize: (cols: number, rows: number) => calls.push(`resize:${cols}x${rows}`),
      onData: () => ({ dispose: () => undefined }),
    };
    const pipeline = livePipeline(terminal);
    await pipeline.attach();

    pipeline.handleOutput(outputEvent("e1", 1, "a")); // write 진행 중
    pipeline.handleOutput(resizeEvent("e1", 2, 100, 30));
    pipeline.handleOutput(resizeEvent("e1", 3, 108, 32)); // 앞 것을 접는다
    expect(terminal.calls).toEqual(["write:a"]);

    pending.write?.(); // 파싱 완료 → 큐에 남은 것들 적용
    await vi.advanceTimersByTimeAsync(200); // 버스트 홀드가 마저 끝나면(간격 창 닫힘)
    expect(terminal.calls).toEqual(["write:a", "resize:108x32"]);
  });

  it("재생이 끝나면 버스트 표식을 비운다 — live 첫 resize는 낡은 표식에 홀드되지 않는다", async () => {
    const terminal = fakeTerminal();
    // 저널 3개(출력 - resize - 출력): 재생 중 도착한 resize가 버스트 표식을 남긴다.
    const pipeline = new SessionPipeline({
      client: fakeClient("e1", 1, 3),
      sessionId: "s1",
      viewId: "v1",
      terminal,
      uuid: () => "u",
    });
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    pipeline.handleOutput(outputEvent("e1", 1, "out"));
    pipeline.handleOutput(resizeEvent("e1", 2, 100, 30));
    pipeline.handleOutput(outputEvent("e1", 3, "end"));
    expect(pipeline.currentMode).toBe("live");

    // 같은 (가짜) 시각에 도착한 live resize - 재생 때의 표식이 살아 있다면
    // 버스트로 오해해 16ms 홀드한다. live 진입에서 비웠으므로 즉시 적용한다.
    pipeline.handleOutput(resizeEvent("e1", 4, 120, 36));
    expect(terminal.calls).toContain("resize:120x36");
  });

  it("resize 사이에 출력이 있으면 접지 않는다(출력은 그 격자에서 파싱되어야 한다)", async () => {
    const terminal = fakeTerminal();
    const pipeline = livePipeline(terminal);
    await pipeline.attach();

    pipeline.handleOutput(outputEvent("e1", 1, "a"));
    await vi.advanceTimersByTimeAsync(16); // 출력이 먼저 흐른다
    pipeline.handleOutput(resizeEvent("e1", 2, 100, 30));
    pipeline.handleOutput(outputEvent("e1", 3, "b"));
    // 직전 resize(2)와 GAP(60ms) 이상 벌어진 홀수 resize — 홀드 없이 즉시 적용.
    await vi.advanceTimersByTimeAsync(70);
    pipeline.handleOutput(resizeEvent("e1", 4, 120, 36));
    expect(terminal.calls).toEqual(["write:a", "resize:100x30", "write:b", "resize:120x36"]);
  });
});


describe("SessionPipeline 키보드 입력과 재생 중 typeahead", () => {
  /** onData·onUserInput을 손으로 쏘는 xterm 흉내 — 사람 입력은 onUserInput이 먼저 온다. */
  function typingTerminal() {
    let data: ((text: string) => void) | null = null;
    let userInput: (() => void) | null = null;
    const terminal = {
      ...fakeTerminal(),
      onData: (cb: (text: string) => void) => {
        data = cb;
        return { dispose: () => undefined };
      },
      _core: {
        coreService: {
          onUserInput: (cb: () => void) => {
            userInput = cb;
            return { dispose: () => undefined };
          },
        },
      },
    };
    return {
      terminal,
      type: (text: string) => {
        userInput?.();
        data?.(text);
      },
      reply: (text: string) => data?.(text),
    };
  }

  function recordingClient(epoch: string, lastSeq: number, exited = false) {
    const sent: string[] = [];
    const client: PipelineClient = {
      ...fakeClient(epoch, 1, lastSeq),
      sessionAttach: async () => ({ ...attachResult(epoch, 1, lastSeq), ...(exited ? { exited: true } : {}) }),
      sessionInput: async (params) => {
        sent.push(new TextDecoder().decode(Uint8Array.from(atob(params.data_b64), (c) => c.charCodeAt(0))));
        return { input_id: params.input_id, accepted_bytes: atob(params.data_b64).length };
      },
    };
    return { client, sent };
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  }

  it.each([false, undefined])("명령이 일부만 기록되면 결과 불명을 알리고 대기 중인 Enter를 보내지 않는다 (queued=%s)", async queued => {
    const { terminal, type } = typingTerminal();
    const command = "echo 한";
    const sessionInput = vi.fn(async () => ({ input_id: "u", accepted_bytes: command.length, queued }));
    const onInputError = vi.fn();
    const onInputDelivered = vi.fn();
    const pipeline = new SessionPipeline({
      client: { ...fakeClient("e1"), sessionInput }, sessionId: "s1", viewId: "v1", terminal, uuid: () => "u",
    }, { onInputError, onInputDelivered });
    try {
      await pipeline.attach();
      type(command);
      type("\r");
      await flush();
      expect(sessionInput).toHaveBeenCalledOnce();
      expect(onInputError).toHaveBeenCalledWith(expect.objectContaining({ code: "INPUT_OUTCOME_UNKNOWN", retryable: false }));
      expect(onInputDelivered).not.toHaveBeenCalled();
    } finally {
      pipeline.dispose();
    }
  });

  describe("직접 친 한 글자의 에코", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    async function setup(outputCoalesceMs = 16) {
      const typing = typingTerminal();
      const { client, sent } = recordingClient("e1", 0);
      const pipeline = new SessionPipeline({
        client, sessionId: "s1", viewId: "v1", terminal: typing.terminal, uuid: () => "u", outputCoalesceMs,
      });
      await pipeline.attach();
      const output = (seq: number, text: string) => pipeline.handleOutput(outputEvent("e1", seq, text));
      return { ...typing, output, sent, pipeline };
    }

    it.each(["j", "한", "🌱"])("%s 에코는 뒤따른 출력과 한 번에 쓰고 다음 묶음은 정상 대기한다", async key => {
      const { type, output, pipeline, terminal, sent } = await setup();
      type(key);
      expect(sent).toEqual([key]);
      output(1, key);
      vi.advanceTimersByTime(3);
      output(2, "log");
      expect(terminal.writes).toHaveLength(0);
      expect(pipeline.ackedThrough).toBe(0);
      vi.advanceTimersByTime(1);
      expect(terminal.calls).toEqual([`write:${key}log`]);
      expect(pipeline.ackedThrough).toBe(2);
      output(3, key);
      vi.advanceTimersByTime(15);
      expect(terminal.writes).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(pipeline.ackedThrough).toBe(3);
      pipeline.dispose();
    });

    it.each(["다른 출력", "자동 응답", "여러 글자", "제어 문자", "에코 없음", "순서 뒤바뀜"])(
      "%s일 때는 기존 묶음 창과 순서를 지킨다", async kind => {
        const { type, reply, output, terminal, pipeline } = await setup();
        const text = kind === "제어 문자" ? "\r" : kind === "여러 글자" ? "hello" : "a";
        if (kind === "자동 응답") reply(text);
        else type(text);
        if (kind === "에코 없음") vi.advanceTimersByTime(100);
        if (kind === "순서 뒤바뀜") output(2, "b");
        const first = kind === "다른 출력" ? "x" : text;
        output(1, first);
        vi.advanceTimersByTime(15);
        expect(terminal.writes).toHaveLength(0);
        vi.advanceTimersByTime(1);
        expect(terminal.calls).toEqual(["write:" + first + (kind === "순서 뒤바뀜" ? "b" : "")]);
        pipeline.dispose();
      },
    );

    it("커서가 숨겨진 채 끝난 프레임은 에코가 먼저 와도 기다린다", async () => {
      const { type, output, terminal, pipeline } = await setup();
      type("a");
      output(1, "a");
      output(2, "\x1b[?25l");
      vi.advanceTimersByTime(16);
      expect(terminal.writes).toHaveLength(0);
      output(3, "\x1b[?25h");
      vi.advanceTimersByTime(16);
      expect(terminal.calls).toEqual(["write:a\x1b[?25l\x1b[?25h"]);
      pipeline.dispose();
    });

    it("Windows 대량 출력 중 키는 즉시 전송하고 열린 프레임과 에코는 80ms까지 쓴다", async () => {
      const { type, output, terminal, pipeline, sent } = await setup(32);
      try {
        const start = Date.now();
        const writes: number[] = [];
        const write = terminal.write;
        terminal.write = (bytes, done) => {
          writes.push(Date.now() - start);
          write(bytes, done);
        };
        const chunk = "a".repeat(4096);
        output(1, "\x1b[?25l");
        for (let seq = 2; seq <= 16; seq++) {
          output(seq, chunk);
          vi.advanceTimersByTime(4);
        }
        type("j");
        expect(sent).toEqual(["j"]);
        output(17, "j");
        vi.advanceTimersByTime(19);
        expect(writes).toEqual([]);
        vi.advanceTimersByTime(17);
        expect(writes).toEqual([80]);
        expect(new TextDecoder().decode(terminal.writes[0])).toBe("\x1b[?25l" + chunk.repeat(15) + "j");
        expect(pipeline.ackedThrough).toBe(17);
      } finally {
        pipeline.dispose();
      }
    });

    it("64 KiB 이상 쌓인 출력이 여러 쓰기로 나뉘어도 잦아든 뒤에만 짧게 묶는다", async () => {
      const { type, output, terminal, pipeline } = await setup();
      output(1, "x".repeat(49152));
      output(2, "x".repeat(24576));
      vi.advanceTimersByTime(16);
      type("a");
      output(3, "a");
      vi.advanceTimersByTime(15);
      expect(terminal.writes).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(pipeline.ackedThrough).toBe(3);
      vi.advanceTimersByTime(34);
      type("b");
      output(4, "b");
      vi.advanceTimersByTime(4);
      expect(pipeline.ackedThrough).toBe(4);
      pipeline.dispose();
    });

    it("resize 직후 다시 그리기를 기다리는 동안 에코가 와도 묶음 창을 줄이지 않는다", async () => {
      const { type, output, terminal, pipeline } = await setup();
      pipeline.handleOutput({ ...outputEvent("e1", 1, ""), kind: "resize", cols: 90, rows: 30 });
      type("a");
      output(2, "a");
      vi.advanceTimersByTime(15);
      expect(terminal.calls).toEqual(["resize:90x30"]);
      vi.advanceTimersByTime(1);
      expect(terminal.calls).toEqual(["resize:90x30", "write:a"]);
      pipeline.dispose();
    });

    it.each([
      ["ConPTY", 32, 32],
      ["숨은 탭", 16, 300],
      ["사용자 설정", 8, 8],
    ] as const)("%s의 대기 시간을 줄이지 않는다", async (kind, configured, wait) => {
      const { type, output, terminal, pipeline } = await setup(configured);
      type("a");
      if (kind === "숨은 탭") pipeline.setHidden(true);
      output(1, "a");
      vi.advanceTimersByTime(wait - 1);
      expect(terminal.writes).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(terminal.calls).toEqual(["write:a"]);
      pipeline.dispose();
    });
  });

  it("재생 중 친 키는 live가 되면 순서대로 보내고, 재생에 대한 자동 응답은 버린다", async () => {
    const t = typingTerminal();
    const { client, sent } = recordingClient("e1", 2);
    const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal: t.terminal, uuid: () => "u" });
    t.type("l"); // attach 전(detached)
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    t.reply("\x1b[?1;2c"); // 재생 레코드의 DA 질의에 xterm이 단 응답
    t.type("s\r");
    pipeline.handleOutput(outputEvent("e1", 1, "a"));
    await flush();
    expect(sent).toEqual([]);
    pipeline.handleOutput(outputEvent("e1", 2, "b"));
    await flush();
    expect(pipeline.currentMode).toBe("live");
    expect(sent.join("")).toBe("ls\r");
  });

  it("끝난 세션의 재생 뒤에는 모은 입력을 버린다", async () => {
    const t = typingTerminal();
    const { client, sent } = recordingClient("e1", 1, true);
    const pipeline = new SessionPipeline({ client, sessionId: "s1", viewId: "v1", terminal: t.terminal, uuid: () => "u" });
    await pipeline.attach();
    t.type("x");
    pipeline.handleOutput(outputEvent("e1", 1, "bye"));
    await flush();
    expect(pipeline.currentMode).toBe("exited");
    expect(sent).toEqual([]);
  });

  it("재생 중 붙여넣은 글도 모아 두었다가 live에 친 순서대로 보낸다 — 형제 배분은 되풀이하지 않는다", async () => {
    const t = typingTerminal();
    const { client, sent } = recordingClient("e1", 1);
    const local: string[] = [];
    const held: boolean[] = [];
    const pipeline = new SessionPipeline(
      { client, sessionId: "s1", viewId: "v1", terminal: t.terminal, uuid: () => "u" },
      { onLocalInput: (data) => local.push(data), onInputHeld: (value) => held.push(value) },
    );
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    expect(held).toEqual([]); // 모인 입력이 없으면 알리지 않는다
    t.type("l");
    expect(held).toEqual([true]); // 처음 모을 때 한 번
    // sendPaste는 이 호출 뒤에 형제 pane에 바로 배분한다.
    await expect(pipeline.sendLargeInput("s\r")).resolves.toBe(true);
    expect(held).toEqual([true]); // 이어지는 입력은 다시 알리지 않는다
    pipeline.handleOutput(outputEvent("e1", 1, "a"));
    await flush();
    expect(pipeline.currentMode).toBe("live");
    await vi.waitFor(() => expect(sent.join("")).toBe("ls\r"));
    expect(held).toEqual([true, false]); // live에서 비우며 알린다
    // 모은 키는 보낼 때 배분한다(쳤을 때는 막혀 있었다). 붙여넣기는 받을 때 이미 배분했다.
    expect(local).toEqual(["l"]);
    pipeline.dispose();
  });

  it("모은 입력은 상한(64K 글자)까지 — 넘치는 키·붙여넣기는 통째로 버리고 알린다, 앞선 입력은 그대로 보낸다", async () => {
    const t = typingTerminal();
    const { client, sent } = recordingClient("e1", 1);
    const dropped = vi.fn();
    const pipeline = new SessionPipeline(
      { client, sessionId: "s1", viewId: "v1", terminal: t.terminal, uuid: () => "u" },
      { onInputDropped: dropped },
    );
    await pipeline.attach();
    t.type("l");
    await expect(pipeline.sendLargeInput("p".repeat(65535))).resolves.toBe(true); // 1 + 65535 = 상한
    expect(dropped).not.toHaveBeenCalled(); // 들어간 입력은 조용히 모은다
    t.type("x");
    await expect(pipeline.sendLargeInput("q")).resolves.toBe(false);
    // 버린 입력 하나마다 바로 한 번 — live가 된 뒤 다시 알리지 않는다.
    expect(dropped).toHaveBeenCalledTimes(2);
    pipeline.handleOutput(outputEvent("e1", 1, "a"));
    await flush();
    await vi.waitFor(() => expect(sent.join("")).toBe(`l${"p".repeat(65535)}`));
    expect(dropped).toHaveBeenCalledTimes(2);
    pipeline.dispose();
  });

  it("끝난 세션의 재생 중에는 붙여넣기를 모으지 않는다 — 보낼 곳이 없고, 버렸다고 알리지도 않는다", async () => {
    const t = typingTerminal();
    const { client, sent } = recordingClient("e1", 1, true);
    const dropped = vi.fn();
    const pipeline = new SessionPipeline(
      { client, sessionId: "s1", viewId: "v1", terminal: t.terminal, uuid: () => "u" },
      { onInputDropped: dropped },
    );
    await pipeline.attach();
    t.type("x");
    await expect(pipeline.sendLargeInput("x")).resolves.toBe(false);
    expect(dropped).not.toHaveBeenCalled();
    pipeline.handleOutput(outputEvent("e1", 1, "bye"));
    await flush();
    expect(pipeline.currentMode).toBe("exited");
    expect(sent).toEqual([]);
    pipeline.dispose();
  });
});

describe("SessionPipeline live 파싱 표시", () => {
  it("마지막 화면이 있는 live 세션만 쓰기 도중 일시적인 갱신 상태를 보고한다", async () => {
    let finish!: () => void;
    const terminal = fakeTerminal();
    terminal.write = (_data, callback) => { finish = () => callback?.(); };
    const pipeline = new SessionPipeline({
      client: fakeClient("e1", 1, 1), sessionId: "s1", viewId: "v1", terminal, uuid: () => "u",
    });
    try {
      await pipeline.attach();
      pipeline.handleOutput(outputEvent("e1", 1, "replay"));
      expect(pipeline.liveScreenUpdating).toBe(false);
      finish();
      expect(pipeline.snapshotSeq).toBe(1);
      pipeline.handleOutput(outputEvent("e1", 2, "live"));
      expect(pipeline.snapshotSeq).toBeNull();
      expect(pipeline.liveScreenUpdating).toBe(true);
      finish();
      expect(pipeline.snapshotSeq).toBe(2);
      expect(pipeline.liveScreenUpdating).toBe(false);
      pipeline.handleOutput(outputEvent("e1", 3, "last"));
      pipeline.markExited();
      expect(pipeline.liveScreenUpdating).toBe(false);
      finish();
    } finally { pipeline.dispose(); }
  });

  it("재생 기록을 쓰는 동안은 live가 아니고, live 기록을 쓰는 동안만 live다 — 쓰기가 끝나면 다시 아니다", async () => {
    const seen: Array<[string, boolean]> = [];
    let pipeline: SessionPipeline | null = null;
    const terminal: PipelineTerminal = {
      ...fakeTerminal(),
      // fake의 write는 그 자리에서 파싱한다 — 벨 처리기가 볼 값을 기록한다.
      write: (data: Uint8Array, callback?: () => void) => {
        seen.push([new TextDecoder().decode(data), pipeline!.parsingLiveOutput]);
        callback?.();
      },
    };
    pipeline = new SessionPipeline({ client: fakeClient("e1", 1, 1), sessionId: "s1", viewId: "v1", terminal, uuid: () => "u" });
    await pipeline.attach();
    expect(pipeline.currentMode).toBe("replay");
    pipeline.handleOutput(outputEvent("e1", 1, "old\u0007"));
    expect(pipeline.currentMode).toBe("live");
    pipeline.handleOutput(outputEvent("e1", 2, "new\u0007"));
    expect(seen).toEqual([["old\u0007", false], ["new\u0007", true]]);
    expect(pipeline.parsingLiveOutput).toBe(false);
  });
});
