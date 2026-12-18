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

import { memo, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../i18n";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import {
  OVERRIDABLE_ACTIONS,
  isReservedForTerminal,
  validateShortcutOverrides,
  type KeyBinding,
  type Platform,
  type ShortcutAction,
  type ShortcutOverrides,
} from "../terminal/shortcuts";
import { isPersistableShortcutCode, usePreferences } from "../../store/preferences";
import { ShortcutTable, shortcutBindingLabel, toastFocusShortcut } from "./ShortcutTable";
import { alternateShortcutKeys, shortcutHints } from "./shortcutHints";

// macOS 표기(⇧⌘P)와 키 이름(Cmd+Shift+P)을 같은 순서로 비교한다.
function searchText(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, "");
}

function keyText(text: string): string {
  return searchText(text)
    .replace(/⌘|command/g, "cmd").replace(/⇧/g, "shift").replace(/⌃|control/g, "ctrl")
    .replace(/arrowleft/g, "←").replace(/arrowright/g, "→")
    .replace(/arrowup/g, "↑").replace(/arrowdown/g, "↓")
    .replace(/pagedown/g, "pgdn").replace(/pageup/g, "pgup")
    .replace(/\+(?=.)/g, "").replace(/shiftcmd/g, "cmdshift");
}

export const ShortcutsPanel = memo(function ShortcutsPanel(props: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const hints = shortcutHints(props.platform);
  const overrides = usePreferences((s) => s.shortcutOverrides);
  const editorId = useId();
  const search = useRef<HTMLInputElement>(null);
  const compositionKeys = useCompositionKeys();
  const [query, setQuery] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const focusAfterEdit = useRef<HTMLElement | null>(null);
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);

  useEffect(() => {
    // 변경한 조합이 검색 결과에서 빠지면 키보드 초점을 검색창으로 돌린다.
    const target = focusAfterEdit.current;
    focusAfterEdit.current = null;
    if (target) (target.isConnected ? target : search.current)?.focus();
  }, [overrides]);

  function endCapture(): void {
    setCapturing(null);
    setCaptureError(null);
  }

  function recordKey(event: KeyboardEvent<HTMLButtonElement>): void {
    if (!capturing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      endCapture();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    // 변경 버튼을 연 Enter가 반복돼도 새 단축키로 기록하지 않는다.
    if (event.repeat) return;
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
    focusAfterEdit.current = event.currentTarget;
    usePreferences.getState().setShortcutOverride(capturing, binding);
    endCapture();
  }

  const persistedErrors = validateShortcutOverrides(overrides, props.platform);
  // 저장된 재정의가 어긋나면 위의 개수만으로는 어느 행을 되돌릴지 알 수 없다 — 그 행에 사유를 보인다.
  const persistedReason = new Map(persistedErrors);
  const labelFor = (action: ShortcutAction): string =>
    t(hints.find((hint) => hint.action === action)?.labelKey ?? "settings.shortcuts.default");
  const errorText = (error: OverrideError): string => t(error.key, { action: error.clash ? labelFor(error.clash) : "" });
  const term = searchText(query);
  const keyTerm = keyText(query);
  const matches = (text: string) => searchText(text).includes(term);
  const matchesKeys = (text: string) => keyText(text).includes(keyTerm);
  const showHelp = !changedOnly && (matches(t("menu.native.shortcuts")) || matches("?"));
  const toastKeys = toastFocusShortcut(overrides);
  const showToast = !changedOnly && toastKeys !== null &&
    (matches(t("settings.shortcuts.focusToast")) || matchesKeys(toastKeys));
  const visible = new Set(hints.filter(hint => {
    const action = hint.action;
    if (changedOnly && overrides[action] === undefined) return false;
    if (!term || matches(t(hint.labelKey)) || matchesKeys(hint.keys.join(""))) return true;
    // 확대는 숫자 패드의 +와 Shift를 누른 =도 받는다. 다른 단축키의 + 구분자는 그대로 둔다.
    if (action === "zoom-in" && /[+=]$/.test(keyTerm)) {
      const modifier = hint.keys[0];
      if (matchesKeys(modifier + "+") || matchesKeys(modifier + "Shift+") || matchesKeys(modifier + "Shift=")) return true;
    }
    // macOS의 Return 표기와 실제 키 코드 Enter를 모두 검색한다.
    if (hint.keys.at(-1) === "Return" && matchesKeys(hint.keys.slice(0, -1).join("") + hint.event.code)) return true;
    // macOS에서 한 행으로 표시하는 ⌘1–9도 개별 조합으로 찾을 수 있다.
    if (action === "select-tab" && /^(?:cmd)?[1-9]$/.test(keyTerm)) return true;
    const alternate = alternateShortcutKeys(action, props.platform);
    if (alternate && matchesKeys(alternate.join(""))) return true;
    const override = overrides[action];
    if (override === undefined) return false;
    const label = shortcutBindingLabel(action, props.platform, overrides, t("settings.shortcuts.passedThrough"));
    return matchesKeys(label) || (props.platform === "darwin" && override !== "pass" &&
      override.code === "Enter" && matchesKeys(label.replace(/Enter$/, "Return")));
  }).map(hint => hint.action));
  const count = visible.size + Number(showHelp) + Number(showToast);
  const editable = OVERRIDABLE_ACTIONS.filter(action => visible.has(action));
  const conflict = editable.find(action => persistedReason.has(action)) ?? persistedErrors[0]?.[0];
  function showConflict(action: ShortcutAction) {
    // 검색 결과에 충돌이 하나도 없을 때만 검색어를 지우고 새로 그린 행으로 이동한다.
    if (!visible.has(action)) flushSync(() => setQuery(""));
    const change = document.getElementById(`${editorId}-${action}-change`);
    const advanced = change?.closest("details");
    if (advanced) advanced.open = true;
    change?.focus();
  }
  return (
    <>
      <p className="muted">{t("settings.shortcuts.note")}</p>
      {conflict && <>
        <p className="setting-error" role="alert">
          {t("settings.shortcuts.persistedError", { count: persistedErrors.length })}
        </p>
        <button type="button" onClick={() => showConflict(conflict)}>{t("settings.shortcuts.showConflict")}</button>
      </>}
      <div className="shortcut-filter">
        <input ref={search} type="search" value={query} {...compositionKeys}
          aria-label={t("settings.shortcuts.filter")} placeholder={t("settings.shortcuts.filter")}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Escape" || !query || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) setQuery("");
          }} />
        <label><input type="checkbox" checked={changedOnly} onChange={event => setChangedOnly(event.target.checked)} />
          {t("settings.shortcuts.changedOnly")}</label>
      </div>
      <p role="status" className="muted">{count ? t("settings.shortcuts.count", { count }) : t("settings.shortcuts.noMatches")}</p>
      {count > 0 && <ShortcutTable platform={props.platform} visible={visible} showHelp={showHelp} showToast={showToast} />}

      <details className="shortcut-advanced" hidden={!editable.length}>
        <summary>{t("settings.shortcuts.advanced")}</summary>
        <p className="muted">{t("settings.shortcuts.advancedHint")}</p>
        <ul className="shortcut-override-list">
          {editable.map((action) => {
            const rowId = `${editorId}-${action}`;
            const changeId = `${rowId}-change`;
            const bindingId = `${rowId}-binding`;
            const recording = capturing === action;
            const stored = recording ? undefined : persistedReason.get(action);
            const errorId = recording ? `${rowId}-capture-error` : `${rowId}-stored-error`;
            const hasError = recording ? !!captureError : !!stored;
            return (
              <li key={action}>
                <span className="shortcut-override-action" id={rowId}>{labelFor(action)}</span>
                <span className="shortcut-override-binding" id={bindingId}>
                  {overrides[action] === undefined ? `${t("settings.shortcuts.default")} · ` : ""}{shortcutBindingLabel(action, props.platform, overrides, t("settings.shortcuts.passedThrough"))}
                  {overrides[action] !== undefined && <small>
                    {t("settings.shortcuts.default")} · {shortcutBindingLabel(action, props.platform, {}, "")}
                  </small>}
                </span>
                <button
                  id={changeId}
                  type="button"
                  aria-live="polite"
                  aria-atomic="true"
                  aria-labelledby={`${changeId} ${rowId}`}
                  aria-describedby={hasError ? `${bindingId} ${errorId}` : bindingId}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    setCapturing(action);
                    setCaptureError(null);
                  }}
                  onKeyDown={recording ? recordKey : undefined}
                  onBlur={recording ? endCapture : undefined}
                >
                  {recording ? (
                    <span className="shortcut-capturing">{t("settings.shortcuts.capturing")}</span>
                  ) : t("settings.shortcuts.change")}
                </button>
                {!recording && (
                  <>
                    <button
                      type="button"
                      id={`${rowId}-pass`}
                      aria-labelledby={`${rowId}-pass ${rowId}`}
                      aria-describedby={bindingId}
                      onClick={event => {
                        focusAfterEdit.current = event.currentTarget.ownerDocument.getElementById(changeId);
                        usePreferences.getState().setShortcutOverride(action, "pass");
                      }}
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
                        focusAfterEdit.current = event.currentTarget.ownerDocument.getElementById(changeId);
                        usePreferences.getState().setShortcutOverride(action, null);
                      }}
                    >
                      {t("settings.shortcuts.reset")}
                    </button>
                  </>
                )}
                {stored ? (
                  <p className="setting-error" id={errorId}>
                    {errorText(reasonError(stored))}
                  </p>
                ) : null}
                {/* 목록 맨 아래에 두면 긴 목록에서 화면 밖이라, 눌러도 아무 일 없는 것처럼 보였다. */}
                {recording && captureError ? (
                  <p className="setting-error" id={errorId} role="alert">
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
});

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
  if (!isPersistableShortcutCode(binding.code)) return { key: "settings.shortcuts.error.code" };
  if (isReservedForTerminal(binding)) return { key: "settings.shortcuts.error.reserved" };
  const candidate: ShortcutOverrides = { ...overrides };
  // 같은 액션의 기존 재정의를 교체할 때는 자기 자신과 충돌하지 않게 뺀다.
  delete candidate[action];
  const errors = validateShortcutOverrides({ ...candidate, [action]: binding }, platform);
  const own = errors.find(([errorAction]) => errorAction === action);
  return own ? reasonError(own[1]) : null;
}
