/**
 * 설정 → 단축키(W3-2 재정의 포함).
 *
 * - 기본표(읽기 전용)는 R1과 같다 — shortcutHints.test.ts가 표시된 조합이
 *   실제 mapShortcut 결과와 일치함을 지킨다.
 * - 그 아래 <details>로 접힌 "고급" 영역에서 액션별 바인딩을 재정의한다.
 *   토론 §2.4의 조건 4개: ① 바인딩 테이블만 사용자 소유(가드·repeat
 *   정책 불가침) ② 터미널 통과키(맨 Ctrl 조합·맨 키)는 예약 ③ 충돌
 *   검사(다른 재정의·기본표와) ④ 숨겨진 고급 + 기본 복원만.
 * - "통과(pass)" 재정의는 그 액션의 기본 조합을 터미널로 되돌려보낸다 —
 *   앱 조합을 셸에 돌려주고 싶은 사용자의 유일한 출구.
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../../i18n";
import {
  OVERRIDABLE_ACTIONS,
  bindingLabel,
  effectiveBinding,
  isReservedForTerminal,
  validateShortcutOverrides,
  type KeyBinding,
  type Platform,
  type ShortcutAction,
  type ShortcutOverrides,
} from "../terminal/shortcuts";
import { usePreferences } from "../../store/preferences";
import { shortcutHints } from "./shortcutHints";

export function ShortcutsPanel(props: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const hints = shortcutHints(props.platform);
  const overrides = usePreferences((s) => s.shortcutOverrides);
  const editorId = useId();
  const focusAfterReset = useRef<HTMLElement | null>(null);
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);

  useEffect(() => {
    // 복원된 조합이 설명에 반영된 뒤 같은 행으로 돌아간다.
    focusAfterReset.current?.focus();
    focusAfterReset.current = null;
  }, [overrides]);

  function endCapture(): void {
    setCapturing(null);
    setCaptureError(null);
  }

  function recordKey(event: KeyboardEvent<HTMLButtonElement>): void {
    if (!capturing) return;
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      endCapture();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      endCapture();
      return;
    }
    // 수정키 단독 입력은 조합이 아니므로 계속 기다린다.
    if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
    // Alt 조합은 터미널의 Meta로 남겨 둔다(앱이 받지 않는다). Alt를 빼고 저장하면 다른 조합이 된다.
    if (event.altKey) {
      setCaptureError(t("settings.shortcuts.error.reserved"));
      return;
    }
    const binding: KeyBinding = {
      code: event.code,
      ctrl: event.ctrlKey,
      meta: event.metaKey,
      shift: event.shiftKey,
    };
    const error = validateOverrideFor(capturing, binding, overrides, props.platform);
    if (error) {
      setCaptureError(errorText(error));
      return;
    }
    usePreferences.getState().setShortcutOverride(capturing, binding);
    endCapture();
  }

  const persistedErrors = validateShortcutOverrides(overrides, props.platform);
  // 저장된 재정의가 어긋나면 위의 개수만으로는 어느 행을 되돌릴지 알 수 없다 — 그 행에 사유를 보인다.
  const persistedReason = new Map(persistedErrors);
  const labelFor = (action: ShortcutAction): string =>
    t(hints.find((hint) => hint.action === action)?.labelKey ?? "settings.shortcuts.default");
  const errorText = (error: OverrideError): string => t(error.key, { action: error.clash ? labelFor(error.clash) : "" });
  const currentBindingLabel = (action: ShortcutAction): string => {
    const binding = effectiveBinding(action, props.platform, overrides);
    return binding ? bindingLabel(binding, props.platform) : t("settings.shortcuts.passedThrough");
  };

  return (
    <>
      <p className="muted">{t("settings.shortcuts.note")}</p>
      <table className="shortcut-table">
        <thead>
          <tr>
            <th scope="col">{t("settings.shortcuts.action")}</th>
            <th scope="col">{t("settings.shortcuts.keys")}</th>
          </tr>
        </thead>
        <tbody>
          {hints.map((hint) => (
            <tr key={hint.action}>
              <th scope="row">
                {t(hint.labelKey)}
                {hint.requiresSelection ? (
                  <small className="muted"> {t("settings.shortcuts.needsSelection")}</small>
                ) : null}
              </th>
              <td>
                {overrides[hint.action] ? currentBindingLabel(hint.action) : hint.keys.map((key) => <kbd key={key}>{key}</kbd>)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <details className="shortcut-advanced">
        <summary>{t("settings.shortcuts.advanced")}</summary>
        <p className="muted">{t("settings.shortcuts.advancedHint")}</p>
        {persistedErrors.length > 0 ? (
          <p className="setting-error" role="alert">
            {t("settings.shortcuts.persistedError", { count: persistedErrors.length })}
          </p>
        ) : null}
        <ul className="shortcut-override-list">
          {OVERRIDABLE_ACTIONS.map((action) => {
            const rowId = `${editorId}-${action}`;
            const changeId = `${rowId}-change`;
            const bindingId = `${rowId}-binding`;
            const recording = capturing === action;
            const stored = recording ? undefined : persistedReason.get(action);
            const storedErrorId = `${rowId}-stored-error`;
            return (
              <li key={action}>
                <span className="shortcut-override-action" id={rowId}>{labelFor(action)}</span>
                <span className="shortcut-override-binding" id={bindingId}>
                  {overrides[action] === undefined ? `${t("settings.shortcuts.default")} · ` : ""}{currentBindingLabel(action)}
                </span>
                <button
                  id={changeId}
                  type="button"
                  aria-labelledby={`${changeId} ${rowId}`}
                  aria-describedby={stored ? `${bindingId} ${storedErrorId}` : bindingId}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    setCapturing(action);
                    setCaptureError(null);
                  }}
                  onKeyDown={recording ? recordKey : undefined}
                  onBlur={recording ? endCapture : undefined}
                >
                  {recording ? (
                    <span className="shortcut-capturing" role="status">{t("settings.shortcuts.capturing")}</span>
                  ) : t("settings.shortcuts.change")}
                </button>
                {!recording && (
                  <>
                    <button
                      type="button"
                      id={`${rowId}-pass`}
                      aria-labelledby={`${rowId}-pass ${rowId}`}
                      aria-describedby={bindingId}
                      onClick={() => usePreferences.getState().setShortcutOverride(action, "pass")}
                    >
                      {t("settings.shortcuts.pass")}
                    </button>
                    <button
                      type="button"
                      id={`${rowId}-reset`}
                      aria-labelledby={`${rowId}-reset ${rowId}`}
                      aria-describedby={bindingId}
                      disabled={overrides[action] === undefined}
                      onClick={(event) => {
                        focusAfterReset.current = event.currentTarget.ownerDocument.getElementById(changeId);
                        usePreferences.getState().setShortcutOverride(action, null);
                      }}
                    >
                      {t("settings.shortcuts.reset")}
                    </button>
                  </>
                )}
                {stored ? (
                  <p className="setting-error" id={storedErrorId}>
                    {errorText(reasonError(stored))}
                  </p>
                ) : null}
                {/* 목록 맨 아래에 두면 긴 목록에서 화면 밖이라, 눌러도 아무 일 없는 것처럼 보였다. */}
                {recording && captureError ? (
                  <p className="setting-error" role="alert">
                    {captureError}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </details>
    </>
  );
}

/** 오류 사유의 i18n 키와, 충돌이면 이미 그 조합을 쓰는 동작. */
type OverrideError = { key: string; clash?: ShortcutAction };

/** validateShortcutOverrides의 사유("reserved", "conflicts:<동작>", "conflicts-default:<동작>") → 문구. */
function reasonError(reason: string): OverrideError {
  const [kind, clash] = reason.split(":");
  return kind.startsWith("conflicts")
    ? { key: "settings.shortcuts.error.conflicts", clash: clash as ShortcutAction }
    : { key: "settings.shortcuts.error.reserved" };
}

/** 저장 전 단일 후보 검증. */
function validateOverrideFor(
  action: ShortcutAction,
  binding: KeyBinding,
  overrides: ShortcutOverrides,
  platform: Platform,
): OverrideError | null {
  if (isReservedForTerminal(binding)) return { key: "settings.shortcuts.error.reserved" };
  const candidate: ShortcutOverrides = { ...overrides };
  // 같은 액션의 기존 재정의를 교체할 때는 자기 자신과 충돌하지 않게 뺀다.
  delete candidate[action];
  const errors = validateShortcutOverrides({ ...candidate, [action]: binding }, platform);
  const own = errors.find(([errorAction]) => errorAction === action);
  return own ? reasonError(own[1]) : null;
}
