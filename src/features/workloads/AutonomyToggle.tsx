import { useId } from "react";
import { useI18n } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import type { CliKind } from "../profiles/types";
import { autonomyEnabled, supportsAutonomy } from "./autonomy";
import "./autonomy.css";

export function AutonomyToggle({ kind, description = false, disabled = false }: {
  kind: CliKind; description?: boolean; disabled?: boolean;
}): JSX.Element | null {
  const { t } = useI18n();
  const id = useId();
  const checked = usePreferences((s) => autonomyEnabled(kind, s));
  const setAutonomy = usePreferences((s) => s.setCliAutonomy);
  if (!supportsAutonomy(kind)) return null;
  const setting = `${kind}FullAutonomy`;
  const note = t(`settings.item.${setting}.description`);
  return (
    <div className="cli-autonomy" data-setting-id={setting}>
      {/* Without the visible note (quick-start cards) what "full autonomy" skips still reaches hover and screen readers. */}
      <label className="cli-autonomy-label" htmlFor={id} title={description ? undefined : note}>
        <input id={id} type="checkbox" checked={checked} disabled={disabled}
          aria-describedby={`${id}-description`}
          onChange={(e) => setAutonomy(kind, e.target.checked)} />
        <span>{t(`settings.item.${setting}.label`)}</span>
      </label>
      <p id={`${id}-description`} className="muted" hidden={!description}>{note}</p>
    </div>
  );
}
