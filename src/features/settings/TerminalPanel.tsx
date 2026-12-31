/**
 * 설정 → 터미널: 새 터미널이 시작하는 모습과 닫을 때의 동작.
 *
 * - 기본 글꼴 크기: 지금까지 pane zoom(Ctrl/Cmd +·-)으로만 바꿀 수 있었고
 *   재시작하면 13px로 돌아갔다. 여기 값이 새 pane의 시작 크기이자
 *   되돌리기(Cmd/Ctrl+0)의 기준점이다.
 * - 기본 셸: 헤더 드롭다운의 "기본으로"와 같은 값을 고른다.
 * - 사용자 셸: 탐지되지 않는 셸을 직접 등록한다(shellProfileStore.custom).
 * - 창 닫을 때 종료: 확인 대화상자의 "다시 묻지 않기"와 같은 값이다.
 */

import { useEffect, useId, useMemo, useRef } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../i18n";
import {
  CURSOR_STYLES,
  DEFAULT_PREFERENCES,
  IME_TOGGLE_MODES,
  MAX_BASE_FONT_SIZE,
  MAX_FONT_FAMILY_LENGTH,
  MAX_SCROLLBACK_LINES,
  MIN_BASE_FONT_SIZE,
  MIN_SCROLLBACK_LINES,
  QUIT_BEHAVIORS,
  sanitizeFontFamily,
  usePreferences,
  type ImeToggleMode,
  type PreferenceValues,
  type QuitBehavior,
} from "../../store/preferences";
import { useState } from "react";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import { detectShellProfiles } from "../terminal/shellDeps";
import { parseCommandArgs } from "../app/commandArgs";
import { AGENT_TINT_KEYS, tintedSurface, type AgentTintKey } from "../terminal/paneBackground";
import { checkFontStack, resolveDefaultFontFamily } from "../terminal/defaultFont";
import { resolveTheme, systemPrefersLight } from "../../app/theme";
import { terminalTheme } from "../terminal/terminalPalette";
import { customProfile, profileDisplayLabel, type ShellProfile } from "../terminal/shellProfiles";
import type { Platform } from "../terminal/shortcuts";
import { SettingNumber, SettingRow, SettingSelect, SettingToggle, useCommitOnExit } from "./controls";
import { itemsInGroup } from "./schema";
import { scrollbackMemoryMB, scrollbackNeedsWarning } from "./scrollbackEstimate";

const items = itemsInGroup("terminal");
const fontSizeItem = items.find((i) => i.id === "fontSize")!;
const fontFamilyItem = items.find((i) => i.id === "fontFamily")!;
const cursorStyleItem = items.find((i) => i.id === "cursorStyle")!;
const imeToggleItem = items.find((i) => i.id === "imeToggle")!;
const scrollbackItem = items.find((i) => i.id === "scrollback")!;
const osc52Item = items.find((i) => i.id === "osc52")!;
const copyOnSelectItem = items.find((i) => i.id === "copyOnSelect")!;
const gpuRendererItem = items.find((i) => i.id === "gpuRenderer")!;
const optionAsMetaItem = items.find((i) => i.id === "optionAsMeta")!;
const agentBackgroundsItem = items.find((i) => i.id === "agentBackgrounds")!;
const agentBackgroundColorsItem = items.find((i) => i.id === "agentBackgroundColors")!;
/** 색 고르기 행의 에이전트 이름 — 제품 이름이라 번역하지 않는다. */
const AGENT_TINT_LABELS: Record<AgentTintKey, string> = {
  claude: "Claude",
  zai: "Z.ai",
  minimax: "MiniMax",
  codex: "Codex",
  opencode: "OpenCode",
  kimi: "Kimi",
  mcode: "MiniMax Code",
};
const badgeItem = items.find((i) => i.id === "interventionTextBadge")!;
const defaultShellItem = items.find((i) => i.id === "defaultShell")!;
const customShellItem = items.find((i) => i.id === "customShell")!;
const terminateItem = items.find((i) => i.id === "terminateOnClose")!;
const quitItem = items.find((i) => i.id === "quitBehavior")!;

export function TerminalPanel(props: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const baseFontSize = usePreferences((s) => s.baseFontSize);
  const terminateOnClose = usePreferences((s) => s.terminateOnClose);
  const quitBehavior = usePreferences((s) => s.quitBehavior);
  const defaultProfileId = useShellProfileStore((s) => s.defaultProfileId);
  const shellSelectId = useId();
  const [shellSaveError, setShellSaveError] = useState<"storage" | "rejected" | null>(() =>
    useShellProfileStore.getState().hasUnsavedDefault() ? "storage" : null);
  // 사용자 셸 목록을 저장하면 기본 셸도 함께 기록된다. 다른 창의 변경으로 거절된 선택은 별개다.
  const shellSaveFailed = shellSaveError === "rejected" ||
    (shellSaveError === "storage" && useShellProfileStore.getState().hasUnsavedDefault());
  const saveShell = (id: string | null) => {
    const saved = useShellProfileStore.getState().setDefault(id);
    setShellSaveError(saved ? null : useShellProfileStore.getState().hasUnsavedDefault() ? "storage" : "rejected");
    return saved;
  };
  const custom = useShellProfileStore((s) => s.custom);
  const [builtin, setBuiltin] = useState<ShellProfile[]>([]);

  useEffect(() => {
    let alive = true;
    void detectShellProfiles(props.platform).then((profiles) => {
      if (alive) setBuiltin(profiles);
    });
    return () => {
      alive = false;
    };
  }, [props.platform]);

  const shells = [...builtin, ...custom];

  const fontFamily = usePreferences((s) => s.fontFamily);
  // 입력 중에는 로컬 초안 — 저장 시점의 정리(trim·레거시 스택→자동)가
  // 타이핑 중 공백("Courier New")을 먹지 않게 blur/Enter에 확정한다.
  const [fontDraft, setFontDraft] = useState(fontFamily ?? "");
  const fontTooLong = fontDraft.trim().length > MAX_FONT_FAMILY_LENGTH;
  const pendingFont = useRef<string | null>(null);
  const previewFont = useMemo(() => sanitizeFontFamily(fontDraft) ?? resolveDefaultFontFamily(), [fontDraft]);
  useEffect(() => {
    pendingFont.current = null;
    setFontDraft(fontFamily ?? "");
  }, [fontFamily]);
  // 메뉴로 화면을 바꾸면 blur 없이 설정이 닫힌다. 빈 문자열도 자동 글꼴로 되돌리는 입력이다.
  useCommitOnExit(() => {
    const draft = pendingFont.current;
    pendingFont.current = null;
    if (draft !== null && draft.trim().length <= MAX_FONT_FAMILY_LENGTH) usePreferences.getState().setFontFamily(draft);
  });
  const commitFontFamily = (): void => {
    if (pendingFont.current === null || fontTooLong) return;
    pendingFont.current = null;
    usePreferences.getState().setFontFamily(fontDraft);
    setFontDraft(usePreferences.getState().fontFamily ?? "");
  };
  // 확정한 목록에서 이 컴퓨터에 없는 글꼴 — 오타 하나로 터미널이 비고정폭 기본 글꼴로 떨어져도 예전에는 아무 표시가 없었다.
  const savedFontCheck = useMemo(() => (fontFamily ? checkFontStack(fontFamily) : null), [fontFamily]);
  const fontCheck = fontDraft.trim() === fontFamily ? savedFontCheck : null;
  const fontNoneInstalled = fontCheck !== null && fontCheck.missing.length === fontCheck.named.length;
  const cursorStyle = usePreferences((s) => s.cursorStyle);
  const imeToggle = usePreferences((s) => s.imeToggle);
  const scrollbackLines = usePreferences((s) => s.scrollbackLines);
  const osc52Write = usePreferences((s) => s.osc52Write);
  const copyOnSelect = usePreferences((s) => s.copyOnSelect);
  const gpuRenderer = usePreferences((s) => s.gpuRenderer);
  const optionAsMeta = usePreferences((s) => s.optionAsMeta);
  const agentBackgrounds = usePreferences((s) => s.agentBackgrounds);
  const agentBackgroundColors = usePreferences((s) => s.agentBackgroundColors);
  // 미리보기는 지금 테마 기준이다 — 밝은 테마도 어두운 테마와 같은 면이
  // 나오지만, 더 어두운 테마를 쓰면 면도 그만큼 더 어두워진다.
  const themePreference = usePreferences((s) => s.theme);
  const { background: themeBackground, foreground: themeForeground } = terminalTheme(
    resolveTheme(themePreference, systemPrefersLight()),
  );
  const interventionTextBadge = usePreferences((s) => s.interventionTextBadge);

  return (
    <>
      {/* 글꼴 크기가 맨 위다(묶음 설명·schema 순서) — 개입 배지 아래 12번째 줄에 있어 창 아래로 스크롤해야 찾았다. */}
      <SettingRow
        item={fontSizeItem}
        changed={baseFontSize !== DEFAULT_PREFERENCES.baseFontSize}
        onReset={() => usePreferences.getState().resetPreference("baseFontSize")}
      >
        {(id) => (
          <SettingNumber
            id={id}
            value={baseFontSize}
            min={MIN_BASE_FONT_SIZE}
            max={MAX_BASE_FONT_SIZE}
            unit={t("settings.item.fontSize.unit")}
            ariaLabel={t(fontSizeItem.labelKey)}
            onChange={(value) => usePreferences.getState().setBaseFontSize(value)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={fontFamilyItem}
        changed={fontFamily !== DEFAULT_PREFERENCES.fontFamily}
        onReset={() => usePreferences.getState().resetPreference("fontFamily")}
      >
        {(id) => (
          <span className="setting-font-family">
            <input
              id={id}
              className="setting-input"
              aria-label={t(fontFamilyItem.labelKey)}
              aria-invalid={fontTooLong || undefined}
              aria-describedby={fontTooLong ? `${id}-length` : fontCheck?.missing.length ? `${id}-missing` : undefined}
              value={fontDraft}
              placeholder={'Consolas, Menlo, "Nanum Gothic Coding", monospace'}
              onChange={(e) => {
                pendingFont.current = e.target.value;
                setFontDraft(e.target.value);
              }}
              onBlur={commitFontFamily}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === "Enter") commitFontFamily();
              }}
            />
            {fontTooLong ? (
              <small id={`${id}-length`} className="setting-error" role="alert">
                {t("settings.item.fontFamily.tooLong", { max: MAX_FONT_FAMILY_LENGTH })}
              </small>
            ) : fontCheck?.missing.length ? (
              <small
                id={`${id}-missing`}
                className={`setting-hint${fontNoneInstalled ? " setting-hint-warn" : ""}`}
                role="status"
                data-testid="font-family-missing"
              >
                {t(fontNoneInstalled ? "settings.item.fontFamily.noneInstalled" : "settings.item.fontFamily.missing", {
                  list: fontCheck.missing.join(", "),
                })}
              </small>
            ) : null}
          </span>
        )}
      </SettingRow>

      <div className="setting-font-preview" title={previewFont}
        style={{ fontFamily: previewFont, fontSize: baseFontSize, background: themeBackground, color: themeForeground }}>
        $ echo "한글 AaZz 0O 1Il 0123456789" → [OK]
      </div>

      <SettingRow
        item={cursorStyleItem}
        changed={cursorStyle !== DEFAULT_PREFERENCES.cursorStyle}
        onReset={() => usePreferences.getState().resetPreference("cursorStyle")}
      >
        {(id) => (
          <SettingSelect<PreferenceValues["cursorStyle"]>
            id={id}
            value={cursorStyle}
            options={CURSOR_STYLES.map((style) => ({
              value: style as PreferenceValues["cursorStyle"],
              label: t(`settings.item.cursorStyle.${style}`),
            }))}
            onChange={(value) => usePreferences.getState().setCursorStyle(value)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={imeToggleItem}
        changed={imeToggle !== DEFAULT_PREFERENCES.imeToggle}
        onReset={() => usePreferences.getState().resetPreference("imeToggle")}
      >
        {(id) => (
          <SettingSelect<ImeToggleMode>
            id={id}
            value={imeToggle}
            options={IME_TOGGLE_MODES.map((mode) => ({
              value: mode,
              label: t(`settings.item.imeToggle.${mode}`),
            }))}
            onChange={(value) => usePreferences.getState().setImeToggle(value)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={scrollbackItem}
        changed={scrollbackLines !== DEFAULT_PREFERENCES.scrollbackLines}
        onReset={() => usePreferences.getState().resetPreference("scrollbackLines")}
      >
        {(id) => (
          <span className="setting-scrollback">
            <SettingNumber
              id={id}
              value={scrollbackLines}
              min={MIN_SCROLLBACK_LINES}
              max={MAX_SCROLLBACK_LINES}
              unit={t("settings.item.scrollback.unit")}
              ariaLabel={t(scrollbackItem.labelKey)}
              onChange={(value) => usePreferences.getState().setScrollbackLines(value)}
            />
            {/* 메모리 어림(셀당 약 12바이트 × 200열) — 2만 줄을 넘기면 경고로 바꾼다. */}
            <small
              className={`setting-hint${scrollbackNeedsWarning(scrollbackLines) ? " setting-hint-warn" : ""}`}
              data-testid="scrollback-estimate"
              title={scrollbackNeedsWarning(scrollbackLines) ? t("settings.item.scrollback.warn") : undefined}
            >
              {t("settings.item.scrollback.estimate", { mb: scrollbackMemoryMB(scrollbackLines) })}
              {scrollbackNeedsWarning(scrollbackLines) ? ` — ${t("settings.item.scrollback.warn")}` : null}
            </small>
          </span>
        )}
      </SettingRow>

      <SettingRow
        item={osc52Item}
        changed={osc52Write}
        onReset={() => usePreferences.getState().resetPreference("osc52Write")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={osc52Write}
            stateLabel={t(osc52Write ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setOsc52Write(checked)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={copyOnSelectItem}
        changed={copyOnSelect !== DEFAULT_PREFERENCES.copyOnSelect}
        onReset={() => usePreferences.getState().resetPreference("copyOnSelect")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={copyOnSelect}
            stateLabel={t(copyOnSelect ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setCopyOnSelect(checked)}
          />
        )}
      </SettingRow>

      {props.platform === "darwin" ? (
        <SettingRow
          item={optionAsMetaItem}
          changed={optionAsMeta !== DEFAULT_PREFERENCES.optionAsMeta}
          onReset={() => usePreferences.getState().resetPreference("optionAsMeta")}
        >
          {(id) => (
            <SettingToggle
              labelState
              id={id}
              checked={optionAsMeta}
              stateLabel={t(optionAsMeta ? "settings.on" : "settings.off")}
              onChange={(checked) => usePreferences.getState().setOptionAsMeta(checked)}
            />
          )}
        </SettingRow>
      ) : null}

      <SettingRow
        item={gpuRendererItem}
        changed={gpuRenderer !== DEFAULT_PREFERENCES.gpuRenderer}
        onReset={() => usePreferences.getState().resetPreference("gpuRenderer")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={gpuRenderer}
            stateLabel={t(gpuRenderer ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setGpuRenderer(checked)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={agentBackgroundsItem}
        changed={agentBackgrounds !== DEFAULT_PREFERENCES.agentBackgrounds}
        onReset={() => usePreferences.getState().resetPreference("agentBackgrounds")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={agentBackgrounds}
            stateLabel={t(agentBackgrounds ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setAgentBackgrounds(checked)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={agentBackgroundColorsItem}
        layout="stacked"
        changed={AGENT_TINT_KEYS.some(
          (key) => agentBackgroundColors[key] !== DEFAULT_PREFERENCES.agentBackgroundColors[key],
        )}
        onReset={() => usePreferences.getState().resetPreference("agentBackgroundColors")}
      >
        {() => (
          <div className="agent-tint-row">
            {AGENT_TINT_KEYS.map((key) => (
              <label key={key} className="agent-tint">
                <span>{AGENT_TINT_LABELS[key]}</span>
                <input
                  type="color"
                  className="setting-color"
                  aria-label={`${t(agentBackgroundColorsItem.labelKey)} — ${AGENT_TINT_LABELS[key]}`}
                  value={agentBackgroundColors[key]}
                  onChange={(event) =>
                    usePreferences.getState().setAgentBackgroundColor(key, event.target.value)
                  }
                />
                {/* 고른 색이 아니라 '실제로 칠해질 배경'을 보여 준다 — 색조에서
                    색상·채도만 쓰고 밝기는 어두운 면에서 오므로 둘이 다르다. */}
                <span
                  className="agent-tint-preview"
                  aria-hidden="true"
                  style={{ background: tintedSurface(themeBackground, agentBackgroundColors[key]) }}
                />
              </label>
            ))}
          </div>
        )}
      </SettingRow>

      <SettingRow
        item={badgeItem}
        changed={interventionTextBadge}
        onReset={() => usePreferences.getState().resetPreference("interventionTextBadge")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={interventionTextBadge}
            stateLabel={t(interventionTextBadge ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setInterventionTextBadge(checked)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={defaultShellItem}
        controlId={shellSelectId}
        changed={defaultProfileId !== null}
        onReset={() => saveShell(null)}
      >
        {(id) => (
          <SettingSelect
            id={id}
            value={defaultProfileId ?? "__auto__"}
            options={[
              { value: "__auto__", label: t("settings.item.defaultShell.auto") },
              ...shells.map((profile) => ({
                value: profile.id,
                label: profileDisplayLabel(profile, t),
              })),
            ]}
            onChange={(value) => saveShell(value === "__auto__" ? null : value)}
          />
        )}
      </SettingRow>

      {shellSaveFailed && (
        <p className="setting-error" role="alert">
          {t("terminal.select.saveFailed")}{" "}
          <button type="button" tabIndex={0} onClick={() => {
            if (saveShell(defaultProfileId)) document.getElementById(shellSelectId)?.focus();
          }}>{t("settings.retrySave")}</button>
        </p>
      )}

      <SettingRow item={customShellItem} layout="stacked">
        {(id) => <CustomShells inputId={id} custom={custom} />}
      </SettingRow>

      <SettingRow
        item={terminateItem}
        changed={terminateOnClose}
        onReset={() => usePreferences.getState().resetPreference("terminateOnClose")}
      >
        {(id) => (
          <SettingToggle
            labelState
            id={id}
            checked={terminateOnClose}
            stateLabel={t(terminateOnClose ? "settings.on" : "settings.off")}
            onChange={(checked) => usePreferences.getState().setTerminateOnClose(checked)}
          />
        )}
      </SettingRow>

      <SettingRow
        item={quitItem}
        changed={quitBehavior !== DEFAULT_PREFERENCES.quitBehavior}
        onReset={() => usePreferences.getState().resetPreference("quitBehavior")}
      >
        {(id) => (
          <SettingSelect<QuitBehavior>
            id={id}
            value={quitBehavior}
            options={QUIT_BEHAVIORS.map((behavior) => ({
              value: behavior,
              label: t(`settings.item.quitBehavior.${behavior}`),
            }))}
            onChange={(value) => usePreferences.getState().setQuitBehavior(value)}
          />
        )}
      </SettingRow>
    </>
  );
}

/** 사용자 셸 추가/삭제 — 이름과 실행 파일 경로만 있으면 목록에 들어간다. */
function CustomShells(props: { inputId: string; custom: ShellProfile[] }): JSX.Element {
  const { t } = useI18n();
  const [failedRemoval, setFailedRemoval] = useState<ShellProfile | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<ShellProfile | null>(null);
  const [label, setLabel] = useState("");
  const [program, setProgram] = useState("");
  const [argv, setArgv] = useState("");
  const [error, setError] = useState<"invalid" | "invalidArgs" | "duplicate" | null>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const programRef = useRef<HTMLInputElement>(null);
  const argvRef = useRef<HTMLInputElement>(null);
  // 목록 단추를 누른 수단은 pointerdown에서 읽는다 — WebKit은 두드림의 클릭을 mouse로 알린다.
  const listPointer = useRef("");
  const listTapAt = useRef(-Infinity);
  const errorId = `${props.inputId}-error`;
  const labelInvalid = error === "invalid" ? !label.trim()
    : error === "duplicate" && props.custom.some(profile => profile.label === label.trim());
  const programInvalid = error === "invalid" && !program.trim();
  const argsInvalid = error === "invalidArgs";
  const errorProps = (invalid: boolean) => invalid
    ? { "aria-invalid": true, "aria-describedby": errorId } : {};

  const add = (): void => {
    const trimmedLabel = label.trim();
    const trimmedProgram = program.trim();
    if (!trimmedLabel || !trimmedProgram) {
      setError("invalid");
      (trimmedLabel ? programRef : labelRef).current?.focus();
      return;
    }
    let args: string[];
    try {
      args = parseCommandArgs(argv);
    } catch {
      setError("invalidArgs");
      argvRef.current?.focus();
      return;
    }
    const profile = customProfile(trimmedLabel, trimmedProgram, args);
    if (!useShellProfileStore.getState().addCustom(profile)) {
      setError("duplicate");
      labelRef.current?.focus();
      return;
    }
    setError(null);
    setLabel("");
    setProgram("");
    setArgv("");
  };

  return (
    <div className="custom-shells">
      <div className="custom-shell-form">
        <label>
          <span>{t("settings.customShell.labelField")}</span>
          <input ref={labelRef} id={props.inputId} {...errorProps(labelInvalid)}
            value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label>
          <span>{t("settings.customShell.programField")}</span>
          <input ref={programRef} {...errorProps(programInvalid)}
            value={program} onChange={(e) => setProgram(e.target.value)} />
        </label>
        <label>
          <span>{t("settings.customShell.argvField")}</span>
          <input ref={argvRef} {...errorProps(argsInvalid)} value={argv} onChange={(e) => {
            setArgv(e.target.value);
            if (!argsInvalid) return;
            try {
              parseCommandArgs(e.target.value);
              setError(null);
            } catch {
              // 수정 중에도 인자 구문이 잘못되어 있으면 안내를 유지한다.
            }
          }} />
        </label>
        <button type="button" onClick={add}>
          {t("settings.customShell.add")}
        </button>
      </div>
      {error && (labelInvalid || programInvalid || argsInvalid) ? (
        <p id={errorId} className="setting-error" role="alert">
          {t(`settings.customShell.${error}`)}
        </p>
      ) : null}
      {props.custom.length === 0 ? (
        <p className="muted">{t("settings.customShell.empty")}</p>
      ) : (
        <ul className="custom-shell-list" onKeyDown={event => {
          // 삭제·취소·삭제 확인은 새로 누른 것만 받는다 — 길게 누른 Enter의 반복이 확인을 여닫지 않게 한다.
          if (event.key === "Enter" && event.repeat) event.preventDefault();
          // 삭제 확인 중의 Esc는 설정을 닫지 않고 확인만 취소한다 — 사라지는 확인 단추에 있던 초점은 그 줄의 삭제 단추로 옮긴다.
          if (!pendingRemoval || event.key !== "Escape") return;
          event.preventDefault();
          (event.target as Element).closest("li")?.querySelector("button")?.focus();
          setPendingRemoval(null);
        }}
          onPointerDownCapture={event => { listPointer.current = event.pointerType; }}
          onClickCapture={event => {
            // 더블클릭의 둘째 클릭도 같다 — 방금 연 확인을 도로 닫거나, 삭제로 그 자리에 올라온 다른 셸의 삭제를 누르지 않게 한다.
            // shortcut: 터치는 둘째 두드림이 누름 횟수 1로 오기도 해(WebKit) 0.5초 안의 새 두드림도 받지 않는다, 횟수 2로 알리면 뺀다.
            const tap = event.detail > 0 && listPointer.current === "touch";
            if (event.detail > 1 || (tap && event.timeStamp - listTapAt.current < 500)) event.stopPropagation();
            else listTapAt.current = tap ? event.timeStamp : -Infinity;
          }}>
          {props.custom.map((profile) => (
            <li key={profile.id}>
              <span className="custom-shell-name">{profile.label}</span>
              <code>{[profile.program, ...profile.argv].join(" ")}</code>
              <button
                type="button"
                aria-label={pendingRemoval === profile ? undefined : t("settings.customShell.removeAria").replace("{label}", profile.label)}
                // 목록 밖에서 누른 Esc는 설정 화면이 이 표시로 취소 단추를 찾아 누른다(SettingsPage).
                aria-keyshortcuts={pendingRemoval === profile ? "Escape" : undefined}
                onClick={event => {
                  // WebKit에서도 마우스로 시작한 삭제 확인을 Esc로 취소할 수 있게 한다.
                  if (pendingRemoval !== profile) event.currentTarget.focus({ preventScroll: true });
                  setPendingRemoval(pendingRemoval === profile ? null : profile);
                }}
              >
                {pendingRemoval === profile ? t("settings.cancel") : t("settings.customShell.remove")}
              </button>
              {pendingRemoval === profile && (
                <button type="button" style={{ flexBasis: "100%" }}
                  aria-label={`${t("settings.customShell.confirmRemove")} · ${profile.label}`}
                  onClick={event => {
                    const confirm = event.currentTarget;
                    const restoreFocus = confirm.ownerDocument.activeElement === confirm;
                    const remove = confirm.previousElementSibling;
                    // 저장 실패 시 ‘취소’가 셸 이름을 포함한 삭제 버튼으로 바뀐 뒤 초점을 돌린다.
                    flushSync(() => {
                      setPendingRemoval(null);
                      setFailedRemoval(useShellProfileStore.getState().removeCustom(profile.id) ? null : profile);
                    });
                    if (restoreFocus) {
                      (remove instanceof HTMLButtonElement && remove.isConnected ? remove : labelRef.current)?.focus();
                    }
                  }}>
                  {t("settings.customShell.confirmRemove")}
                </button>
              )}
              {failedRemoval === profile && (
                <span className="setting-error" role="alert">{t("settings.customShell.removeFailed")}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
