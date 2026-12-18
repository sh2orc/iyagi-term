/**
 * 설정 행의 표현 부품 — 라벨/설명/컨트롤/되돌리기 배치를 한곳에 모은다.
 *
 * 모든 행이 같은 골격을 쓰므로 새 설정을 추가할 때 마크업을 다시 짤 일이
 * 없고, data-setting-id 덕에 검색 결과에서 그 행으로 바로 이동한다.
 * 저장 버튼은 없다 — 값은 바꾸는 즉시 적용·저장된다.
 */

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../i18n";
import type { SettingsItemDef } from "./schema";

export interface SettingRowProps {
  item: SettingsItemDef;
  /** 컨트롤을 라벨과 연결할 id(없으면 자동 생성). */
  controlId?: string;
  /** 기본값과 다른가 — 참이면 "기본값으로" 버튼이 나온다. */
  changed?: boolean;
  resetDisabled?: boolean;
  onReset?: () => void;
  /** 폼처럼 넓은 컨트롤은 라벨 아래 전체 폭으로 놓는다. */
  layout?: "inline" | "stacked";
  children: (controlId: string) => ReactNode;
}

export function SettingRow(props: SettingRowProps): JSX.Element {
  const { t } = useI18n();
  const generated = useId();
  const controlId = props.controlId ?? generated;
  const label = t(props.item.labelKey);
  const control = useRef<HTMLDivElement>(null);
  // "기본값으로"를 누르면 단추가 사라진다(changed가 false가 된다). 포커스가 body로 떨어져
  // 키보드 사용자가 처음부터 다시 탭하지 않도록, 되돌린 값을 바로 고칠 수 있는 컨트롤로 옮긴다.
  const reset = () => {
    // 초점이 돌아올 때 이전 값이 읽히지 않도록 기본값을 먼저 DOM에 반영한다.
    flushSync(() => props.onReset?.());
    control.current?.querySelector<HTMLElement>("input, select, textarea, button")?.focus();
  };
  return (
    <div
      className={`setting-row setting-row-${props.layout ?? "inline"}`}
      data-setting-id={props.item.id}
    >
      <div className="setting-text">
        <label className="setting-label" htmlFor={controlId}>
          {label}
        </label>
        <p className="setting-description">{t(props.item.descriptionKey)}</p>
      </div>
      <div className="setting-control" ref={control}>
        {props.children(controlId)}
        {props.changed && props.onReset ? (
          <button
            type="button"
            className="setting-reset"
            disabled={props.resetDisabled}
            aria-label={t("settings.resetItemAria", { label })}
            onClick={reset}
          >
            {t("settings.resetItem")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface SettingOption<T extends string> {
  value: T;
  label: string;
}

export function SettingSelect<T extends string>(props: {
  id: string;
  value: T;
  options: readonly SettingOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <select
      id={props.id}
      className="setting-select"
      value={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.target.value as T)}
    >
      {props.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export function SettingToggle(props: {
  id: string;
  /** 상태 문구까지 체크박스의 조작 영역으로 포함한다. */
  labelState?: boolean;
  checked: boolean;
  disabled?: boolean;
  describedBy?: string;
  onChange: (checked: boolean) => void;
  /** 켬/끔 옆에 붙는 짧은 상태 문구. */
  stateLabel: string;
}): JSX.Element {
  const Wrapper = props.labelState ? "label" : "span";
  return (
    <Wrapper className="setting-toggle">
      <input
        id={props.id}
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        aria-describedby={props.describedBy}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span className="setting-toggle-state" aria-hidden={props.labelState}>{props.stateLabel}</span>
    </Wrapper>
  );
}

/** 설정 화면 전환은 unmount로, 새로고침처럼 unmount가 보장되지 않는 경우는 pagehide로 저장한다. */
export function useCommitOnExit(commit: () => void): void {
  const latest = useRef(commit);
  latest.current = commit;
  useEffect(() => {
    const flush = () => latest.current();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);
}

/** 슬라이더 + 숫자 입력 한 쌍 — 대충 맞추기도, 정확히 넣기도 되게. */
export function SettingNumber(props: {
  id: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  ariaLabel: string;
  onChange: (value: number) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [invalid, setInvalid] = useState(false);
  const errorId = props.id + "-error";
  const commit = (raw: string): void => {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) props.onChange(parsed);
  };
  // 숫자 입력은 로컬 초안 — 한 글자마다 clamp되면 "12"가 9→92→24로 튄다.
  // blur/Enter에 확정하고 슬라이더는 즉시 반영한다.
  const [draft, setDraft] = useState(String(props.value));
  const unsaved = useRef<string | null>(null);
  useEffect(() => {
    setInvalid(false);
    setDraft(String(props.value));
    // 외부 값으로 표시를 덮었다면 사라질 때 예전 초안을 다시 적용하지 않는다.
    unsaved.current = null;
  }, [props.value]);
  useCommitOnExit(() => {
    const value = unsaved.current;
    unsaved.current = null;
    if (value?.trim()) commit(value);
  });
  const commitDraft = (input: HTMLInputElement): void => {
    if (!input.validity.valid) {
      setInvalid(true);
      return;
    }
    // Enter로 이미 확정했다면 포커스 이동으로 저장을 재시도하지 않는다.
    if (unsaved.current === null) return;
    unsaved.current = null;
    if (draft.trim() !== "") commit(draft);
    // clamp 결과가 현재 값과 같으면 effect가 돌지 않으므로 직접 되돌린다.
    setDraft(String(props.value));
  };
  return (
    <span className="setting-number">
      <input
        id={props.id}
        type="range"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={props.value}
        aria-label={props.ariaLabel}
        onChange={(event) => {
          const value = event.target.value;
          unsaved.current = null;
          setInvalid(false);
          setDraft(value);
          commit(value);
        }}
      />
      <input
        type="number"
        className="setting-number-input"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={draft}
        aria-label={props.ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          // 화면을 닫아도 범위나 간격을 벗어난 값을 저장하지 않는다.
          unsaved.current = event.target.validity.valid ? event.target.value : null;
          if (event.target.validity.valid) setInvalid(false);
        }}
        onBlur={event => commitDraft(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") commitDraft(event.currentTarget);
          if (event.key === "Escape" && (invalid || !event.currentTarget.validity.valid)) {
            event.preventDefault();
            unsaved.current = null;
            setInvalid(false);
            setDraft(String(props.value));
          }
        }}
      />
      {props.unit ? <span className="setting-unit">{props.unit}</span> : null}
      {invalid && <small className="setting-error" id={errorId} role="alert">
        {t("settings.number.invalid", { label: props.ariaLabel, min: props.min, max: props.max })}
      </small>}
    </span>
  );
}
