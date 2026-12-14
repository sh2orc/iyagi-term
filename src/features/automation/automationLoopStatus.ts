/**
 * 자동 입력 루프의 상태 요약 — 상단 바 버튼이 쓴다(비-React).
 *
 * 규칙 화면을 열지 않아도 "AI 호출이 실패했는지, 규칙이 스스로 다시 시도하는지, AI 호출
 * 예산이 얼마나 남았는지"를 한눈에 보이게 한다. 실패 판정은 pane 배지와 같은 정의다 —
 * 데몬이 한 줄 설명을 남긴 AI 실패(끝난 대상·지금 작성 중인 대상은 제외).
 */
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";

/** 데몬(writer.rs)이 AI 실패에 남기는 한 줄. 모르는 문구는 원문 그대로 보여 줄 수 있게 unknown. */
export type AutomationFailureCause =
  | "timeout"
  | "credentials"
  | "rate-limit"
  | "unavailable"
  | "rejected"
  | "max-tokens"
  | "no-response"
  | "unknown";

const CAUSES: Readonly<Record<string, AutomationFailureCause>> = {
  "AI request timed out": "timeout",
  "check the provider credentials": "credentials",
  "provider rate limit reached": "rate-limit",
  "provider temporarily unavailable": "unavailable",
  "provider rejected the request": "rejected",
  "provider rejected max_tokens": "max-tokens",
  "no usable provider response": "no-response",
};

/** 실패 설명 한 줄 → 원인. */
export function automationFailureCause(detail: string | null | undefined): AutomationFailureCause {
  return (detail == null ? undefined : CAUSES[detail.trim()]) ?? "unknown";
}

export interface AutomationLoopStatus {
  /** 데몬이 설명을 남긴 AI 실패가 있는 대상 수(끝난 규칙 제외). */
  failures: number;
  /** 실패한 대상 가운데 가장 이른 자동 재시도 시각. 사람이 풀어야 하면 null. */
  retryAtMs: number | null;
  /** 첫 실패의 원인. */
  cause: AutomationFailureCause;
  /** 실행 중인 AI 작성 규칙 가운데 남은 호출이 가장 적은 값. 예산이 없으면 null. */
  budgetRemaining: number | null;
  budgetLimit: number | null;
}

/** 실패 판정 — automationSpec.ts의 targetFailure와 같은 정의. */
function failed(target: AutomationTargetState): boolean {
  return target.phase !== "done" && !target.in_flight && target.detail != null && target.detail !== "";
}

export function automationLoopStatus(rules: readonly AutomationRuleSnapshot[], nowMs: number): AutomationLoopStatus {
  const status: AutomationLoopStatus = {
    failures: 0, retryAtMs: null, cause: "unknown", budgetRemaining: null, budgetLimit: null,
  };
  for (const rule of rules) {
    if (rule.status === "ended") continue;
    for (const target of rule.targets) {
      if (!failed(target)) continue;
      if (status.failures === 0) status.cause = automationFailureCause(target.detail);
      status.failures += 1;
      // 자동 재시도는 실행 중인 규칙이 다시 보낼 수 있는 대상에만 있다(보류·멈춤은 사람이 풀어야 한다).
      const next = rule.status === "active" && target.phase === "watching" ? target.next_fire_at_ms ?? null : null;
      if (next !== null && next > nowMs && (status.retryAtMs === null || next < status.retryAtMs)) status.retryAtMs = next;
    }
    const budget = rule.status === "active" && rule.spec.writer ? rule.call_budget ?? null : null;
    if (budget && (status.budgetRemaining === null || budget.remaining < status.budgetRemaining)) {
      status.budgetRemaining = budget.remaining;
      status.budgetLimit = budget.limit;
    }
  }
  return status;
}
