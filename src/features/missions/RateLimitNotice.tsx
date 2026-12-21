import { useId } from "react";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { endTimeText } from "../automation/automationSpec";
import { StatusNotice } from "./StatusNotice";
import { waitTime } from "./orchestrationLanes";
import { waitingForQuota } from "./executionKind";

function dispatchAfter(task: Task, language: string) {
  const time = waitTime(task);
  // 알림·자동 입력의 끝 시각과 같은 표기(오늘이면 시각만, 다른 날은 "Dec 12"처럼) — "12/11/2026, 8:17:43 AM"은 월·일이 모호했다.
  return time === null ? null : endTimeText(time, Date.now(), language);
}

export function automaticWaitText(task: Task, { t, language }: ReturnType<typeof useI18n>) {
  const after = dispatchAfter(task, language);
  return task.blocked_code === "plan_format_repair" ? t("missions.planRepair.short")
    : task.blocked_code === "provider_rate_limited"
      ? after ? t("missions.notice.rateLimit", { reset: after }) : t("missions.notice.rateLimitUnknown")
      : after ? t("missions.notice.retry", { after }) : t("missions.notice.retryUnknown");
}

export function AutomaticWaitText({ task }: { task: Task }) {
  return <>{automaticWaitText(task, useI18n())}</>;
}

export function AutomaticWaitSummary({ task }: { task: Task }) {
  return <span className="mission-fleet-wait"><bdi>{task.title}</bdi> · <AutomaticWaitText task={task} /></span>;
}

export function RateLimitNotice({ task, onChangeModel, disabled, expanded, pickerId }: {
  task: Task; onChangeModel?: () => void; disabled?: boolean; expanded?: boolean; pickerId?: string;
}): JSX.Element | null {
  const { t, language } = useI18n();
  const reasonId = useId();
  if (!waitingForQuota(task)) return null;
  const reset = dispatchAfter(task, language);
  return (
    <StatusNotice
      testId="rate-limit-notice"
      line={<span id={reasonId}>{reset ? t("missions.notice.rateLimit", { reset }) : t("missions.notice.rateLimitUnknown")}</span>}
      actions={onChangeModel ? (
        <button type="button" aria-describedby={reasonId} disabled={disabled} aria-expanded={expanded}
          aria-controls={expanded ? pickerId : undefined} onClick={onChangeModel} data-testid="rate-limit-change-model">
          {t("missions.cost.changeModel")}
        </button>
      ) : undefined}
      details={<p>{reset && t("missions.quota.waiting", { reset }) + " "}{t("missions.quota.options")}</p>}
    />
  );
}

export function RetryNotice({ task, onChangeModel }: { task: Task; onChangeModel?: () => void }): JSX.Element | null {
  const { t, language } = useI18n();
  if (task.state !== "blocked" || task.blocked_code !== "transient_retry") return null;
  const after = dispatchAfter(task, language);
  return (
    <StatusNotice
      testId="retry-notice"
      line={after ? t("missions.notice.retry", { after }) : t("missions.notice.retryUnknown")}
      actions={onChangeModel ? (
        <button type="button" onClick={onChangeModel} data-testid="retry-change-model">{t("missions.cost.changeModel")}</button>
      ) : undefined}
      details={<p>{after && t("missions.retry.waiting", { after }) + " "}{t("missions.retry.options")}</p>}
    />
  );
}
