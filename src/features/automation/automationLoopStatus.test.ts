/**
 * 상단 바 자동 입력 상태 요약: AI 실패 수·자동 재시도 시각·남은 호출 예산.
 */
import { describe, expect, it } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { automationFailureCause, automationFailureCauseText, automationLoopStatus } from "./automationLoopStatus";

const NOW = 1_000_000;

/** 데몬(writer.rs)이 AI 실패에 남기는 문구 전부 — 상단 바·pane 배지가 원문 대신 보여 주는 근거. */
const SENTENCES = [
  "AI request timed out", "check the provider credentials", "provider rate limit reached",
  "provider temporarily unavailable", "provider rejected the request", "provider rejected max_tokens",
  "no usable provider response", "provider circuit open", "provider request interrupted or audit unavailable",
  "provider echoed a credential", "model call deadline elapsed", "the API answered with something other than JSON",
  "invalid nested plan",
] as const;
const EMPTY = { failures: 0, retryAtMs: null, cause: "unknown", budgetRemaining: null, budgetLimit: null };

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

  it("모르는 문구와 빈 값은 unknown이다", () => {
    expect(automationFailureCause("local resources busy")).toBe("unknown");
    expect(automationFailureCause(null)).toBe("unknown");
    expect(automationFailureCause(undefined)).toBe("unknown");
    expect(automationFailureCause("")).toBe("unknown");
  });
});

describe("automationFailureCauseText", () => {
  const HANGUL = /[가-힣]/;

  it("아는 원인마다 우리말·영어 문구가 있다 — 이름 없는 원인이 남지 않게", () => {
    const causes = new Set(SENTENCES.map((sentence) => automationFailureCause(sentence)));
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

describe("automationLoopStatus", () => {
  it("실패도 예산도 없으면 비어 있다", () => {
    expect(automationLoopStatus([rule()], NOW)).toEqual(EMPTY);
  });

  it("실패한 대상을 세고, 규칙이 스스로 다시 시도할 시각을 싣는다", () => {
    const status = automationLoopStatus(
      [rule({ targets: [target({ reason_code: "ai-error", detail: "no usable provider response", next_fire_at_ms: NOW + 60_000 })] })],
      NOW,
    );
    expect(status).toEqual({ ...EMPTY, failures: 1, retryAtMs: NOW + 60_000, cause: "no-response" });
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
    expect(status).toMatchObject({ failures: 2, cause: "circuit-open" });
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
});
