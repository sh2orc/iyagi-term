/**
 * 상단 바 자동 입력 상태 요약: AI 실패 수·자동 재시도 시각·남은 호출 예산.
 */
import { describe, expect, it } from "vitest";
import { translate } from "../../i18n";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { automationFailureCause, automationFailureCauseText, automationFailureText, automationLoopStatus } from "./automationLoopStatus";

const NOW = 1_000_000;

/**
 * 규칙 실패로 대상의 detail에 오는 데몬 문장 — 상단 바·pane 배지가 원문 대신 보여 주는 근거.
 * 어느 경로로 오는지는 automationLoopStatus.ts 머리 주석에 적혀 있다.
 */
const SENTENCES = [
  // chat()가 보낸 뒤의 실패를 바꿔 놓는 일곱 문장과 그 밖의 고정 문장.
  "AI request timed out", "check the provider credentials", "provider rate limit reached",
  "provider temporarily unavailable", "provider rejected the request", "provider rejected max_tokens",
  "no usable provider response", "provider circuit open", "provider request interrupted or audit unavailable",
  "provider echoed a credential", "model call deadline elapsed", "the API answered with something other than JSON",
  "invalid nested plan",
  // chat() 밖에서 난 실패 — 대상의 detail로 그대로 온다.
  "the AI asked to wait for the user — asking again later",
  "local scheduler cannot admit this model call",
  "invalid next instruction", "invalid completion", "nested plan",
  "dispatch proof unavailable",
] as const;

/** 끝이 모델이 쓴 이유에 따라 달라지는 문장. */
const WAITING = "the AI asked to wait for the user (Which database should I migrate?) — asking again later";

/**
 * 규칙 실패로는 오지 않는 문장 — 규칙 실패의 번역 표에는 넣지 않는다. 보낸 뒤의 실패(응답 검사 포함)는
 * writer.rs `chat()`가 일곱 문장으로 바꾸고, 취소는 `Failure::interrupted()`가 되고, 로컬 한도로 미룬
 * 호출은 detail 없이 미룸으로 남는다. HTTP·전송 오류와 답 검사 문장은 연결 확인·모델 목록에만 온다
 * (providerFailureText.test.ts).
 */
const NOT_EXPOSED = [
  "the AI's answer was cut off (finish_reason: length), so it was not sent",
  "the AI declined the request",
  "the AI returned an incomplete or invalid work plan",
  "the AI provider's content filter stopped the answer",
  "the AI requested a tool call instead of returning a final answer",
  "request cancelled",
  "the automation target changed",
  "local dispatch limits deferred this provider",
  "cannot serialize model request",
  "the AI returned an empty reply",
  "HTTP 503 Service Unavailable",
  "could not connect to api.example.com: Connection refused (os error 61)",
] as const;
const EMPTY = { failures: 0, dropped: 0, retryAtMs: null, cause: "unknown", detail: null, budgetRemaining: null, budgetLimit: null };

function target(over: Partial<AutomationTargetState> = {}): AutomationTargetState {
  return { session_id: "s1", phase: "watching", fires: 0, ...over };
}

function rule(over: Partial<AutomationRuleSnapshot> = {}): AutomationRuleSnapshot {
  return {
    rule_id: "r1",
    spec: {
      name: "rule",
      target: { kind: "sessions", session_ids: ["s1"] },
      trigger: { kind: "idle", quiet_ms: 10_000 },
      text: "",
      submit: true,
      pause_on_user_input: false,
      writer: { goal: "g" },
    },
    status: "active",
    created_at_ms: 0,
    updated_at_ms: 0,
    targets: [target()],
    ...over,
  };
}

describe("automationFailureCause", () => {
  it("데몬이 남기는 AI 실패 문구를 원인으로 읽는다", () => {
    expect(automationFailureCause("AI request timed out")).toBe("timeout");
    expect(automationFailureCause("check the provider credentials")).toBe("credentials");
    expect(automationFailureCause("provider rate limit reached")).toBe("rate-limit");
    expect(automationFailureCause("provider temporarily unavailable")).toBe("unavailable");
    expect(automationFailureCause("provider rejected the request")).toBe("rejected");
    expect(automationFailureCause("provider rejected max_tokens")).toBe("max-tokens");
    expect(automationFailureCause("no usable provider response")).toBe("no-response");
    expect(automationFailureCause("provider circuit open")).toBe("circuit-open");
    expect(automationFailureCause("provider request interrupted or audit unavailable")).toBe("interrupted");
    expect(automationFailureCause("provider echoed a credential")).toBe("echoed-credential");
    expect(automationFailureCause("model call deadline elapsed")).toBe("deadline");
    expect(automationFailureCause("the API answered with something other than JSON")).toBe("not-json");
    expect(automationFailureCause("invalid nested plan")).toBe("invalid-plan");
  });

  it("chat() 밖에서 난 실패 문장도 원인으로 읽는다 — 스케줄러 거절·감독자가 걸린 답·승인 증명·기다리자는 답", () => {
    expect(automationFailureCause("local scheduler cannot admit this model call")).toBe("local-resources");
    expect(automationFailureCause("invalid next instruction")).toBe("invalid-instruction");
    expect(automationFailureCause("invalid completion")).toBe("invalid-plan");
    expect(automationFailureCause("nested plan")).toBe("invalid-plan");
    expect(automationFailureCause("dispatch proof unavailable")).toBe("interrupted");
    expect(automationFailureCause("the AI asked to wait for the user — asking again later")).toBe("hold");
    expect(automationFailureCause(WAITING)).toBe("hold");
  });

  it("규칙 실패로 오지 않는 문장과 빈 값은 unknown이다", () => {
    for (const sentence of NOT_EXPOSED) expect(automationFailureCause(sentence), sentence).toBe("unknown");
    expect(automationFailureCause("local resources busy")).toBe("unknown");
    expect(automationFailureCause(null)).toBe("unknown");
    expect(automationFailureCause(undefined)).toBe("unknown");
    expect(automationFailureCause("")).toBe("unknown");
  });
});

describe("automationFailureCauseText", () => {
  const HANGUL = /[가-힣]/;

  it("아는 원인마다 우리말·영어 문구가 있다 — 이름 없는 원인이 남지 않게", () => {
    const causes = new Set([...SENTENCES, WAITING].map((sentence) => automationFailureCause(sentence)));
    expect(causes.size).toBeGreaterThan(1);
    for (const cause of causes) {
      expect(cause, String(cause)).not.toBe("unknown");
      const ko = automationFailureCauseText(cause, "ko");
      const en = automationFailureCauseText(cause, "en");
      expect(ko, `${cause} ko`).toBeTruthy();
      expect(en, `${cause} en`).toBeTruthy();
      expect(ko).toMatch(HANGUL);
      expect(en).not.toMatch(HANGUL);
    }
  });

  it("모르는 원인은 문구가 없다 — 호출자가 데몬의 원문을 보인다", () => {
    expect(automationFailureCauseText("unknown", "ko")).toBeNull();
    expect(automationFailureCauseText("unknown", "en")).toBeNull();
  });

  it("같은 뜻의 실패는 같은 문구다 — 가장 잦은 'provider circuit open'은 잠시 쉬는 중이라고 한다", () => {
    expect(automationFailureCauseText(automationFailureCause("provider circuit open"), "ko"))
      .toBe(automationFailureCauseText("circuit-open", "ko"));
    expect(automationFailureCauseText("circuit-open", "ko")).toContain("잠시");
  });
});

describe("automationFailureText", () => {
  it("아는 문장은 원인 문구로, 모르는 문장은 null — 호출자가 데몬의 원문을 보인다", () => {
    expect(automationFailureText("provider circuit open", "ko")).toBe("AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다");
    expect(automationFailureText("invalid next instruction", "ko")).toBe("AI가 보낸 다음 지시 형식이 올바르지 않아 보내지 않았습니다");
    expect(automationFailureText("local scheduler cannot admit this model call", "en"))
      .toBe("This computer's resource limits do not allow this AI call");
    expect(automationFailureText("local resources busy", "ko")).toBeNull();
    expect(automationFailureText(NOT_EXPOSED[0], "ko")).toBeNull();
    expect(automationFailureText(null, "ko")).toBeNull();
    expect(automationFailureText("", "en")).toBeNull();
  });

  it("AI가 기다리자고 한 이유는 사용자가 할 일이라 문장에 함께 싣는다", () => {
    expect(automationFailureText(WAITING, "ko"))
      .toBe("AI가 사용자 응답을 기다리자고 답했습니다 (Which database should I migrate?) — 잠시 뒤 다시 묻습니다");
    expect(automationFailureText(WAITING, "en"))
      .toBe("The AI asked to wait for the user (Which database should I migrate?) — it will be asked again later");
    expect(automationFailureText("the AI asked to wait for the user — asking again later", "ko"))
      .toBe("AI가 사용자 응답을 기다리자고 답했습니다 — 잠시 뒤 다시 묻습니다");
    // 이유에 `$`가 들어가도 치환 문자로 읽지 않는다.
    expect(automationFailureText("the AI asked to wait for the user (cost $& limit) — asking again later", "ko"))
      .toBe("AI가 사용자 응답을 기다리자고 답했습니다 (cost $& limit) — 잠시 뒤 다시 묻습니다");
  });

  it("상단바·배지가 쓰는 원인 문장에는 치환 자리가 남지 않는다", () => {
    for (const sentence of [...SENTENCES, WAITING]) {
      const cause = automationFailureCause(sentence);
      expect(automationFailureCauseText(cause, "ko"), sentence).not.toMatch(/[{}]/);
      expect(automationFailureCauseText(cause, "en"), sentence).not.toMatch(/[{}]/);
      expect(automationFailureText(sentence, "ko"), sentence).not.toMatch(/[{}]/);
    }
  });
});

describe("automationLoopStatus", () => {
  it("실패도 예산도 없으면 비어 있다", () => {
    expect(automationLoopStatus([rule()], NOW)).toEqual(EMPTY);
  });

  it("실패한 대상을 세고, 규칙이 스스로 다시 시도할 시각을 싣는다", () => {
    const status = automationLoopStatus(
      [rule({ targets: [target({ reason_code: "ai-error", detail: "no usable provider response", next_fire_at_ms: NOW + 60_000 })] })],
      NOW,
    );
    expect(status).toEqual({
      ...EMPTY, failures: 1, retryAtMs: NOW + 60_000, cause: "no-response", detail: "no usable provider response",
    });
  });

  it("작성 중인 대상의 이전 실패와 끝난 대상은 세지 않는다", () => {
    const status = automationLoopStatus([rule({ targets: [
      target({ detail: "no usable provider response", in_flight: true }),
      target({ session_id: "s2", phase: "done", detail: "no usable provider response" }),
    ] })], NOW);
    expect(status).toEqual(EMPTY);
  });

  it("이미 지난 재시도 시각과 보류·멈춘 규칙은 자동 재시도가 없다", () => {
    const past = automationLoopStatus([rule({ targets: [target({ detail: "AI request timed out", next_fire_at_ms: NOW - 1 })] })], NOW);
    expect(past).toMatchObject({ failures: 1, retryAtMs: null, cause: "timeout" });
    const held = automationLoopStatus([rule({ targets: [target({ phase: "held", detail: "AI request timed out", next_fire_at_ms: NOW + 60_000 })] })], NOW);
    expect(held.retryAtMs).toBeNull();
    const paused = automationLoopStatus([rule({ status: "paused", targets: [target({ detail: "AI request timed out", next_fire_at_ms: NOW + 60_000 })] })], NOW);
    expect(paused).toMatchObject({ failures: 1, retryAtMs: null });
  });

  it("끝난 규칙은 세지 않는다", () => {
    const ended = rule({ status: "ended", call_budget: { remaining: 1, limit: 64 }, targets: [target({ detail: "AI request timed out" })] });
    expect(automationLoopStatus([ended], NOW)).toEqual(EMPTY);
  });

  it("여러 실패 가운데 가장 이른 재시도 시각을 싣는다", () => {
    const status = automationLoopStatus([rule({ targets: [
      target({ detail: "provider rate limit reached", next_fire_at_ms: NOW + 90_000 }),
      target({ session_id: "s2", detail: "provider rejected the request", next_fire_at_ms: NOW + 30_000 }),
    ] })], NOW);
    expect(status).toMatchObject({ failures: 2, retryAtMs: NOW + 30_000, cause: "rate-limit" });
  });

  it("첫 대상이 모르는 실패여도 뒤 대상의 아는 원인을 보인다", () => {
    const status = automationLoopStatus([rule({ targets: [
      target({ detail: "policy refused" }),
      target({ session_id: "s2", detail: "provider circuit open" }),
    ] })], NOW);
    expect(status).toMatchObject({ failures: 2, cause: "circuit-open", detail: "provider circuit open" });
  });

  it("실행 중인 AI 작성 규칙 가운데 남은 호출이 가장 적은 예산을 싣는다", () => {
    const status = automationLoopStatus([
      rule({ rule_id: "r1", call_budget: { remaining: 39, limit: 64 } }),
      rule({ rule_id: "r2", call_budget: { remaining: 5, limit: 64 } }),
      rule({ rule_id: "r3", status: "paused", call_budget: { remaining: 1, limit: 64 } }),
      rule({ rule_id: "r4", spec: { ...rule().spec, writer: null }, call_budget: { remaining: 0, limit: 64 } }),
    ], NOW);
    expect(status).toMatchObject({ budgetRemaining: 5, budgetLimit: 64 });
  });

  it("버린 답 뒤의 대기는 실패가 아니어도 세고 다시 묻는 시각을 싣는다", () => {
    const dropped = (over: Partial<AutomationTargetState> = {}) =>
      target({ reason_code: "reply-dropped", next_fire_at_ms: NOW + 30_000, ...over });
    expect(automationLoopStatus([rule({ targets: [dropped()] })], NOW))
      .toEqual({ ...EMPTY, dropped: 1, retryAtMs: NOW + 30_000 });
    // backoff가 늘어 새 시각이 오면 그 시각을 싣는다.
    expect(automationLoopStatus([rule({ targets: [dropped({ next_fire_at_ms: NOW + 60_000 })] })], NOW).retryAtMs)
      .toBe(NOW + 60_000);
    // 다시 묻는 중이거나 멈춘 규칙은 기다리는 것이 아니다.
    expect(automationLoopStatus([rule({ targets: [dropped({ in_flight: true })] })], NOW)).toEqual(EMPTY);
    expect(automationLoopStatus([rule({ status: "paused", targets: [dropped()] })], NOW)).toEqual(EMPTY);
  });
});

describe("automationFailureText: 저장된 AI 키를 키체인에서 읽지 못한 실패", () => {
  // 지시를 쓰기 전에 키를 못 읽으면 데몬이 이 문장을 대상의 detail로 남긴다(writer.rs `key_read_failed`,
  // mod.rs가 `ai-error`로 싣는다). 연결 확인·모델 목록은 같은 꼬리표를 이미 원인과 할 일로 바꿔 보인다.
  const READ = "the saved API key could not be read from the OS credential store";
  const UNAVAILABLE = "the OS credential store is unavailable, so the API key cannot be saved or read";
  const words = (language: "ko" | "en", reason: string, status?: number) => [
    translate(language, "automation.ai.storeError.read"),
    translate(language, `automation.ai.storeError.cause.${reason}`),
    ...(status === undefined ? [] : [translate(language, "automation.ai.storeError.status", { status })]),
  ].join(" ");

  it("원문 대신 연결 확인과 같은 문구로 원인·할 일·OS 상태 코드를 보인다", () => {
    const denied = automationFailureText(`${READ} (credential_denied -25293)`, "ko");
    expect(denied).toBe(words("ko", "denied", -25293));
    expect(denied).toContain("키체인");
    expect(denied).toContain("데몬을 재시작");
    expect(denied).toContain("-25293");
    expect(denied).not.toContain("credential");
    expect(automationFailureText(`${READ} (credential_denied -25293)`, "en")).toBe(words("en", "denied", -25293));
  });

  it("분류마다 그 원인을 말하고, 상태 코드가 없으면 붙이지 않는다", () => {
    expect(automationFailureText(`${READ} (credential_locked)`, "ko")).toBe(words("ko", "locked"));
    expect(automationFailureText(`${READ} (credential_failed)`, "en")).toBe(words("en", "failed"));
    expect(automationFailureText(`  ${UNAVAILABLE} (credential_unavailable)
`, "ko")).toBe(words("ko", "unavailable"));
    // 모르는 분류 이름은 짐작하지 않고 "그 밖의 실패"로 읽는다.
    expect(automationFailureText(`${READ} (credential_future 7)`, "ko")).toBe(words("ko", "failed", 7));
  });

  it("꼬리표가 없는 문장은 그대로 모르는 문장이다", () => {
    expect(automationFailureText(READ, "ko")).toBeNull();
    expect(automationFailureText("check the provider credentials", "ko")).toBe("AI 공급자 인증 정보를 확인하세요");
  });
});
