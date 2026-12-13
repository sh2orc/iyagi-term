import { memo, useEffect, useRef, useState, type RefObject } from "react";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import { useI18n } from "../../i18n";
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

interface Props {
  rules: readonly AutomationRuleSnapshot[];
  labelFor: (sessionId: string) => string;
  live: ReadonlySet<string>;
  onOpen: (sessionId: string) => void;
  headingRef: RefObject<HTMLHeadingElement>;
}

// 첫 조회와 닫은 결과는 다시 알리지 않는다. 검색·정렬과 무관하게 대상별 새 쓰기만 알린다.
export const AutomationDelivery = memo(function AutomationDelivery({ rules, labelFor, live, onOpen, headingRef }: Props) {
  const { language } = useI18n();
  const copy = labels[language];
  const previous = useRef(rules);
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (previous.current === rules) return;
    const prior = new Map(previous.current.map(rule => [rule.rule_id, rule]));
    previous.current = rules;
    const next = new Set<string>();
    for (const rule of rules) {
      const old = prior.get(rule.rule_id);
      if (!rule.spec.writer || !old || old.rule_revision !== rule.rule_revision) continue;
      const counts = new Map(old.targets.map(target => [target.session_id, target.fires]));
      for (const target of rule.targets) {
        const count = counts.get(target.session_id);
        if (count === undefined || !deliveryLabel(target, language)) continue;
        const key = receiptKey(rule, target);
        if (target.fires > count || visible.has(key)) next.add(key);
      }
    }
    if (next.size !== visible.size || [...next].some(key => !visible.has(key))) setVisible(next);
  }, [rules, visible, language]);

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
      rows.push(
        <div key={key} className="automation-delivery-row">
          <div>
            <span title={name}>{name}</span>
            <strong>{status}</strong>
            {target.last_pty_submitted ? copy.checkResult : copy.checkLine}
          </div>
          {live.has(id) && (
            <button type="button" aria-label={`${copy.open} · ${name}`} onClick={() => onOpen(id)}>{copy.open}</button>
          )}
        </div>
      );
    }
  }
  return (
    <div className={rows.length ? "automation-delivery" : undefined}>
      <div aria-live="polite" aria-relevant="additions">{rows}</div>
      {rows.length > 0 && <button type="button" aria-label={copy.close} title={copy.close} onClick={() => {
        headingRef.current?.focus({ preventScroll: true });
        setVisible(new Set());
      }}>×</button>}
    </div>
  );
});

function receiptKey(rule: AutomationRuleSnapshot, target: AutomationTargetState) {
  return JSON.stringify([rule.rule_id, rule.rule_revision, target.session_id, target.fires, target.last_fired_at_ms]);
}
