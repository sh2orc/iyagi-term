import { useI18n } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { bindingLabel, effectiveBinding, type Platform, type ShortcutAction, type ShortcutOverrides } from "../terminal/shortcuts";
import { shortcutHints } from "./shortcutHints";
import "./shortcutTable.css";

export function shortcutBindingLabel(action: ShortcutAction, platform: Platform, overrides: ShortcutOverrides, fallback: string) {
  const binding = effectiveBinding(action, platform, overrides);
  return binding ? bindingLabel(binding, platform) : fallback;
}

export function ShortcutTable({ platform }: { platform: Platform }) {
  const { t } = useI18n();
  const hints = shortcutHints(platform);
  const overrides = usePreferences(s => s.shortcutOverrides);
  return (
    <table className="shortcut-table" aria-label={t("menu.native.shortcuts")}>
      <thead>
        <tr>
          <th scope="col">{t("settings.shortcuts.action")}</th>
          <th scope="col">{t("settings.shortcuts.keys")}</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">{t("menu.native.shortcuts")} <small className="muted">{t("settings.shortcuts.outsideInput")}</small></th>
          <td><kbd>?</kbd></td>
        </tr>
        {hints.map((hint) => (
          <tr key={hint.action}>
            <th scope="row">
              {t(hint.labelKey)}
              {hint.requiresSelection ? (
                <small className="muted"> {t("settings.shortcuts.needsSelection")}</small>
              ) : null}
            </th>
            <td>
              {overrides[hint.action] ? shortcutBindingLabel(hint.action, platform, overrides, t("settings.shortcuts.passedThrough")) : hint.keys.map((key) => <kbd key={key}>{key}</kbd>)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
