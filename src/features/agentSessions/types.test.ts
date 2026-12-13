/**
 * 재개 인자의 안전성(04-ui.md §5).
 *
 * `claude --resume <id>` / `codex resume <id>`의 세션 id는 argv로 그대로
 * 들어간다 — 기록이 오염돼 `-`로 시작하는 값이 들어오면 그 CLI가 플래그로
 * 해석한다. 그런 기록은 "재개 가능"으로 취급하지 않고(resumeInfoFrom → null),
 * 인자도 만들지 않는다(resumeArgv → null)는 것을 고정한다.
 */

import { describe, expect, it } from "vitest";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import { decodeResumeInfo, isSafeSessionId, paneResumeCommand, panesAwaitingResume, resumeArgv, resumeCommand, resumeInfoFrom, sessionDisplayLabel } from "./types";

function record(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
  return {
    id: "rec-1",
    workload_id: "w-1",
    pty_session_id: "s-1",
    agent: "codex",
    agent_session_id: "agent-session-0001",
    cwd: "/work/iyagi",
    title: "iyagi",
    program: "/opt/bin/codex",
    source: "registry",
    first_seen_at: "2026-09-12T00:00:00Z",
    last_seen_at: "2026-09-12T01:00:00Z",
    ended_at: null,
    end_reason: null,
    active: false,
    ...overrides,
  };
}

it("counts matching conversation ids separately for different hosts", () => {
  const resume = resumeInfoFrom(record())!;
  const panes = [
    { id: "local", phase: "exited", resume },
    { id: "local-duplicate", hostId: "local", phase: "exited", resume },
    { id: "remote", hostId: "remote", phase: "exited", resume },
  ];
  expect(panesAwaitingResume(panes).map((pane) => pane.id)).toEqual(["local", "remote"]);
});

describe("isSafeSessionId", () => {
  it.each([
    ["UUID", "0b3f6b1e-7c2a-4f51-9f5c-2f2a9d1b7e10"],
    ["영숫자", "abc123"],
    ["점·밑줄·콜론 섞임", "a.b_c:d-e"],
    ["한 글자", "a"],
    ["128자", "a".repeat(128)],
  ])("%s는 인자로 쓸 수 있다", (_name, id) => {
    expect(isSafeSessionId(id)).toBe(true);
  });

  it.each([
    ["긴 플래그", "--yolo"],
    ["짧은 플래그", "-x"],
    ["현재 디렉터리", "."],
    ["상위 디렉터리", ".."],
    ["숨은 파일 형태", ".hidden"],
    ["빈 값", ""],
    ["공백 포함", "abc def"],
    ["경로 구분자", "a/b"],
    ["셸 메타문자", "a;rm -rf /"],
    ["129자", "a".repeat(129)],
  ])("%s는 거절한다", (_name, id) => {
    expect(isSafeSessionId(id)).toBe(false);
  });
});

describe("resumeInfoFrom", () => {
  it("재개 인자가 확정된 에이전트 + 안전한 id면 정보를 만든다", () => {
    expect(resumeInfoFrom(record())?.agentSessionId).toBe("agent-session-0001");
  });

  it.each([["--yolo"], ["-x"], ["."], [".."]])(
    "id가 %s면 재개 대상이 아니다(목록은 버튼을 잠근다)",
    (id) => {
      expect(resumeInfoFrom(record({ agent_session_id: id }))).toBeNull();
    },
  );

  it("이어서 열기 인자가 없는 에이전트는 그대로 거절한다", () => {
    expect(resumeInfoFrom(record({ agent: "unknown-agent" }))).toBeNull();
  });
});

describe("resumeArgv", () => {
  it.each([["--yolo"], ["-x"], ["."], [".."]])("id가 %s면 인자를 만들지 않는다", (id) => {
    expect(resumeArgv("codex", id, false)).toBeNull();
    expect(resumeArgv("claude", id, true)).toBeNull();
    expect(resumeArgv("opencode", id, true)).toBeNull();
    expect(resumeArgv("kimi", id, true)).toBeNull();
    expect(resumeArgv("mcode", id, true)).toBeNull();
  });

  it("안전한 id는 CLI가 문서화한 순서대로 만든다", () => {
    expect(resumeArgv("codex", "sess-1", false)).toEqual(["resume", "sess-1"]);
    expect(resumeArgv("claude", "sess-1", false)).toEqual(["--resume", "sess-1"]);
  });

  it.each([
    ["opencode", "ses_123abc"],
    ["kimi", "session_12345678-abcd-4abc-9aaa-000000000000"],
    ["mcode", "mvs_12345678123456781234567812345678"],
  ] as const)("%s는 저장된 정확한 ID로 재개하며 권한 플래그를 추가하지 않는다", (agent, id) => {
    const info = resumeInfoFrom(record({ agent, agent_session_id: id, program: null }));
    expect(info?.agentSessionId).toBe(id);
    expect(decodeResumeInfo(info)).toEqual(info);
    expect(paneResumeCommand({ resume: info })).toBe(`${agent} --session ${id}`);
    expect(paneResumeCommand({ agent: { agent, session_id: id } })).toBe(`${agent} --session ${id}`);
    for (const autonomy of [false, true]) {
      expect(resumeArgv(agent, id, autonomy)).toEqual(["--session", id]);
    }
  });

  it("Kimi 대화는 공통 접두사 다음의 ID로 구분한다", () => {
    expect(sessionDisplayLabel(null, "session_12345678-abcd")).toBe("12345678");
  });
});

describe("복사 가능한 재개 명령", () => {
  it.each(["claude", "codex", "opencode", "kimi", "mcode"])("%s는 안전하지 않은 ID로 명령을 만들지 않는다", (agent) => {
    for (const id of ["--yolo", "a b", "abc;echo injected", "a$(echo injected)", "", "x".repeat(129)]) {
      expect(resumeCommand(agent, id)).toBeNull();
    }
  });

  it("현재 ID가 안전하지 않으면 오래된 기록으로 대체하지 않고 명령을 숨긴다", () => {
    expect(paneResumeCommand({
      agent: { agent: "codex", session_id: "abc;echo injected" },
      resume: { agent: "codex", agentSessionId: "older-session" },
    })).toBeNull();
    expect(paneResumeCommand({
      agent: { agent: "codex", session_id: null },
      resume: { agent: "codex", agentSessionId: "valid-session" },
    })).toBe("codex resume valid-session");
  });
});
