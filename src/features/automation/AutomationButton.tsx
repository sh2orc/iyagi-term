/** 평소에는 아이콘 하나만 두고, 검토·보류·미확인 상태만 눈에 띄게 알린다. */
import { useId } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { globalAutomationSummary } from "./automationSpec";
import { useAutomationStore } from "./automationStore";
import "./automation.css";

export function AutomationButton(): JSX.Element {
  const { t } = useI18n();
  const countId = useId();
  const summary = useAutomationStore(s => globalAutomationSummary(s.rules, s.pauseFailures.size));
  const running = summary.running;
  const attention = summary.kind === "review" || summary.kind === "held" || summary.kind === "unconfirmed";
  const description = [
    running > 0 ? t("automation.runningCount", { n: running }) : null,
    summary.paused > 0 ? t("automation.pausedCount", { n: summary.paused }) : null,
    summary.attention > 0 ? t("automation.attentionCount", { n: summary.attention }) : null,
    summary.unconfirmed > 0 ? t("automation.list.pauseUnconfirmed", { n: summary.unconfirmed }) : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="automation-controls">
      <button
        type="button"
        aria-describedby={summary.kind !== "none" ? countId : undefined}
        className={`automation-button icon-button${attention ? " attention" : ""}`}
        aria-label={t(attention ? "automation.openAttention" : "automation.open")}
        title={[t(attention ? "automation.openAttention" : "automation.openHint"), description].filter(Boolean).join("\n")}
        onClick={() => useWorkbenchStore.getState().openAutomation()}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="17 1 21 5 17 9" />
          <path d="M3 11V9a4 4 0 0 1 4-4h14" />
          <polyline points="7 23 3 19 7 15" />
          <path d="M21 13v2a4 4 0 0 1-4 4H3" />
        </svg>
      </button>
      {summary.kind !== "none" ? <span id={countId} hidden>{description}</span> : null}
      {attention ? (
        <span
          className={`automation-global-badge state-${summary.kind}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          title={description}
        >
          {t(`automation.global.${summary.kind}`, { n: summary.n })}
        </span>
      ) : null}
    </div>
  );
}
