import { useEffect, useId, useState } from "react";
import { useI18n } from "../../i18n";
import { retryPreferenceSave, usePreferenceSaveFailed, usePreferences } from "../../store/preferences";
import type { CliKind } from "../profiles/types";
import { autonomyEnabled, supportsAutonomy } from "./autonomy";
import "./autonomy.css";

export function AutonomyToggle({ kind, description = false, disabled = false, inlineRetry = !description }: {
  kind: CliKind; description?: boolean; disabled?: boolean; inlineRetry?: boolean;
}): JSX.Element | null {
  const { t } = useI18n();
  const id = useId();
  const checked = usePreferences((s) => autonomyEnabled(kind, s));
  const setAutonomy = usePreferences((s) => s.setCliAutonomy);
  const [failedKind, setFailedKind] = useState<CliKind | null>(null);
  const failure = usePreferenceSaveFailed();
  useEffect(() => {
    if (!failure) setFailedKind(null);
  }, [failure]);
  if (!supportsAutonomy(kind)) return null;
  const setting = `${kind}FullAutonomy`;
  const note = t(`settings.item.${setting}.${description ? "description" : "compact"}`);
  return (
    <div className="cli-autonomy" data-setting-id={setting}>
      <label className="cli-autonomy-label" htmlFor={id}>
        <input id={id} type="checkbox" checked={checked} disabled={disabled}
          aria-describedby={`${id}-description`}
          onChange={(e) => {
            setAutonomy(kind, e.target.checked);
            if (inlineRetry && usePreferenceSaveFailed.getState()) setFailedKind(kind);
          }} />
        <span>{t(`settings.item.${setting}.label`)}</span>
      </label>
      <p id={`${id}-description`} className={description ? "muted" : "muted cli-autonomy-compact-note"}>{note}</p>
      {inlineRetry && failedKind === kind && failure && (
        <p role="alert" className="setting-error">
          {t(failure === "QuotaExceededError" ? "settings.saveQuota"
            : failure === "SecurityError" ? "settings.saveBlocked" : "settings.saveFailed")}{" "}
          <button type="button" onClick={retryPreferenceSave}>{t("settings.retrySave")}</button>
        </p>
      )}
    </div>
  );
}
