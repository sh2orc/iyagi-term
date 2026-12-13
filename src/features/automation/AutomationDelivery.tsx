import { memo, useEffect, useId, useRef, useState, type RefObject } from "react";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18n } from "../../i18n";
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

// 현재 규칙의 submit 설정은 이전 쓰기의 증거가 아니다. 구 데몬과 미확인 결과는 구별하지 않는다.
export function deliveryLabel(target: AutomationTargetState, language: keyof typeof labels) {
  if (target.in_flight || target.reason_code === "cli-draft" || typeof target.last_pty_submitted !== "boolean") return null;
  return target.last_pty_submitted ? labels[language].submitted : labels[language].typed;
}

// 진행과 취소 요청은 최종 미전송 확인과 다르다. 본문·오류 상세는 읽지 않는다.
function progress(rule: AutomationRuleSnapshot, target: AutomationTargetState) {
  if (target.phase === "done" || rule.status === "ended") return null;
  if (target.in_flight) {
    if (target.reason_code === "ai-review-writing") return "automation.target.reviewWriting";
    if (target.reason_code === "ai-writing") {
      return rule.status === "paused" ? "automation.target.cancelling" : "automation.reason.ai-writing";
    }
  } else if (target.reason_code === "ai-cancelled" && rule.status === "paused") {
    return "automation.target.cancelled";
  } else if (target.reason_code === "cli-draft" && target.phase === "paused") {
    return target.draft_stale ? "automation.target.promptChanged" : "automation.target.draftReady";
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
  const [notice, setNotice] = useState("");
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (previous.current === rules) return;
    const prior = new Map(previous.current.map(rule => [rule.rule_id, rule]));
    previous.current = rules;
    const next = new Set<string>();
    const messages: string[] = [];
    let changed = prior.size !== rules.length;
    for (const rule of rules) {
      if (!rule.spec.writer) continue;
      const old = prior.get(rule.rule_id);
      const sameRevision = old && old.rule_revision === rule.rule_revision;
      const targets = new Map(old?.targets.map(target => [target.session_id, target]));
      if (!sameRevision || targets.size !== rule.targets.length) changed = true;
      for (const target of rule.targets) {
        const before = targets.get(target.session_id);
        const phase = progress(rule, target);
        const previousPhase = before && old ? progress(old, before) : null;
        if (phase !== previousPhase) {
          changed = true;
          // 첫 조회에서는 현재 진행 중인 작업만 읽는다. 이전 취소·초안은 새 결과가 아니다.
          if (phase && (target.in_flight || (sameRevision && before))) {
            messages.push([rule.spec.name.trim(), labelFor(target.session_id), t(phase)].filter(Boolean).join(" · "));
          }
        }
        // PTY 도착은 아래 결과 행에서만 알린다.
        if (!sameRevision || !before || !deliveryLabel(target, language)) continue;
        const key = receiptKey(rule, target);
        if (target.fires > before.fires || visible.has(key)) next.add(key);
      }
    }
    if (changed) setNotice(messages.join(". "));
    if (next.size !== visible.size || [...next].some(key => !visible.has(key))) setVisible(next);
  }, [rules, visible, language, labelFor, t]);

  const rows = [];
  for (const rule of rules) {
    if (!visible.size) break;
    for (const target of rule.targets) {
      const status = deliveryLabel(target, language);
      if (!status) continue;
      const key = receiptKey(rule, target);
      if (!visible.has(key)) continue;
      const id = target.session_id;
      const name = [rule.spec.name.trim(), labelFor(id)].filter(Boolean).join(" · ");
      const descriptionId = deliveryId + "-" + rows.length;
      rows.push(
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
