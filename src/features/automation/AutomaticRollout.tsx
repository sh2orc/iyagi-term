import { useId } from "react";
import type { AutomationRolloutPolicy as Policy } from "../../generated/AutomationRolloutPolicy";
import type { AutomationRolloutDecision as Decision } from "../../generated/AutomationRolloutDecision";
import { useI18n } from "../../i18n";
import { bounds, fields, safeDecision, validField, validPolicy } from "./rolloutPolicy";

export function PolicyFields({ policy, change }: { policy: Policy; change: (next: Policy) => void }) {
  const { t } = useI18n();
  const hint = useId();
  return <fieldset>
    <legend>{t("automation.auto.settings")}</legend>
    <p>{t("automation.auto.scope")}</p>
    {fields.map(key => <label key={key}>{t(`automation.auto.${key}`)}
      <input type="number" {...bounds(key)} step={1}
        aria-invalid={!validField(key, policy[key])} aria-describedby={hint}
        value={Number.isFinite(policy[key]) ? policy[key] : ""}
        onChange={event => change({ ...policy, [key]: event.currentTarget.valueAsNumber })} />
    </label>)}
    <p id={hint}>{t("automation.auto.limits")}</p>
    {!validPolicy(policy) && <p role="alert">{t("automation.ver.rollout_auto")}</p>}
  </fieldset>;
}

export function DecisionReport({ decision: d, live = false }: { decision: Decision; live?: boolean }) {
  const { t, language } = useI18n();
  if (!safeDecision(d)) return <p role="alert">{t("automation.ver.watchError")}</p>;
  const percent = new Intl.NumberFormat(language, {style: "percent", maximumFractionDigits: 2});
  const rate = (n: number, total: number) => total
    ? <>{percent.format(n / total)}<br /><small>({n}/{total})</small></> : "—";
  const limits = d.policy;
  return <section className="rollout-decision" aria-label={`${t("automation.auto.title")} · v${d.candidate.version}`}>
    <p aria-live={live ? "polite" : "off"} aria-atomic="true">
      <strong>{t("automation.auto.title")}</strong> · {t(`automation.auto.reason.${d.reason}`)}
    </p>
    <p>{t("automation.auto.elapsed", { actual: d.elapsed_seconds, limit: d.observe_seconds })}</p>
    <table className="version-metrics">
      <caption>{t("automation.auto.cohorts")}</caption>
      <thead><tr>{["group", "samples", "approval", "error", "rejection"].map(key =>
        <th key={key} scope="col">{t(`automation.auto.column.${key}`)}</th>)}</tr></thead>
      <tbody>{(["candidate", "control"] as const).map(key => {
        const row = d[key];
        const reviews = row.approved + row.rejected;
        return <tr key={key}>
          <th scope="row">{t(`automation.auto.${key}`)} v{row.version}</th>
          <td>{reviews}/{limits.min_samples}</td>
          <td>{rate(row.approved, reviews)}</td>
          <td>{rate(row.errors, row.executed + row.errors)}</td>
          <td>{rate(row.rejected, reviews)}</td>
        </tr>;
      })}</tbody>
    </table>
    <p>{t("automation.auto.absolute", { approval: limits.min_approval_pct, error: limits.max_error_pct, rejection: limits.max_rejection_pct })}</p>
    <p>{t("automation.auto.relative", { approval: limits.max_approval_drop_pp, error: limits.max_error_increase_pp, rejection: limits.max_rejection_increase_pp })}</p>
    <p>{t("automation.auto.counts", { approved: d.candidate.approved, rejected: d.candidate.rejected, errors: d.candidate.errors,
      executed: d.candidate.executed, maxErrors: d.max_errors, maxRejections: d.max_rejections })}</p>
    <p>{t("automation.auto.formula")}</p>
    {!live && <time dateTime={new Date(d.at_ms).toISOString()}>{new Date(d.at_ms).toLocaleString(language)}</time>}
  </section>;
}
