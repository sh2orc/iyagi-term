import { useId } from "react";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { endTimeText } from "../automation/automationSpec";
import { StatusNotice } from "./StatusNotice";

/** 해제/재시도 시각(알 수 없으면 "확인할 수 없음"). */
function dispatchAfter(task: Task, language: string, unknown: string): string {
  const date = task.dispatch_after_unix_ms == null ? null : new Date(Number(task.dispatch_after_unix_ms));
  // 알림·자동 입력의 끝 시각과 같은 표기(오늘이면 시각만, 다른 날은 "Dec 12"처럼) — "12/11/2026, 8:17:43 AM"은 월·일이 모호했다.
  return date && Number.isFinite(date.getTime()) ? endTimeText(date.getTime(), Date.now(), language) : unknown;
}

export function AutomaticWaitSummary({ task }: { task: Task }) {
  const { t, language } = useI18n();
  const after = dispatchAfter(task, language, t("missions.quota.unknownReset"));
  const notice = task.blocked_code === "plan_format_repair" ? t("missions.planRepair.short")
    : task.blocked_code === "provider_rate_limited" ? t("missions.notice.rateLimit", { reset: after })
    : t("missions.notice.retry", { after });
  return <span className="mission-fleet-wait"><bdi>{task.title}</bdi> · {notice}</span>;
}

export function RateLimitNotice({ task, onChangeModel }: { task: Task; onChangeModel?: () => void }): JSX.Element | null {
  const { t, language } = useI18n();
  const reasonId = useId();
  if (task.state !== "blocked" || task.blocked_code !== "provider_rate_limited") return null;
  const reset = dispatchAfter(task, language, t("missions.quota.unknownReset"));
  return (
    <StatusNotice
      testId="rate-limit-notice"
      line={<span id={reasonId}>{t("missions.notice.rateLimit", { reset })}</span>}
      actions={onChangeModel ? (
        <button type="button" aria-describedby={reasonId} onClick={onChangeModel} data-testid="rate-limit-change-model">
          {t("missions.cost.changeModel")}
        </button>
      ) : undefined}
      details={<p>{t("missions.quota.waiting", { reset })} {t("missions.quota.options")}</p>}
    />
  );
}

export function RetryNotice({ task, onChangeModel }: { task: Task; onChangeModel?: () => void }): JSX.Element | null {
  const { t, language } = useI18n();
  if (task.state !== "blocked" || task.blocked_code !== "transient_retry") return null;
  const after = dispatchAfter(task, language, t("missions.quota.unknownReset"));
  return (
    <StatusNotice
      testId="retry-notice"
      line={t("missions.notice.retry", { after })}
      actions={onChangeModel ? (
        <button type="button" onClick={onChangeModel} data-testid="retry-change-model">{t("missions.cost.changeModel")}</button>
      ) : undefined}
      details={<p>{t("missions.retry.waiting", { after })} {t("missions.retry.options")}</p>}
    />
  );
}
