import { useI18n } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { shortcutHint, type Platform, type ShortcutAction, type ShortcutOverrides } from "../terminal/shortcuts";
import { alternateShortcutKeys, shortcutHints, type ShortcutHint } from "./shortcutHints";
import "./shortcutTable.css";

// 재정의한 행도 기본 행·메뉴·툴팁과 같은 표기로 보인다(macOS는 ⇧⌘ 기호, 그 외는 Ctrl+Shift+…).
export function shortcutBindingLabel(action: ShortcutAction, platform: Platform, overrides: ShortcutOverrides, fallback: string) {
  const label = shortcutHint(action, platform, overrides) ?? fallback;
  const alternate = overrides[action] ? null : alternateShortcutKeys(action, platform);
  return alternate ? `${label} / ${alternate.join(platform === "darwin" ? "" : "+")}` : label;
}

function defaultKeys(hint: ShortcutHint, platform: Platform) {
  const alternate = alternateShortcutKeys(hint.action, platform);
  const keycaps = (keys: readonly string[]) => <span>{keys.map(key => <kbd key={key}>{key}</kbd>)}</span>;
  return <>{keycaps(hint.keys)}{alternate && <> / {keycaps(alternate)}</>}</>;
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
              {overrides[hint.action]
                ? shortcutBindingLabel(hint.action, platform, overrides, t("settings.shortcuts.passedThrough"))
                : defaultKeys(hint, platform)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
