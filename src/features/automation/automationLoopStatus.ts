/**
 * 자동 입력 루프의 상태 요약 — 상단 바 버튼이 쓴다(비-React).
 *
 * 규칙 화면을 열지 않아도 "AI 호출이 실패했는지, 규칙이 스스로 다시 시도하는지, AI 호출
 * 예산이 얼마나 남았는지"를 한눈에 보이게 한다. 실패 판정은 pane 배지와 같은 정의다 —
 * 데몬이 한 줄 설명을 남긴 AI 실패(끝난 대상·지금 작성 중인 대상은 제외).
 */
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { translate } from "../../i18n";
import { credentialFailureText, credentialStoreFailureInMessage, scheduledQuotaRetryAt, targetFailure } from "./automationSpec";

/**
 * 규칙 실패(대상의 detail)로 오는 원인. 모르는 문구는 원문 그대로 보여 줄 수 있게 unknown.
 *
 * 어느 문장이 규칙 실패로 오는지는 데몬이 정한다(crates/iyagi-termd/src/automation/writer.rs).
 * - `chat()`는 보낸 뒤의 실패(응답 검사 `read_reply` 포함)를 일곱 개의 고정 문장으로 바꾼다.
 * - `chat()` 밖에서 난 실패만 문장 그대로 detail이 된다: 호출 전 스케줄러 거절, 감독자가 모델 답을
 *   걸렀을 때, 사용자를 기다리자는 답, 전송 승인 증명.
 * - 취소("request cancelled"·"the automation target changed")는 `Failure::interrupted()`가 되고, 로컬
 *   한도로 미룬 호출은 detail 없는 미룸, 빈 답은 detail 없는 `ai-empty-reply`로 남는다.
 * - 지시를 쓰기 전에 저장된 키를 키체인에서 못 읽으면 `key_read_failed`의 문장이 그대로 온다 — 끝에
 *   `(credential_denied -25293)` 같은 꼬리표가 붙는다.
 * 연결 확인·모델 목록의 문장은 `providerFailureText.ts`가 따로 읽는다.
 */
export type AutomationFailureCause =
  | "timeout"
  | "credentials"
  | "rate-limit"
  | "unavailable"
  | "rejected"
  | "max-tokens"
  | "no-response"
  | "circuit-open"
  | "interrupted"
  | "echoed-credential"
  | "deadline"
  | "not-json"
  | "invalid-plan"
  | "invalid-instruction"
  | "hold"
  | "local-resources"
  | "key-store"
  | "unknown";

const CAUSES: Readonly<Record<string, AutomationFailureCause>> = {
  // chat()가 남기는 고정 문장.
  "AI request timed out": "timeout",
  "check the provider credentials": "credentials",
  "provider rate limit reached": "rate-limit",
  "provider temporarily unavailable": "unavailable",
  "provider rejected the request": "rejected",
  "provider rejected max_tokens": "max-tokens",
  "no usable provider response": "no-response",
  "provider circuit open": "circuit-open",
  "provider request interrupted or audit unavailable": "interrupted",
  "provider echoed a credential": "echoed-credential",
  "model call deadline elapsed": "deadline",
  "the API answered with something other than JSON": "not-json",
  "invalid nested plan": "invalid-plan",
  // chat() 밖에서 난 실패 — 대상의 detail로 그대로 온다.
  "the AI asked to wait for the user — asking again later": "hold",
  "local scheduler cannot admit this model call": "local-resources",
  "invalid next instruction": "invalid-instruction",
  "invalid completion": "invalid-plan",
  "nested plan": "invalid-plan",
  "dispatch proof unavailable": "interrupted",
};

/** 끝이 모델이 쓴 이유에 따라 달라지는 문장 — 잡은 조각을 {이름} 자리에 넣는다. */
const PATTERNS: ReadonlyArray<{ pattern: RegExp; cause: AutomationFailureCause; text: { ko: string; en: string } }> = [
  {
    pattern: /^the AI asked to wait for the user \((?<reason>.+)\) — asking again later$/, cause: "hold",
    text: {
      ko: "AI가 사용자 응답을 기다리자고 답했습니다 ({reason}) — 잠시 뒤 다시 묻습니다",
      en: "The AI asked to wait for the user ({reason}) — it will be asked again later",
    },
  },
];

/** 실패 설명 한 줄 → 원인. */
export function automationFailureCause(detail: string | null | undefined): AutomationFailureCause {
  if (detail == null) return "unknown";
  const sentence = detail.trim();
  return CAUSES[sentence] ?? PATTERNS.find(({ pattern }) => pattern.test(sentence))?.cause
    ?? (credentialStoreFailureInMessage(sentence) ? "key-store" : "unknown");
}

/** 원인별 문구 — 상단 바 단추와 pane 배지가 같은 말을 쓴다. */
const CAUSE_TEXT: Record<Exclude<AutomationFailureCause, "unknown" | "key-store">, { ko: string; en: string }> = {
  timeout: { ko: "AI 응답 시간이 초과됐습니다", en: "The AI request timed out" },
  credentials: { ko: "AI 공급자 인증 정보를 확인하세요", en: "Check the AI provider credentials" },
  "rate-limit": { ko: "AI 공급자 호출 한도에 걸렸습니다", en: "The AI provider rate limit was reached" },
  unavailable: { ko: "AI 공급자가 일시적으로 응답하지 않습니다", en: "The AI provider is temporarily unavailable" },
  rejected: { ko: "AI 공급자가 요청을 거절했습니다", en: "The AI provider rejected the request" },
  "max-tokens": { ko: "AI 공급자가 max_tokens 파라미터를 거절했습니다", en: "The AI provider rejected the max_tokens parameter" },
  "no-response": { ko: "AI 공급자가 사용할 수 있는 응답을 보내지 않았습니다", en: "The AI provider sent no usable response" },
  "circuit-open": { ko: "AI 공급자 오류가 거듭돼 잠시 쉬고 있습니다", en: "The AI provider kept failing, so calls rest for a moment" },
  interrupted: { ko: "AI 요청이 중단되었거나 요청 기록을 남기지 못했습니다", en: "The AI request was interrupted, or its record could not be written" },
  "echoed-credential": { ko: "AI 공급자 응답에 인증 정보가 들어 있어 받지 않았습니다", en: "The AI provider's answer contained a credential, so it was not used" },
  deadline: { ko: "AI 응답이 마감 시간을 넘겨 중단했습니다", en: "The AI answer missed its deadline and was stopped" },
  "not-json": { ko: "AI 공급자가 JSON이 아닌 응답을 보냈습니다", en: "The AI provider answered with something other than JSON" },
  "invalid-plan": { ko: "AI가 보낸 계획 형식이 올바르지 않습니다", en: "The AI sent a plan in an unexpected shape" },
  "invalid-instruction": {
    ko: "AI가 보낸 다음 지시 형식이 올바르지 않아 보내지 않았습니다",
    en: "The AI's next instruction was not in a usable form, so it was not sent",
  },
  hold: { ko: "AI가 사용자 응답을 기다리자고 답했습니다 — 잠시 뒤 다시 묻습니다", en: "The AI asked to wait for the user — it will be asked again later" },
  "local-resources": { ko: "이 컴퓨터의 자원 한도로 AI 호출을 할 수 없습니다", en: "This computer's resource limits do not allow this AI call" },
};

/** 실패 원인 문구. unknown이면 null — 호출자가 데몬의 원문을 보인다. */
export function automationFailureCauseText(cause: AutomationFailureCause, language: "ko" | "en"): string | null {
  if (cause === "unknown") return null;
  // 키체인 실패는 연결 확인 화면과 같은 사전 문장을 쓴다.
  return cause === "key-store" ? translate(language, "automation.ai.storeError.read") : CAUSE_TEXT[cause][language];
}

/**
 * 실패 설명 한 줄 → 사용자 언어 문장. 모델이 쓴 이유가 들어간 문장은 그 이유도 싣는다 —
 * AI가 기다리자고 한 이유는 사용자가 할 일이다. unknown이면 null — 호출자가 데몬의 원문을 보인다.
 */
export function automationFailureText(detail: string | null | undefined, language: "ko" | "en"): string | null {
  const cause = automationFailureCause(detail);
  const text = automationFailureCauseText(cause, language);
  if (!text || !detail) return text;
  const sentence = detail.trim();
  // 키체인이 거절한 방식마다 할 일이 다르다 — 연결 확인 화면처럼 원인·할 일·OS 상태 코드까지 싣는다.
  const store = credentialStoreFailureInMessage(sentence);
  if (store) return credentialFailureText("read", store, (key, params) => translate(language, key, params));
  for (const { pattern, cause: wanted, text: template } of PATTERNS) {
    if (wanted !== cause) continue;
    const match = pattern.exec(sentence);
    if (!match) continue;
    // 이유에 `$`가 들어 있어도 치환 문자로 읽지 않게 함수로 넘긴다.
    return template[language].replace(/\{(\w+)\}/g, (_placeholder, name: string) => match.groups?.[name] ?? "");
  }
  return text;
}

export interface AutomationLoopStatus {
  /** 데몬이 설명을 남긴 AI 실패가 있는 대상 수(끝난 규칙 제외). */
  failures: number;
  /** FULL ACCESS가 받은 답을 버리고 다시 묻기를 기다리는 대상 수(실행 중인 규칙). */
  dropped: number;
  /** 사용량 한도 복구를 포함한 가장 이른 자동 재시도 시각. */
  retryAtMs: number | null;
  /** 첫 실패의 원인. */
  cause: AutomationFailureCause;
  /** 그 원인을 정한 실패의 설명 — AI가 기다리자고 한 이유까지 옮길 때 쓴다. */
  detail: string | null;
  /** 실행 중인 AI 작성 규칙 가운데 남은 호출이 가장 적은 값. 예산이 없으면 null. */
  budgetRemaining: number | null;
  budgetLimit: number | null;
}

export function automationLoopStatus(rules: readonly AutomationRuleSnapshot[], nowMs: number): AutomationLoopStatus {
  const status: AutomationLoopStatus = {
    failures: 0, dropped: 0, retryAtMs: null, cause: "unknown", detail: null, budgetRemaining: null, budgetLimit: null,
  };
  for (const rule of rules) {
    if (rule.status === "ended") continue;
    for (const target of rule.targets) {
      const failure = targetFailure(target);
      if (failure) {
        if (status.cause === "unknown") {
          status.cause = automationFailureCause(failure.detail);
          status.detail = failure.detail;
        }
        status.failures += 1;
      }
      if (rule.status !== "active" || target.in_flight) continue;
      // 버린 답 뒤의 대기는 실패가 아니라 설명이 없다 — 사유 코드로 세고 그 시각도 싣는다.
      const dropped = target.phase === "watching" && target.reason_code === "reply-dropped";
      if (dropped) status.dropped += 1;
      // 한도 복구 예약은 실패 설명 없이도 대상에 남는다.
      const next = scheduledQuotaRetryAt(target)
        ?? ((failure || dropped) && target.phase === "watching" ? target.next_fire_at_ms ?? null : null);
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
