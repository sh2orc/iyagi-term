/**
 * 상단 바 자동 입력 상태 요약: AI 실패 수·자동 재시도 시각·남은 호출 예산.
 */
import { describe, expect, it } from "vitest";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { automationFailureCause, automationLoopStatus } from "./automationLoopStatus";

const NOW = 1_000_000;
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
  });

  it("모르는 문구와 빈 값은 unknown이다", () => {
    expect(automationFailureCause("local resources busy")).toBe("unknown");
    expect(automationFailureCause(null)).toBe("unknown");
    expect(automationFailureCause(undefined)).toBe("unknown");
    expect(automationFailureCause("")).toBe("unknown");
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
