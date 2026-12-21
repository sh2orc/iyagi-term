import { useId, type RefObject } from "react";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { CachedTarget } from "./automationStore";
import { useI18n } from "../../i18n";
import { fireOutcome } from "./fireRecovery";
import { draftReviewSource } from "./AutomationDraftReview";
import { contextFailureText, scheduledQuotaRetryAt } from "./automationSpec";
import { automationFailureText } from "./automationLoopStatus";
import { useAutomationFocusRecovery } from "./useAutomationFocusRecovery";
import "./automationRecovery.css";

const labels = {
  ko: {
    retry: "재시도 옵션", review: "초안 검토로", manual: "터미널에서 직접 입력", view: "터미널 보기",
    check: "확인 방법 보기", unnamed: "이름 없는 규칙",
    choose: "직접 입력할 터미널 선택", list: "터미널 목록",
    clear: "검색 해제 후 ", waiting: "자동 재시도 대기", failed: "AI 작성 실패", queued: "재시도 접수 · 처리 확인 중",
    deliveryFailed: "터미널 입력 실패", limit: "AI 요청이 너무 잦습니다.", error: "AI 요청을 처리하지 못했습니다.", next: "다음 시도 예상", trigger: "다음 실행 조건을 기다립니다.",
    manualOnly: "자동으로 다시 보내지 않습니다.", afterTurn: "AI CLI가 다음 응답을 마친 뒤 재시도 간격과 안전 확인을 거쳐 다시 시도합니다.", afterPhrase: "지정한 출력 문구가 새로 나온 뒤 재시도 간격과 안전 확인을 거쳐 다시 시도합니다.",
  },
  en: {
    retry: "Retry options", review: "Go to draft", manual: "Type in terminal", view: "View terminal",
    check: "Show status options", unnamed: "Unnamed rule",
    choose: "Choose terminal to type in", list: "Terminal list",
    clear: "Clear search · ", waiting: "Waiting for automatic retry", failed: "AI writing failed", queued: "Retry accepted · Checking progress",
    deliveryFailed: "Terminal input failed", limit: "AI rate limit reached.", error: "AI request failed.", next: "Estimated retry", trigger: "Waiting for the next trigger.",
    manualOnly: "Won't resend automatically.", afterTurn: "Retries after the AI CLI finishes its next reply, once the retry interval and safety checks allow.", afterPhrase: "Retries after the trigger phrase appears again, once the retry interval and safety checks allow.",
  },
};

/** 쓰지 못한 보냄을 데몬이 다시 하는 조건(decide.rs `due`·`throttle`). 보장할 수 없으면 아무것도 약속하지 않는다. */
function deliveryRetry(trigger: string, target: CachedTarget, copy: typeof labels.ko, language: string): string | null {
  // 수동 문맥은 데몬이 다음 시각을 매번 지우고 스스로 다시 보내지 않는다.
  if (trigger === "manual_context") return copy.manualOnly;
  if (target.phase !== "watching") return null;
  if (target.next_fire_at_ms != null) return `${copy.next} ${new Date(target.next_fire_at_ms).toLocaleTimeString(language)}`;
  // 실패는 차례 끝·문구 일치를 소비하지 않는다. 시각이 없으면 그 조건이 새로 생겨야 한다. 주기·조용한 시간은 늘 시각이 있다.
  return trigger === "agent_done" ? copy.afterTurn : trigger === "output" ? copy.afterPhrase : null;
}

function recovery(rule: AutomationRule, target: CachedTarget) {
  if (target.phase === "done" || target.in_flight) return null;
  if (target.reason_code === "ai-cancelled" && rule.status === "paused") return "cancelled";
  if (target.reason_code === "cli-draft" && target.phase === "paused") return "draft";
  if (rule.status !== "active") return null;
  if (target.retryUnconfirmed) return "unconfirmed";
  if (target.retryQueued) return "queued";
  if (scheduledQuotaRetryAt(target) !== null) return "waiting";
  switch (target.reason_code) {
    case "cli-not-reading":
    case "input-blocked":
    case "write-failed":
      return "deliveryFailed";
    case "ai-rate-limited":
    case "ai-empty-reply":
    case "ai-error":
      return target.phase === "watching" ? "waiting" : null;
    case "ai-not-configured":
    case "ai-auth":
    case "ai-quota":
    case "ai-rejected":
    case "ai-max-tokens":
      return "failed";
    default:
      return null;
  }
}

interface Props {
  headingRef: RefObject<HTMLHeadingElement>;
  rules: readonly AutomationRule[];
  visibleRules: readonly AutomationRule[];
  requests: ReadonlyMap<string, string>;
  pending: ReadonlySet<string>;
  labelFor: (sessionId: string) => string;
  live: ReadonlySet<string>;
  onOpen: (sessionId: string) => void;
  onLocate: (ruleId: string, sessionId: string | null, clearSearch: boolean) => void;
}

// 이동만 제공한다. 재시도와 초안 복사는 대상 행의 기존 검사와 확인 절차를 거친다.
export function AutomationRecovery({ headingRef, rules, visibleRules, requests, pending, live, labelFor, onOpen, onLocate }: Props) {
  const { language, t } = useI18n();
  const copy = labels[language];
  const prefix = useId();
  const focusRecovery = useAutomationFocusRecovery(headingRef);
  const failures: JSX.Element[] = [];
  const paused: JSX.Element[] = [];
  const visible = new Set(visibleRules);
  for (const rule of rules) {
    if (rule.status === "ended") continue;
    if (pending.has(rule.rule_id)) continue;
    const hidden = !visible.has(rule);
    // 응답을 잃은 새 요청보다 앞선 실패를 재시도 대상으로 제시하지 않는다.
    const request = rule.spec.writer && requests.get(rule.rule_id);
    const outcome = request && fireOutcome(rule.targets, request);
    if (outcome === "unconfirmed" || outcome === "pending") {
      const description = prefix + "-" + rule.rule_id;
      failures.push(
        <div className="automation-recovery-row" key={description}>
          <div id={description} aria-atomic="true">
            <span>{rule.spec.name.trim() || copy.unnamed}</span>
            {t(`automation.recovery.${outcome}`)}
          </div>
          <button type="button" aria-describedby={description}
            onClick={() => onLocate(rule.rule_id, null, hidden)}>{hidden && copy.clear}{copy.check}</button>
        </div>,
      );
      continue;
    }
    for (const target of rule.targets) {
      const recoveryKind = recovery(rule, target);
      if (!recoveryKind || (!rule.spec.writer && recoveryKind !== "deliveryFailed")) continue;
      const contextFailure = recoveryKind !== "unconfirmed" && rule.spec.trigger.kind === "manual_context"
        ? contextFailureText(target.reason_code, t) : null;
      const kind = contextFailure ? "failed" : recoveryKind;
      const id = target.session_id;
      const name = [rule.spec.name.trim(), labelFor(id)].filter(Boolean).join(" · ");
      const description = prefix + "-" + rule.rule_id + "-" + id;
      const manual = kind === "draft" || kind === "cancelled";
      const status = kind === "draft"
        ? t(target.draft_stale ? "automation.target.promptChanged" : "automation.target.draftReady")
        : kind === "cancelled" ? t("automation.target.cancelled")
        : kind === "unconfirmed" ? t("automation.target.retryUnconfirmed") : copy[kind];
      const reason = kind === "waiting"
        ? target.reason_code === "ai-rate-limited" ? copy.limit
          : target.reason_code === "ai-error"
            ? automationFailureText(target.detail, language) ?? copy.error
            : t(`automation.reason.${target.reason_code}`)
        : kind === "failed" || kind === "deliveryFailed" ? contextFailure ?? t(`automation.reason.${target.reason_code}`) : "";
      const next = kind === "deliveryFailed" ? deliveryRetry(rule.spec.trigger.kind, target, copy, language)
        : kind === "waiting" && (target.next_fire_at_ms == null
          ? copy.trigger : `${copy.next} ${new Date(target.next_fire_at_ms).toLocaleTimeString(language)}`);
      // max_tokens 거절은 모델 변경이 필요해 대상 행에 수동 재시도 버튼이 없다.
      const checkOnly = contextFailure || kind === "deliveryFailed" || kind === "unconfirmed"
        || target.reason_code === "ai-max-tokens";
      const option = kind === "draft" ? copy.review : kind === "cancelled" || kind === "queued" ? null
        : checkOnly ? copy.check : copy.retry;
      const rows = manual ? paused : failures;
      rows.push(
        <div className="automation-recovery-row" key={description}>
          <div id={description} aria-atomic="true">
            <span title={name}>{name}</span>
            <strong>{status}</strong>
            {" "}{reason} {next && <span className="automation-recovery-next">{next}</span>}
          </div>
          {option && <button type="button" aria-describedby={description}
            aria-haspopup={kind === "draft" && draftReviewSource(rule, target) ? "dialog" : undefined}
            onClick={event => {
              // WebKit에서 포인터로 열어도 네이티브 대화상자가 호출 단추로 복귀할 수 있게 한다.
              if (kind === "draft") event.currentTarget.focus({ preventScroll: true });
              onLocate(rule.rule_id, id, hidden);
            }}>{hidden && copy.clear}{option}</button>}
          {live.has(id) && <button type="button" aria-describedby={description} onClick={() => onOpen(id)}>
            <span className="automation-recovery-direct">{manual ? copy.manual : copy.view}</span>
            <span className="automation-recovery-list">{manual ? copy.choose : copy.list}</span>
          </button>}
        </div>,
      );
    }
  }
  return (
    <div className="automation-recovery" {...focusRecovery}>
      <div aria-live="polite">{failures}</div>
      {/* 취소와 초안 완료는 AutomationDelivery에서 이미 알린다. */}
      {paused}
    </div>
  );
}
