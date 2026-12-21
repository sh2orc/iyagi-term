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
  const sandboxKey = kind === "codex" ? "codexSandbox" : "claudeSandbox";
  const sandbox = usePreferences((s) => (kind === "codex" ? s.codexSandbox : s.claudeSandbox));
  const network = usePreferences((s) => s.codexSandboxNetwork);
  const setAutonomy = usePreferences((s) => s.setCliAutonomy);
  const setSandbox = usePreferences((s) => s.setCliSandbox);
  const [failedKind, setFailedKind] = useState<CliKind | null>(null);
  const failure = usePreferenceSaveFailed();
  useEffect(() => {
    if (!failure) setFailedKind(null);
  }, [failure]);
  if (!supportsAutonomy(kind)) return null;
  const setting = `${kind}FullAutonomy`;
  // The short note says where the agent runs: inside its sandbox, or with nothing holding it.
  const note = t(!description && checked && sandbox ? `settings.item.${sandboxKey}.compact`
    : `settings.item.${setting}.${description ? "description" : "compact"}`);
  const option = (key: string, value: boolean, change: (next: boolean) => void) => (
    <div className="cli-autonomy-option" data-setting-id={key}>
      <label className="cli-autonomy-label" htmlFor={`${id}-${key}`}>
        <input id={`${id}-${key}`} type="checkbox" checked={value} disabled={disabled}
          aria-describedby={`${id}-${key}-description`}
          onChange={(e) => change(e.target.checked)} />
        <span>{t(`settings.item.${key}.label`)}</span>
      </label>
      <p id={`${id}-${key}-description`} className="muted">{t(`settings.item.${key}.description`)}</p>
    </div>
  );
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
      {description && checked && option(sandboxKey, sandbox, (next) => setSandbox(sandboxKey, next))}
      {description && checked && kind === "codex" && sandbox
        && option("codexSandboxNetwork", network, (next) => setSandbox("codexSandboxNetwork", next))}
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
