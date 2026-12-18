import { memo, useEffect, useId, useRef, useState, type RefObject } from "react";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18n } from "../../i18n";
import { aiConnectionPauseReason, scheduledQuotaRetryAt } from "./automationSpec";
import { useAutomationFocusRecovery } from "./useAutomationFocusRecovery";
import "./automationDelivery.css";

const labels = {
  ko: {
    typed: "AI 입력 완료 · Enter 미전송", submitted: "AI 입력 완료 · Enter 전송됨",
    checkLine: "제출 전 입력줄을 확인하세요.", checkResult: "터미널에서 결과를 확인하세요.",
    open: "터미널 보기", close: "입력 결과 닫기",
  },
  en: {
    typed: "AI text inserted · Enter not sent", submitted: "AI text inserted · Enter sent",
    checkLine: "Check the input line before submitting.", checkResult: "Check the result in the terminal.",
    open: "View terminal", close: "Dismiss input results",
  },
};

// 실행 줄과 마찬가지로 구 데몬이 생략한 진행 상태만 작성 사유로 보완한다.
function inFlight(target: AutomationTargetState) {
  return target.in_flight ?? (target.reason_code === "ai-writing");
}

// 현재 규칙의 submit 설정은 이전 쓰기의 증거가 아니다. 구 데몬과 미확인 결과는 구별하지 않는다.
export function deliveryLabel(target: AutomationTargetState, language: keyof typeof labels) {
  if (inFlight(target) || target.reason_code === "cli-draft" || typeof target.last_pty_submitted !== "boolean") return null;
  return target.last_pty_submitted ? labels[language].submitted : labels[language].typed;
}

// 검색·접힘과 무관하게 공통 라이브 영역에서 알릴 상태다. 본문·오류 상세는 읽지 않는다.
export function targetAnnouncement(status: AutomationRuleSnapshot["status"], target: AutomationTargetState) {
  // 목표 달성은 마지막 대상과 규칙이 함께 끝나기도 하며, 별도의 PTY 전송 결과가 없다.
  if (target.phase === "done") {
    return target.reason_code === "ai-done" && !inFlight(target) ? "automation.reason.ai-done" : null;
  }
  if (status === "ended") return null;
  if (inFlight(target)) {
    if (target.reason_code === "ai-review-writing") return "automation.target.reviewWriting";
    if (target.reason_code === "ai-writing") {
      return status === "paused" ? "automation.target.cancelling" : "automation.reason.ai-writing";
    }
  } else if (status === "active" && target.phase === "watching" && target.reason_code === "writer-queued") {
    return "automation.reason.writer-queued";
  } else if (target.reason_code === "ai-cancelled" && status === "paused") {
    return "automation.target.cancelled";
  } else if (target.reason_code === "cli-draft" && target.phase === "paused") {
    return target.draft_stale ? "automation.target.promptChanged" : "automation.target.draftReady";
  } else if (status === "paused" && (aiConnectionPauseReason(target)
    || (target.phase === "watching" && scheduledQuotaRetryAt(target) !== null))) {
    // 검토용 초안은 규칙이 멈춘 상태라 활성 규칙의 복구 안내에서 빠진다.
    return "automation.target.aiFailed";
  }
  return null;
}

interface Props {
  rules: readonly AutomationRuleSnapshot[];
  labelFor: (sessionId: string) => string;
  live: ReadonlySet<string>;
  onOpen: (sessionId: string) => void;
  headingRef: RefObject<HTMLHeadingElement>;
}

// 첫 조회와 닫은 결과는 다시 알리지 않는다. 검색·정렬과 무관하게 대상별 새 쓰기만 알린다.
export const AutomationDelivery = memo(function AutomationDelivery({ rules, labelFor, live, onOpen, headingRef }: Props) {
  const { language, t } = useI18n();
  const copy = labels[language];
  const deliveryId = useId();
  const focusRecovery = useAutomationFocusRecovery(headingRef);
  const previous = useRef<readonly AutomationRuleSnapshot[]>([]);
  const noticeLanguage = useRef(language);
  const [notice, setNotice] = useState("");
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const languageChanged = noticeLanguage.current !== language;
    noticeLanguage.current = language;
    if (previous.current === rules && !languageChanged) return;
    const prior = new Map(previous.current.map(rule => [rule.rule_id, rule]));
    previous.current = rules;
    const next = new Set<string>();
    const messages: string[] = [];
    let changed = languageChanged || prior.size !== rules.length;
    for (const rule of rules) {
      if (!rule.spec.writer) continue;
      const old = prior.get(rule.rule_id);
      const sameRevision = old && old.rule_revision === rule.rule_revision;
      const targets = new Map(old?.targets.map(target => [target.session_id, target]));
      if (!sameRevision || targets.size !== rule.targets.length) changed = true;
      for (const target of rule.targets) {
        const before = targets.get(target.session_id);
        const phase = targetAnnouncement(rule.status, target);
        const previousPhase = before && old ? targetAnnouncement(old.status, before) : null;
        const ongoing = inFlight(target) || phase === "automation.reason.writer-queued";
        if (phase !== previousPhase || (languageChanged && ongoing)) {
          changed = true;
          // 첫 조회와 언어 변경 때는 대기·진행 중인 작업만 다시 읽는다.
          if (phase && (ongoing || (sameRevision && before))) {
            messages.push([rule.spec.name.trim(), labelFor(target.session_id), t(phase)].filter(Boolean).join(" · "));
          }
        }
        // 구 데몬은 조회 사이에 입력을 끝내면 횟수만 바뀐다. 검색으로 카드가 사라져도 여기서 알린다.
        if (sameRevision && before && target.fires > before.fires && target.reason_code !== "cli-draft" &&
            typeof target.last_pty_submitted !== "boolean") {
          changed = true;
          messages.push(t("automation.list.aiComplete", {
            target: [rule.spec.name.trim(), labelFor(target.session_id)].filter(Boolean).join(" · "),
            n: target.fires,
          }));
        }
        // PTY 도착은 아래 결과 행에서만 알린다.
        if (!sameRevision || !before || !deliveryLabel(target, language)) continue;
        const key = receiptKey(rule, target);
        if (target.fires > before.fires || before.last_pty_submitted !== target.last_pty_submitted || visible.has(key)) next.add(key);
      }
    }
    if (changed) setNotice(messages.join(". "));
    if (next.size !== visible.size || [...next].some(key => !visible.has(key))) {
      const retained = [...visible].filter(key => next.has(key));
      setVisible(new Set([...retained, ...next]));
    }
  }, [rules, visible, language, labelFor, t]);

  // 폴링 순서가 바뀌어도 기존 결과가 라이브 영역에 다시 삽입되지 않게 한다.
  const order = new Map([...visible].map((key, index) => [key, index]));
  const rows = [];
  for (const rule of rules) {
    if (!visible.size) break;
    for (const target of rule.targets) {
      const status = deliveryLabel(target, language);
      if (!status) continue;
      const key = receiptKey(rule, target);
      const index = order.get(key);
      if (index === undefined) continue;
      const id = target.session_id;
      const name = [rule.spec.name.trim(), labelFor(id)].filter(Boolean).join(" · ");
      const descriptionId = deliveryId + "-" + index;
      rows[index] = (
        <div key={key} className="automation-delivery-row">
          <div aria-atomic="true">
            <span title={name}>{name}</span>
            <div id={descriptionId}>
              <strong>{status}</strong>
              {target.last_pty_submitted ? copy.checkResult : copy.checkLine}
            </div>
          </div>
          {live.has(id) && (
            <button type="button" aria-label={`${copy.open} · ${name}`} aria-describedby={descriptionId}
              onClick={() => onOpen(id)}>{copy.open}</button>
          )}
        </div>
      );
    }
  }
  return (
    <div className={rows.length ? "automation-delivery" : undefined} {...focusRecovery}>
      <div aria-live="polite" aria-relevant="additions">{rows}</div>
      {rows.length > 0 && <button type="button" aria-label={copy.close} title={copy.close} onClick={() => {
        headingRef.current?.focus({ preventScroll: true });
        setVisible(new Set());
      }}>×</button>}
      <span className="automation-target-live" role="status" aria-live="polite" aria-atomic="true">{notice}</span>
    </div>
  );
});

function receiptKey(rule: AutomationRuleSnapshot, target: AutomationTargetState) {
  return JSON.stringify([rule.rule_id, rule.rule_revision, target.session_id, target.fires, target.last_fired_at_ms]);
}
