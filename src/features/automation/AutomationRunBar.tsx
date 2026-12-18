import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import type { AutomationRuleSnapshot } from "../../generated/AutomationRuleSnapshot";
import { useI18n } from "../../i18n";
import { metadataText } from "../../store/metadata";
import { ruleTitle, specFullAccess } from "./automationSpec";
import { useAutomationFocusRecovery } from "./useAutomationFocusRecovery";
import "./automationRunBar.css";

const labels = {
  ko: { writing: "AI 작성 중", draft: "초안 작성 중", review: "초안만 받기", stop: "중단", select: "작성 중인 규칙" },
  en: { writing: "AI writing", draft: "Drafting", review: "Draft only", stop: "Stop", select: "Rules in progress" },
};

interface Props {
  rules: readonly AutomationRuleSnapshot[];
  labelFor: (sessionId: string) => string;
  draftsOnly: (rule: AutomationRuleSnapshot) => boolean;
  disabled: (ruleId: string) => boolean;
  /** 중단은 실행 응답을 기다리는 동안에도 누를 수 있다. */
  stopDisabled: (ruleId: string) => boolean;
  onReview: (ruleId: string, revision: string) => void;
  onStop: (ruleId: string) => void;
  headingRef: RefObject<HTMLHeadingElement>;
}

// 접힌 카드와 실행 줄 모두 현재 작성 중인 대상만 센다. 구 데몬은 일반 작성 시 in_flight를 생략한다.
export function writingProgress(rule: AutomationRuleSnapshot, draftsOnly: Props["draftsOnly"],
  { t, language }: Pick<ReturnType<typeof useI18n>, "t" | "language">) {
  if (!rule.spec.writer || rule.status === "ended") return null;
  const writing = rule.targets.filter(target => target.phase !== "done"
    && (target.in_flight ?? (target.reason_code === "ai-writing"))
    && (target.reason_code === "ai-writing" || target.reason_code === "ai-review-writing"));
  if (!writing.length) return null;
  const reviewing = writing.some(target => target.reason_code === "ai-review-writing");
  const stopping = rule.status === "paused" && !reviewing;
  const draft = reviewing || draftsOnly(rule);
  const state = stopping ? t("automation.target.cancelling") : draft ? labels[language].draft : labels[language].writing;
  const count = writing.length > 1 ? ` · ${t("automation.list.targetsCount", { n: writing.length })}` : "";
  const overview = stopping || draft ? state : t("automation.reason.ai-writing");
  return { status: state + count, overview: overview + count, stopping, draft, writing };
}

// 규칙 검색이나 목록 순서가 달라져도 선택한 규칙의 ID와 화면에 표시된 버전으로만 조작한다.
export function AutomationRunBar({ rules, labelFor, draftsOnly, disabled, stopDisabled, onReview, onStop, headingRef }: Props) {
  const { t, language } = useI18n();
  const copy = labels[language];
  const controlId = useId();
  const statusId = controlId + "-status";
  const focusRecovery = useAutomationFocusRecovery(headingRef);
  const [selected, setSelected] = useState<string>();
  const running = useMemo(() => {
    const counts = new Map<string, number>();
    const items = rules.flatMap(rule => {
      const progress = writingProgress(rule, draftsOnly, { t, language });
      if (!progress) return [];
      const title = ruleTitle(rule.spec, t);
      counts.set(title, (counts.get(title) ?? 0) + 1);
      return [{ rule, ...progress, title }];
    });
    // 좁은 화면에서 긴 규칙 이름이 잘려도 작성 대상을 먼저 읽을 수 있게 한다.
    for (const item of items) {
      if (counts.get(item.title) === 1) continue;
      const terminals = item.writing.map(target => metadataText(labelFor(target.session_id)));
      item.title = terminals.join(", ") + " · " + item.title;
    }
    return items;
  }, [rules, labelFor, draftsOnly, t, language]);
  const current = running.find(item => item.rule.rule_id === selected) ?? running[0];
  // 첫 항목도 고정한다. 새 실행이 맨 앞에 추가돼도 중단 대상이 바뀌지 않는다.
  const currentId = current?.rule.rule_id;
  useEffect(() => { setSelected(currentId); }, [currentId]);
  if (!current) return null;

  const { rule, draft, stopping, title, status } = current;
  const { rule_id: id, rule_revision: revision } = rule;
  const busy = disabled(id);
  const act = (action: () => void) => {
    // 응답으로 버튼이 사라져도 다음 Enter가 다른 규칙에 전달되지 않게 한다.
    headingRef.current?.focus({ preventScroll: true });
    action();
  };

  return (
    <section className="automation-run-bar" aria-label={copy.select} {...focusRecovery}>
      <span id={statusId} className="automation-run-status" role="status" aria-atomic="true" aria-live="off">
        <strong>{status}</strong>
        <span title={title}>{title}</span>
      </span>
      {running.length > 1 && <div className="automation-run-picker">
        <label className="automation-run-label" htmlFor={controlId}>{copy.select}</label>
        <select id={controlId} aria-describedby={statusId} value={id} onChange={event => setSelected(event.target.value)}>
          {running.map(({ rule: item, title: name }, index) => (
            <option key={item.rule_id} value={item.rule_id}>{index + 1}/{running.length} · {name}</option>
          ))}
        </select>
      </div>}
      {!stopping && (
        <div className="automation-run-actions" key={id}>
          {!draft && !specFullAccess(rule.spec) && revision && (
            <button type="button" disabled={busy} title={t("automation.list.pauseForReview")} aria-describedby={statusId}
              aria-label={`${copy.review} · ${title}`} onClick={() => act(() => onReview(id, revision))}>
              {copy.review}
            </button>
          )}
          <button type="button" disabled={stopDisabled(id)} className="automation-run-stop" aria-describedby={statusId}
            aria-label={`${copy.stop} · ${title}`} onClick={() => act(() => onStop(id))}>
            {copy.stop}
          </button>
        </div>
      )}
    </section>
  );
}
