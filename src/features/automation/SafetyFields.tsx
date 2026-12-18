import { useId } from "react";
import type { AutomationSafetyPolicy as Policy } from "../../generated/AutomationSafetyPolicy";
import { useI18n } from "../../i18n";
import { defaultSafety, dispositions, levels, validSafety } from "./executionSafety";

export function SafetyFields({ policy, change, cap }: {
  policy?: Policy | null; change: (value: Policy | undefined) => void; cap?: number | null;
}) {
  const { t } = useI18n();
  const id = useId();
  const invalid = !!policy && !validSafety(policy);
  return <fieldset className="automation-safety">
    <legend>{t("automation.ver.field.safety")}</legend>
    <label><input type="checkbox" checked={!!policy} aria-describedby={id}
      onChange={e => change(e.currentTarget.checked ? defaultSafety : undefined)} />
      {t("automation.safe.enable")}</label>
    <p id={id}>{t("automation.safe.scope")}</p>
    {policy && <>
      <label>{t("automation.safe.minimum")}
        <input type="number" min={70} max={95} step={1} aria-invalid={invalid}
          aria-describedby={invalid ? id + "-error " + id + "-hint" : id + "-hint"}
          value={Number.isFinite(policy.min_confidence) ? policy.min_confidence : ""}
          onChange={e => change({ ...policy, min_confidence: e.currentTarget.valueAsNumber })}/>
      </label>
      <p id={id + "-hint"}>{t("automation.safe.evidence")}</p>
      {invalid && <p id={id + "-error"} role="alert">{t("automation.ver.version_safety")}</p>}
      {levels.map(key => <label key={key}>{t(`automation.safe.${key}`)}
        <select value={policy[key]} aria-describedby={id + "-types"}
          onChange={e => change({ ...policy, [key]: e.currentTarget.value })}>
          {dispositions.filter(item => key === "low" || item !== "auto").map(item =>
            <option key={item} value={item}>{t(`automation.safe.${item}`)}</option>)}
        </select>
      </label>)}
      <p id={id + "-types"}>{t("automation.safe.types")}</p>
      {policy.low === "auto" && <p aria-live="polite" className="automation-review-warning">
        {t("automation.safe.autoHint")}
        {cap != null && cap <= Math.ceil(100 / (100 - policy.min_confidence) - 2) && " " + t("automation.safe.cap")}
      </p>}
    </>}
  </fieldset>;
}
