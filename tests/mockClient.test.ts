import { describe, expect, it } from "vitest";
import { MockDaemonClient } from "../src/features/daemon/mockClient";
import type { DaemonEvent } from "../src/features/daemon/client";
import { base64ToBytes } from "../src/features/daemon/base64";
import type { LaunchRequest } from "../src/generated/LaunchRequest";
import type { SessionOutput } from "../src/generated/SessionOutput";

function makeMock(extra: ConstructorParameters<typeof MockDaemonClient>[0] = {}) {
  let n = 0;
  const mock = new MockDaemonClient({
    schedule: (fn) => fn(), // 동기 flush — 결정적 테스트
    resourceIntervalMs: 0,
    uuid: () => `uuid-${++n}`,
    ...extra,
  });
  const events: DaemonEvent[] = [];
  const sub = mock.events.subscribe((ev) => events.push(ev));
  return { mock, events, dispose: () => sub.dispose() };
}

function shellRequest(cwd = "D:\\project"): LaunchRequest {
  return {
    request_id: `req-${Math.random().toString(36).slice(2)}`,
    profile_id: "default-shell",
    cwd,
    program: "C:\\Windows\\System32\\cmd.exe",
    argv: [],
    env_overrides: {},
    mode: "shell",
    cols: 80,
    rows: 24,
    priority: 1,
    policy: {
      reservation_bytes: "2147483648",
      cpu_slots: 1,
      enforcement: "observe",
      memory_max_bytes: null,
      cpu_max_cores: null,
      pids_max: null,
    },
  };
}

function managedRequest(name: string): LaunchRequest {
  return { ...shellRequest(), mode: "managed", program: `C:\\tools\\${name}.exe`, argv: ["run"] };
}

describe("MockDaemonClient — echo round-trip", () => {
  it("delivers journal records in order: initial resize, prompt, then echoes", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    expect(outcome.session_id).not.toBeNull();
    const attach = await mock.sessionAttach({ session_id: outcome.session_id as string, view_id: "v1", access: "writer" });
    expect(attach.epoch).toBeTruthy();
    expect(attach.replay_from_seq).toBe("1");
    expect(attach.last_seq).toBe("2");

    await mock.sessionInput({
      session_id: outcome.session_id as string,
      epoch: attach.epoch,
      input_id: "in-1",
      data_b64: btoa("ls\r"),
    });

    const outputs = events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    expect(outputs.map((o) => Number(o.seq))).toEqual([1, 2, 3]);
    expect(outputs[0].kind).toBe("resize");
    expect(outputs[0].cols).toBe(80);
    expect(outputs[1].kind).toBe("output");
    // 배너 문구 없이 프롬프트만 — 셸 종류(cmd)에 맞는 형태다.
    expect(new TextDecoder().decode(base64ToBytes(outputs[1].data_b64))).toBe("D:\\project> ");
    // echo: 마지막 record는 입력 그 자체
    expect(new TextDecoder().decode(base64ToBytes(outputs[2].data_b64))).toBe("ls\r");
    expect(outputs.every((o) => o.epoch === attach.epoch)).toBe(true);
  });

  it("rejects input with a stale epoch", async () => {
    const { mock } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const attach = await mock.sessionAttach({ session_id: outcome.session_id as string, view_id: "v1", access: "writer" });
    await expect(
      mock.sessionInput({ session_id: outcome.session_id as string, epoch: "old-epoch", input_id: "in", data_b64: btoa("x") }),
    ).rejects.toMatchObject({ code: "STALE_EPOCH" });
  });

  it("rejects input to an exited session without echoing it, like the daemon", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    mock.killSession(sessionId, 0);
    const outputs = () => events.filter((e) => e.kind === "session.output").length;
    const before = outputs();
    await expect(
      mock.sessionInput({ session_id: sessionId, epoch: attach.epoch, input_id: "in", data_b64: btoa("x") }),
    ).rejects.toMatchObject({ code: "INVALID_STATE", message: "session has no live actor" });
    expect(outputs()).toBe(before);
  });

  it("keeps accepting input on a running session after another session exited", async () => {
    const { mock, events } = makeMock();
    const gone = await mock.workloadLaunch(shellRequest());
    const live = await mock.workloadLaunch(shellRequest());
    const liveId = live.session_id as string;
    const attach = await mock.sessionAttach({ session_id: liveId, view_id: "v1", access: "writer" });
    mock.killSession(gone.session_id as string, 0);
    await expect(
      mock.sessionInput({ session_id: liveId, epoch: attach.epoch, input_id: "in", data_b64: btoa("ls\r") }),
    ).resolves.toMatchObject({ input_id: "in", accepted_bytes: 3 });
    const outputs = events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    const last = outputs[outputs.length - 1];
    expect(last.session_id).toBe(liveId);
    expect(new TextDecoder().decode(base64ToBytes(last.data_b64))).toBe("ls\r");
  });

  it("refuses a reviewed draft for an exited session before looking at the reviewed screen, like the daemon", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    mock.killSession(sessionId, 0);
    const outputs = () => events.filter((e) => e.kind === "session.output").length;
    const before = outputs();
    // 화면 기준이 맞든 저널보다 앞서든 답은 같다 — 데몬은 실행 중인지부터 본다.
    for (const reviewed of [attach.last_seq, "999"]) {
      await expect(mock.summaryDraftSend({
        session_id: sessionId, epoch: attach.epoch, input_id: "draft", data_b64: btoa("ls\r"), expected_output_seq: reviewed,
      })).rejects.toMatchObject({ code: "INVALID_STATE", message: "session has no live actor" });
    }
    expect(outputs()).toBe(before);
  });

  it("writes a reviewed draft to a running session exactly once after another session exited", async () => {
    const { mock, events } = makeMock();
    const gone = await mock.workloadLaunch(shellRequest());
    const live = await mock.workloadLaunch(shellRequest());
    const liveId = live.session_id as string;
    const attach = await mock.sessionAttach({ session_id: liveId, view_id: "v1", access: "writer" });
    mock.killSession(gone.session_id as string, 0);
    const draft = {
      session_id: liveId, epoch: attach.epoch, input_id: "draft", data_b64: btoa("ls\r"), expected_output_seq: attach.last_seq,
    };
    await expect(mock.summaryDraftSend(draft)).resolves.toEqual({ input_id: "draft", accepted_bytes: 3, queued: false });
    // 같은 요청이 한 번 더 와도 다시 쓰지 않는다.
    await mock.summaryDraftSend(draft).catch(() => undefined);
    const written = events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput)
      .filter((o) => o.kind === "output" && new TextDecoder().decode(base64ToBytes(o.data_b64)) === "ls\r");
    expect(written.map((o) => o.session_id)).toEqual([liveId]);
  });

  it("replays the first result of a repeated draft input_id without writing again, like the daemon", async () => {
    const { mock, events } = makeMock();
    const sessions = [await mock.workloadLaunch(shellRequest()), await mock.workloadLaunch(shellRequest())]
      .map((outcome) => outcome.session_id as string);
    const [first, other] = await Promise.all(sessions.map((session_id) => mock.sessionAttach({ session_id, view_id: `v-${session_id}`, access: "writer" })));
    const outputs = () => events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    const written = (text: string) => outputs()
      .filter((o) => o.kind === "output" && new TextDecoder().decode(base64ToBytes(o.data_b64)) === text).map((o) => o.session_id);
    const lastSeq = (sessionId: string) => outputs().filter((o) => o.session_id === sessionId).map((o) => o.seq).pop() as string;
    const draft = (text: string, expected_output_seq: string) => mock.summaryDraftSend({
      session_id: sessions[0], epoch: first.epoch, input_id: "draft", data_b64: btoa(text), expected_output_seq,
    });

    const result = await draft("ls\r", first.last_seq);
    expect(result).toEqual({ input_id: "draft", accepted_bytes: 3, queued: false });
    // 화면 기준을 새로 맞추고 다른 글을 실어도 같은 id면 처음 결과다.
    await expect(draft("rm -rf x\r", lastSeq(sessions[0]))).resolves.toEqual(result);
    expect(written("ls\r")).toEqual([sessions[0]]);
    expect(written("rm -rf x\r")).toEqual([]);
    // 저널보다 앞선 화면 기준은 되풀이 요청이어도 먼저 거절된다.
    await expect(draft("ls\r", "999")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    // 기억은 터미널마다 따로다.
    await expect(mock.summaryDraftSend({
      session_id: sessions[1], epoch: other.epoch, input_id: "draft", data_b64: btoa("pwd\r"), expected_output_seq: other.last_seq,
    })).resolves.toEqual({ input_id: "draft", accepted_bytes: 4, queued: false });
    expect(written("pwd\r")).toEqual([sessions[1]]);
  });

  it("replays the refusal of a repeated draft input_id, and a new id is still written once", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    const outputs = () => events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    const draft = (input_id: string, expected_output_seq: string) => mock.summaryDraftSend({
      session_id: sessionId, epoch: attach.epoch, input_id, data_b64: btoa("ls\r"), expected_output_seq,
    });
    // 검토 뒤에 화면이 바뀌었다.
    await mock.sessionInput({ session_id: sessionId, epoch: attach.epoch, input_id: "typed", data_b64: btoa("x") });
    const current = outputs()[outputs().length - 1].seq;
    const refused = { code: "INVALID_STATE", details: { reason_code: "OUTPUT_CHANGED" } };

    await expect(draft("stale", attach.last_seq)).rejects.toMatchObject(refused);
    // 화면 기준을 새로 맞춰도 같은 id는 처음의 거절이다.
    await expect(draft("stale", current)).rejects.toMatchObject(refused);
    expect(outputs().length).toBe(Number(current));
    await expect(draft("fresh", current)).resolves.toEqual({ input_id: "fresh", accepted_bytes: 3, queued: false });
    expect(outputs().length).toBe(Number(current) + 1);
  });

  it("replays the first result of a repeated typed input_id without echoing again, like the daemon", async () => {
    const { mock, events } = makeMock();
    const sessions = [await mock.workloadLaunch(shellRequest()), await mock.workloadLaunch(shellRequest())]
      .map((outcome) => outcome.session_id as string);
    const attaches = await Promise.all(sessions.map((session_id) => mock.sessionAttach({ session_id, view_id: `v-${session_id}`, access: "writer" })));
    const written = (text: string) => events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput)
      .filter((o) => o.kind === "output" && new TextDecoder().decode(base64ToBytes(o.data_b64)) === text).map((o) => o.session_id);
    const typed = (index: number, input_id: string, text: string) =>
      mock.sessionInput({ session_id: sessions[index], epoch: attaches[index].epoch, input_id, data_b64: btoa(text) });

    const result = await typed(0, "in", "ls\r");
    expect(result).toMatchObject({ input_id: "in", accepted_bytes: 3 });
    // 다른 글을 실어도 같은 id면 처음 결과이고, 되돌려 쓰지 않는다.
    await expect(typed(0, "in", "rm -rf x\r")).resolves.toEqual(result);
    expect(written("ls\r")).toEqual([sessions[0]]);
    expect(written("rm -rf x\r")).toEqual([]);
    // 기억은 터미널마다 따로이고, 새 id는 그대로 쓴다.
    await typed(1, "in", "pwd\r");
    await typed(0, "in-2", "id\r");
    expect(written("pwd\r")).toEqual([sessions[1]]);
    expect(written("id\r")).toEqual([sessions[0]]);
  });

  it("shares input ids between typed input and reviewed drafts of one session, like the daemon", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    const outputs = () => events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    const texts = () => outputs().filter((o) => o.kind === "output").map((o) => new TextDecoder().decode(base64ToBytes(o.data_b64))).slice(1);
    const current = () => outputs()[outputs().length - 1].seq;
    const typed = (input_id: string, text: string) =>
      mock.sessionInput({ session_id: sessionId, epoch: attach.epoch, input_id, data_b64: btoa(text) });
    const draft = (input_id: string, text: string, expected_output_seq: string) =>
      mock.summaryDraftSend({ session_id: sessionId, epoch: attach.epoch, input_id, data_b64: btoa(text), expected_output_seq });

    // 직접 입력이 먼저 쓴 id를 초안이 다시 쓴다.
    const typedFirst = await typed("a", "typed-a\r");
    await expect(draft("a", "draft-a\r", current())).resolves.toEqual(typedFirst);
    // 초안이 먼저 쓴 id를 직접 입력이 다시 쓴다.
    const draftFirst = await draft("b", "draft-b\r", current());
    await expect(typed("b", "typed-b\r")).resolves.toEqual(draftFirst);
    // 거절된 초안의 id — 직접 입력에도 쓰지 않고 거절한다.
    await expect(draft("c", "draft-c\r", attach.last_seq)).rejects.toMatchObject({ details: { reason_code: "OUTPUT_CHANGED" } });
    await expect(typed("c", "typed-c\r")).rejects.toMatchObject({
      code: "INVALID_STATE", message: "this input_id was already refused; nothing was written",
    });
    expect(texts()).toEqual(["typed-a\r", "draft-b\r"]);
  });

  /** 입력 id 보존 규칙 시험용: 터미널 하나와 직접 입력·초안·기록 횟수 도우미. */
  async function inputProbe() {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    const outputs = () => events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    return {
      reviewed: attach.last_seq,
      current: () => outputs()[outputs().length - 1].seq,
      written: (text: string) => outputs()
        .filter((o) => o.kind === "output" && new TextDecoder().decode(base64ToBytes(o.data_b64)) === text).length,
      typed: (input_id: string, text: string) =>
        mock.sessionInput({ session_id: sessionId, epoch: attach.epoch, input_id, data_b64: btoa(text) }),
      draft: (input_id: string, text: string, expected_output_seq: string) =>
        mock.summaryDraftSend({ session_id: sessionId, epoch: attach.epoch, input_id, data_b64: btoa(text), expected_output_seq }),
    };
  }

  it("forgets a typed input_id only after 256 newer ones and answers with queued: false, like the daemon", async () => {
    const { typed, written } = await inputProbe();
    const first = await typed("t-0", "ls\r");
    expect(first).toEqual({ input_id: "t-0", accepted_bytes: 3, queued: false });
    for (let n = 1; n <= 255; n++) await typed(`f-${n}`, " ");
    // 256개를 기억하는 동안은 처음 결과 그대로다 — 되풀이 요청이 자리를 새로 잡지도 않는다.
    await expect(typed("t-0", "pwd\r")).resolves.toEqual(first);
    expect(written("pwd\r")).toBe(0);
    // 257번째 id가 가장 먼저 들어온 id를 밀어낸다.
    await typed("f-256", " ");
    await expect(typed("t-0", "pwd\r")).resolves.toEqual({ input_id: "t-0", accepted_bytes: 4, queued: false });
    expect(written("pwd\r")).toBe(1);
    // 다시 들어온 t-0이 f-1을 밀어냈고 f-2는 남아 있다.
    await expect(typed("f-2", "id\r")).resolves.toEqual({ input_id: "f-2", accepted_bytes: 1, queued: false });
    expect(written("id\r")).toBe(0);
    await expect(typed("f-1", "id\r")).resolves.toEqual({ input_id: "f-1", accepted_bytes: 3, queued: false });
    expect(written("id\r")).toBe(1);
  });

  it("keeps a draft input_id through more than 256 typed ids, like the daemon", async () => {
    const { typed, draft, written, reviewed, current } = await inputProbe();
    const drafted = await draft("d-0", "ls\r", reviewed);
    for (let n = 0; n <= 256; n++) await typed(`f-${n}`, " ");
    await expect(typed("d-0", "pwd\r")).resolves.toEqual(drafted);
    await expect(draft("d-0", "pwd\r", current())).resolves.toEqual(drafted);
    expect(written("pwd\r")).toBe(0);
  });

  it("refuses a new draft id once the terminal's draft history is full and still replays known ids, like the daemon", async () => {
    const { typed, draft, written, reviewed, current } = await inputProbe();
    const first = await draft("d-0", "ls\r", reviewed);
    // id 길이 + 64바이트씩 1 MiB까지다 — 남은 자리를 꼭 채우는 id까지는 받는다.
    await draft("x".repeat(1024 * 1024 - ("d-0".length + 64) - 64), "ls\r", current());
    const full = {
      code: "INVALID_STATE", message: "draft history full for this terminal; nothing was sent",
      details: { reason_code: "DRAFT_HISTORY_FULL" },
    };
    await expect(draft("d-1", "ls\r", current())).rejects.toMatchObject(full);
    // 화면 기준이 낡았어도 한도를 먼저 본다.
    await expect(draft("d-2", "ls\r", reviewed)).rejects.toMatchObject(full);
    // 아는 id와 직접 입력은 그대로다.
    await expect(draft("d-0", "pwd\r", current())).resolves.toEqual(first);
    await expect(typed("t-0", "id\r")).resolves.toEqual({ input_id: "t-0", accepted_bytes: 3, queued: false });
    expect([written("ls\r"), written("pwd\r"), written("id\r")]).toEqual([2, 0, 1]);
  });

  it("appends resize records into the same journal order", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    const result = await mock.sessionResize({
      session_id: outcome.session_id as string,
      epoch: attach.epoch,
      resize_id: "r1",
      cols: 120,
      rows: 40,
    });
    expect(result.applied_seq).toBe("3");
    const outputs = events.filter((e) => e.kind === "session.output").map((e) => e.payload as SessionOutput);
    expect(outputs[2].kind).toBe("resize");
    expect(outputs[2].cols).toBe(120);
    await expect(
      mock.sessionResize({ session_id: sessionId, epoch: attach.epoch, resize_id: "r2", cols: 0, rows: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("MockDaemonClient — ACK accounting (02 §4)", () => {
  it("advances ackedSeq and drains unacked bytes", async () => {
    const { mock } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    const before = mock.inspect(sessionId);
    expect(before.lastDeliveredSeq).toBe(2);
    expect(before.unackedBytes).toBeGreaterThan(0);
    mock.sessionAck({ session_id: sessionId, epoch: attach.epoch, through_seq: "2" });
    const after = mock.inspect(sessionId);
    expect(after.ackedSeq).toBe(2);
    expect(after.unackedBytes).toBe(0);
  });

  it("ignores duplicate ACKs", async () => {
    const { mock } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    mock.sessionAck({ session_id: sessionId, epoch: attach.epoch, through_seq: "2" });
    expect(() => mock.sessionAck({ session_id: sessionId, epoch: attach.epoch, through_seq: "1" })).not.toThrow();
    expect(mock.protocolErrors).toHaveLength(0);
    expect(mock.inspect(sessionId).ackedSeq).toBe(2);
  });

  it("surfaces a protocol error for future-seq ACKs", async () => {
    const { mock } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    expect(() => mock.sessionAck({ session_id: sessionId, epoch: attach.epoch, through_seq: "99" })).toThrow();
    expect(mock.protocolErrors.length).toBeGreaterThan(0);
    expect(mock.protocolErrors[0].detail).toContain("99");
  });

  it("ignores ACKs from a previous epoch", async () => {
    const { mock } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    // 두 번째 attach가 epoch를 회전시킨 뒤 이전 epoch ACK는 무시된다.
    const attach2 = await mock.sessionAttach({ session_id: sessionId, view_id: "v2", access: "reader" });
    expect(() =>
      mock.sessionAck({ session_id: sessionId, epoch: "not-current", through_seq: "99" }),
    ).not.toThrow();
    expect(mock.protocolErrors).toHaveLength(0);
    expect(mock.inspect(sessionId).epoch).toBe(attach2.epoch);
  });
});

describe("MockDaemonClient — slow consumer flow control", () => {
  it("blocks at the 256 KiB high watermark and resumes at <= 64 KiB", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    const sessionId = outcome.session_id as string;
    const attach = await mock.sessionAttach({ session_id: sessionId, view_id: "v1", access: "writer" });
    // banner(2 records) already delivered.

    const total = 300 * 1024;
    const payload = new Uint8Array(total).fill(65);
    mock.emitProgramOutput(sessionId, payload);

    const state = mock.inspect(sessionId);
    expect(state.blocked).toBe(true);
    const blockedEvents = events.filter((e) => e.kind === "session.flow_blocked");
    expect(blockedEvents.some((e) => e.kind === "session.flow_blocked" && e.payload.blocked)).toBe(true);
    // 300 KiB 중 256 KiB까지만 전송되었다.
    expect(state.lastDeliveredSeq).toBeLessThan(state.recordCount);

    // unacked가 64 KiB 이하가 되도록 ACK한다 (16 KiB record × 4).
    const resumeThrough = state.lastDeliveredSeq - 4;
    mock.sessionAck({ session_id: sessionId, epoch: attach.epoch, through_seq: String(resumeThrough) });
    const resumed = mock.inspect(sessionId);
    expect(resumed.blocked).toBe(false);
    expect(
      events.filter((e) => e.kind === "session.flow_blocked").some((e) => e.kind === "session.flow_blocked" && !e.payload.blocked),
    ).toBe(true);
    // 재개 후 남은 record가 전송되었다.
    expect(resumed.lastDeliveredSeq).toBe(resumed.recordCount);
  });
});

describe("MockDaemonClient — queue behavior (U14)", () => {
  it("queues managed launches beyond concurrency=2 and creates no session while queued", async () => {
    const { mock } = makeMock();
    const first = await mock.workloadLaunch(managedRequest("codex"));
    const second = await mock.workloadLaunch(managedRequest("claude"));
    const third = await mock.workloadLaunch(managedRequest("opencode"));

    expect(first.state).toBe("RUNNING");
    expect(second.state).toBe("RUNNING");
    expect(third.state).toBe("QUEUED");
    expect(third.session_id).toBeNull(); // 대기 중 placeholder는 session/PTY 없음

    const snapshot = await mock.systemSnapshot();
    expect(snapshot.queue.length).toBe(1);
    expect(snapshot.queue[0].workload_id).toBe(third.workload_id);

    mock.refreshQueue("WAIT_CONCURRENCY");
    const snapshot2 = await mock.systemSnapshot();
    expect(snapshot2.queue[0].wait_reason).toBe("WAIT_CONCURRENCY");
    expect(snapshot2.revision).toBeGreaterThan(snapshot.revision);
  });

  it("cancels a queued workload and empties the queue", async () => {
    const { mock } = makeMock();
    await mock.workloadLaunch(managedRequest("codex"));
    await mock.workloadLaunch(managedRequest("claude"));
    const third = await mock.workloadLaunch(managedRequest("opencode"));
    const result = await mock.workloadCancel({ request_id: "r", workload_id: third.workload_id });
    expect(result.state).toBe("CANCELLED");
    const snapshot = await mock.systemSnapshot();
    expect(snapshot.queue).toHaveLength(0);
  });

  it("is idempotent per request_id", async () => {
    const { mock } = makeMock();
    const request = shellRequest();
    const a = await mock.workloadLaunch(request);
    const b = await mock.workloadLaunch(request);
    expect(a.workload_id).toBe(b.workload_id);
  });
});

describe("MockDaemonClient — exit and snapshot", () => {
  it("emits session.exited and moves the workload to SUCCEEDED", async () => {
    const { mock, events } = makeMock();
    const outcome = await mock.workloadLaunch(shellRequest());
    mock.killSession(outcome.session_id as string, 0);
    expect(events.some((e) => e.kind === "session.exited")).toBe(true);
    const snapshot = await mock.systemSnapshot();
    expect(snapshot.workloads[0].state).toBe("SUCCEEDED");
  });

  it("serves resource snapshots on demand", async () => {
    const { mock } = makeMock();
    mock.emitResourceSnapshot();
    const snapshot = await mock.systemSnapshot();
    expect(snapshot.host.logical_cpu_count).toBeGreaterThan(0);
    expect(snapshot.capabilities.platform).toBe("mock");
    expect(snapshot.reconciliation_required).toBe(false);
  });
});
