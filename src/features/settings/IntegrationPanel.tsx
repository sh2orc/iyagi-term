/** CLI integrations. Settings-file mutations always require an explicit click. */

import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { isTauri, tauriIpcAdapter } from "../bridge/ipc";
import { confirmationKeys, dismissConfirmation, showConfirmation } from "../../app/dialogFocus";
import { useI18n } from "../../i18n";
import {
  isValidZaiMainModel,
  MINIMAX_MAIN_MODELS,
  normalizeZaiMainModel,
  usePreferences,
  ZAI_HAIKU_MODEL,
  ZAI_MAIN_MODEL_MAX_LENGTH,
  ZAI_MAIN_MODELS,
} from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import {
  addedLines,
  classifyHooksStatus,
  manualSnippet,
  type HookCli,
  type HooksStatus,
} from "../profiles/hooksIntegration";
import {
  applyClaudeUsage,
  getClaudeUsageStatus,
  getKimiKeyStatus,
  getMinimaxKeyStatus,
  getZaiKeyStatus,
  refreshUsageSoon,
  removeClaudeUsage,
  removeKimiKey,
  removeMinimaxKey,
  removeZaiKey,
  saveKimiKey,
  saveMinimaxKey,
  saveZaiKey,
} from "../subscriptions/client";
import type { ApiKeyStatus, ClaudeUsageStatus } from "../subscriptions/types";

import { AutonomyToggle } from "../workloads/AutonomyToggle";
import { ControllerContext } from "../../app/controllerContext";
import type { GatewayPolicy } from "../../generated/GatewayPolicy";
import type { GatewayPolicyParams } from "../../generated/GatewayPolicyParams";
import type { GatewayStatus } from "../../generated/GatewayStatus";
import type { GatewayPoolStrategy } from "../../generated/GatewayPoolStrategy";
import { RpcClientError } from "../daemon/client";
import type { SessionController } from "../terminal/sessionController";
import {
  addZaiKeyPoolKey,
  listZaiKeyPool,
  removeZaiKeyPoolKey,
  type PoolKeyView,
} from "../subscriptions/client";


export function IntegrationPanel({ active = true }: { active?: boolean }): JSX.Element {
  const { t } = useI18n();
  return (
    <>
      <AutonomyToggle kind="claude" description />
      <AutonomyToggle kind="codex" description />
      <AutomationFullAccessToggle />
      <section className="integration-block" data-setting-id="codexUsage">
        <h2>{t("settings.item.codexUsage.label")}</h2>
        <p>{t("settings.item.codexUsage.description")}</p>
        <button type="button" onClick={refreshUsageSoon}>{t("settings.usage.refresh")}</button>
      </section>
      <ClaudeUsagePanel />
      <ZaiPanel />
      <ApiKeyPanel id="kimi" getStatus={getKimiKeyStatus} saveKey={saveKimiKey} removeKey={removeKimiKey} />
      <ApiKeyPanel id="minimax" getStatus={getMinimaxKeyStatus} saveKey={saveMinimaxKey} removeKey={removeMinimaxKey}
        onRemoved={() => {
          // 키가 없으면 라우팅도 끈다(데몬이 minimax_key_missing으로 거절하기 전에).
          const prefs = usePreferences.getState();
          if (prefs.claudeProvider === "minimax-m-plan") prefs.setClaudeProvider("anthropic");
        }}>
        {(key) => <MinimaxRoute {...key} />}
      </ApiKeyPanel>
      <GatewayCards active={active} />
      <HooksPanel
        cli="claude"
        settingId="claudeHooks"
        i18nPrefix="settings.hooks"
        statusCommand="claude_hooks_status"
        applyCommand="claude_hooks_apply"
        removeCommand="claude_hooks_remove"
        fallbackCommand="iyagi-termd hook"
      />
      <HooksPanel
        cli="codex"
        settingId="codexHooks"
        i18nPrefix="settings.codexHooks"
        statusCommand="codex_hooks_status"
        applyCommand="codex_hooks_apply"
        removeCommand="codex_hooks_remove"
        fallbackCommand="iyagi-termd hook --agent codex"
      />
    </>
  );
}

/**
 * 새 자동 입력 규칙의 FULL ACCESS 기본값. 규칙 하나를 고치는 자리가 아니라 "앞으로 만들 규칙이
 * 어디서 시작하는지"만 정한다 — 저장된 규칙의 `spec.full_access`는 언제나 그 규칙이 이긴다.
 */
function AutomationFullAccessToggle(): JSX.Element {
  const { t } = useI18n();
  const id = useId();
  const checked = usePreferences((s) => s.automationFullAccess);
  const setValue = usePreferences((s) => s.setAutomationFullAccess);
  const setting = "automationFullAccess";
  return (
    <div className="cli-autonomy" data-setting-id={setting}>
      <label className="cli-autonomy-label" htmlFor={id}>
        <input id={id} type="checkbox" checked={checked}
          aria-describedby={`${id}-description`}
          onChange={(e) => setValue(e.target.checked)} />
        <span>{t(`settings.item.${setting}.label`)}</span>
      </label>
      <p id={`${id}-description`} className="muted">{t(`settings.item.${setting}.description`)}</p>
    </div>
  );
}

function ClaudeUsagePanel(): JSX.Element {
  const { t } = useI18n();
  const available = isTauri();
  const [status, setStatus] = useState<ClaudeUsageStatus | null>(null);
  const actionPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (busy || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) actionButton.current?.focus();
  }, [busy, status, error]);

  const refresh = useCallback(async () => {
    if (!available) return;
    restoreFocus.current = document.activeElement === actionButton.current;
    setBusy(true);
    setError(null);
    try { setStatus(await getClaudeUsageStatus()); }
    catch (value) { setError(errorText(value)); }
    finally { setBusy(false); }
  }, [available]);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (action: "apply" | "remove") => {
    if (actionPending.current) return;
    actionPending.current = true;
    restoreFocus.current = document.activeElement === actionButton.current;
    setBusy(true);
    setError(null);
    try {
      setStatus(await (action === "apply" ? applyClaudeUsage() : removeClaudeUsage()));
      refreshUsageSoon();
    } catch (value) { setError(errorText(value)); }
    finally {
      actionPending.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="integration-block" data-setting-id="claudeUsage">
      <h2>{t("settings.item.claudeUsage.label")}</h2>
      <p>{t("settings.item.claudeUsage.description")}</p>
      {available && status && <p role="status">
        {busy ? t("settings.hooks.busy") : error === null && t(status.active ? "settings.claudeUsage.active" : "settings.claudeUsage.inactive")}
      </p>}
      {!available ? (
        <p className="muted">{t("settings.usage.desktopOnly")}</p>
      ) : status === null ? (
        error === null
          ? <p className="muted" role="status">{t("settings.hooks.busy")}</p>
          : <button ref={actionButton} type="button" onClick={() => void refresh()}>{t("settings.hooks.refresh")}</button>
      ) : status.active ? (
        <button ref={actionButton} type="button" disabled={busy} onClick={() => void run("remove")}>{t("settings.claudeUsage.remove")}</button>
      ) : (
        <>
          {status.proposed ? (
            <>
              <p>{t("settings.claudeUsage.preview")}</p>
              <pre className="hooks-diff">{claudeUsagePreview(status)}</pre>
            </>
          ) : null}
          <p className="muted">{t("settings.claudeUsage.consent")}</p>
          <button ref={actionButton} type="button" className="primary" disabled={busy} onClick={() => void run("apply")}>
            {t("settings.claudeUsage.apply")}
          </button>
        </>
      )}
      {error !== null && (
        <p className="setting-error" role="alert">
          {error.trim() ? t("settings.usage.error", { message: error }) : t("settings.claudeUsage.unknownError")}
        </p>
      )}
    </section>
  );
}

function claudeUsagePreview(status: ClaudeUsageStatus): string {
  // proposed에는 사용자 설정 전체가 포함되므로 변경할 statusLine만 표시한다.
  try {
    const line = JSON.parse(status.proposed ?? "{}").statusLine;
    if (line) return `+ "statusLine": ${JSON.stringify(line, null, 2)}`;
  } catch {
    // 설정 미리보기를 읽지 못해도 연결 명령은 확인할 수 있게 한다.
  }
  return `+ ${status.command}`;
}

/** 주 모델 프리셋의 표시 이름(제품명이라 번역하지 않는다). */
const ZAI_MODEL_LABELS: Readonly<Record<string, string>> = {
  "glm-5.3[1m]": "GLM-5.3",
  "glm-5.3-flash[1m]": "GLM-5.3-Flash",
  "glm-5.4[1m]": "GLM-5.4",
};

/** 주 모델 `<select>`의 "직접 입력" 항목 값(모델 id는 `glm`으로 시작하므로 겹치지 않는다). */
const ZAI_CUSTOM_MODEL = "__custom__";

function KeyCheckFailed({ error, retry }: { error: string; retry: () => void }): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="integration-actions">
      <p className="setting-error" role="alert">{t("settings.usage.error", { message: keySaveErrorText(t, error) })}</p>
      <button type="button" onClick={retry}>{t("settings.apiKey.retry")}</button>
    </div>
  );
}

/**
 * Z.ai Coding Plan 카드: 키 등록/교체/삭제 + Claude Code 라우팅 스위치.
 *
 * - 키를 저장하면(데몬이 라우팅을 지원할 때) 라우팅을 켜고, 지우면 끈다
 *   (키 없는 라우팅은 뜻이 없다).
 * - 켜는 쪽만 잠근다: 키 상태를 아직 모르거나, 키가 없거나, 데몬이
 *   `claude_provider_routing`을 광고하지 않으면 켤 수 없고 사유를 보인다.
 *   끄는 쪽은 항상 열어 둔다 — 실행 거절 토스트가 "설정에서 라우팅을
 *   끄세요"라고 안내하므로, 이미 켜진 설정을 되돌릴 길이 막히면 안 된다.
 * - 켜져 있어도 실제 실행은 claudeProviderFor가 다시 판정한다(구 데몬이면 거절).
 * - haiku/백그라운드 슬롯은 데몬이 GLM-5.3-Flash로 고정한다 — 읽기 전용 안내.
 * - 주 모델은 프리셋 중에서 고르거나 "직접 입력"으로 Z.ai 모델 id를 넣는다.
 *   형식(`isValidZaiMainModel`)이 맞을 때만 적용하고, 그 전까지는 기존 값이 유지된다.
 */
function ZaiPanel(): JSX.Element {
  const { t } = useI18n();
  const available = isTauri();
  const routeId = useId();
  const modelId = useId();
  const modelSelect = useRef<HTMLSelectElement>(null);
  const focusAppliedPreset = useRef(false);
  const claudeProvider = usePreferences((s) => s.claudeProvider);
  const zaiMainModel = usePreferences((s) => s.zaiMainModel);
  const setClaudeProvider = usePreferences((s) => s.setClaudeProvider);
  const setZaiMainModel = usePreferences((s) => s.setZaiMainModel);
  const routingCapability = useWorkbenchStore((s) => s.claudeProviderRouting);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  const restoreRemovalFocus = useRef(false);
  const [configured, setConfigured] = useState(false);
  const [keyLoaded, setKeyLoaded] = useState(false);
  const [keyCheck, setKeyCheck] = useState(0);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entryActions = useRef<HTMLDivElement>(null);
  const [focusEdit, setFocusEdit] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState(false);
  const presetModel = ZAI_MAIN_MODELS.includes(zaiMainModel);
  const [customModel, setCustomModel] = useState(!presetModel);
  const [modelDraft, setModelDraft] = useState(presetModel ? "" : zaiMainModel);
  const [missingModel, setMissingModel] = useState(false);
  const routed = claudeProvider === "zai-coding-plan";
  // 키 상태를 아직 모르거나, 키가 없거나, 데몬이 라우팅을 모르면 켤 수 없다
  // (사유는 아래 문구). 끄는 쪽은 잠그지 않는다 — 스위치의 disabled 참고.
  const routingLocked = !keyLoaded || !configured || !routingCapability;
  const modelLocked = busy || routingLocked || !routed;
  const normalizedDraft = normalizeZaiMainModel(modelDraft);
  const draftValid = isValidZaiMainModel(normalizedDraft);
  const modelErrorId = !draftValid && (normalizedDraft || missingModel) ? modelId + "-error" : undefined;
  const draftPending = customModel && normalizedDraft !== zaiMainModel;

  // 저장된 모델이 바뀌면(적용·설정 되돌리기·다른 창) 선택 상태를 그 값에 맞춘다:
  // 프리셋이면 목록에서, 아니면 직접 입력 칸에 보인다.
  useEffect(() => {
    const preset = ZAI_MAIN_MODELS.includes(zaiMainModel);
    setCustomModel(!preset);
    setModelDraft(preset ? "" : zaiMainModel);
  }, [zaiMainModel]);

  useEffect(() => {
    if (customModel || !focusAppliedPreset.current) return;
    focusAppliedPreset.current = false;
    modelSelect.current?.focus();
  }, [customModel]);

  const applyCustomModel = () => {
    if (!normalizedDraft) {
      setMissingModel(true);
      return;
    }
    if (!draftValid || !draftPending) return;
    focusAppliedPreset.current = ZAI_MAIN_MODELS.includes(normalizedDraft);
    setZaiMainModel(normalizedDraft);
    setModelDraft(normalizedDraft);
  };

  useEffect(() => {
    if (!available) return;
    let active = true;
    setError(null);
    void getZaiKeyStatus().then(
      (status) => {
        if (active) {
          setConfigured(status.configured);
          setKeyLoaded(true);
        }
      },
      (value) => {
        if (active) setError(errorText(value));
      },
    );
    return () => { active = false; };
  }, [available, keyCheck]);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const status = await saveZaiKey(apiKey);
      setConfigured(status.configured);
      // 최초 등록만 자동 전환한다. 키 교체나 저장 중 변경한 제공자 선택은 유지한다.
      if (!configured && status.configured && claudeProvider === "anthropic" &&
          usePreferences.getState().claudeProvider === "anthropic" &&
          useWorkbenchStore.getState().claudeProviderRouting) {
        setClaudeProvider("zai-coding-plan");
      }
      setKeyLoaded(true);
      setApiKey("");
      setFocusEdit(entryActions.current?.contains(document.activeElement) ?? false);
      setSaved(true);
      setEditing(false);
      refreshUsageSoon();
    } catch (value) { setError(keySaveErrorText(t, value)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (busy || confirmRemoval || !restoreRemovalFocus.current) return;
    restoreRemovalFocus.current = false;
    if (document.activeElement !== document.body) return;
    const target = configured ? removeButton.current : entryActions.current?.querySelector("input");
    target?.focus();
  }, [busy, confirmRemoval, configured]);

  const remove = async () => {
    setConfirmRemoval(false);
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const status = await removeZaiKey();
      setConfigured(status.configured);
      // 키가 없으면 라우팅도 끈다(데몬이 zai_key_missing으로 거절하기 전에). MiniMax 라우팅은 그대로 둔다.
      if (usePreferences.getState().claudeProvider === "zai-coding-plan") setClaudeProvider("anthropic");
      setKeyLoaded(true);
      setApiKey("");
      setEditing(false);
      refreshUsageSoon();
    } catch (value) { setError(keySaveErrorText(t, value)); }
    finally { setBusy(false); }
  };

  return (
    <section className="integration-block" data-setting-id="zaiCodingPlan">
      <h2>{t("settings.item.zaiCodingPlan.label")}</h2>
      <p>{t("settings.item.zaiCodingPlan.description")}</p>
      {!available ? <p className="muted">{t("settings.usage.desktopOnly")}</p> : (
        <>
          {!keyLoaded && error !== null ? (
            <KeyCheckFailed error={error} retry={() => setKeyCheck(n => n + 1)} />
          ) : !keyLoaded ? <p role="status">{t("settings.zai.checking")}</p> : configured && !editing ? (
            <>
              <p role="status">{saved ? t("settings.zai.saved") : t("settings.zai.configured")}</p>
              <div className="integration-actions">
                <button autoFocus={focusEdit}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setConfirmRemoval(false);
                    setSaved(false);
                    setError(null);
                    setEditing(true);
                  }}
                >
                  {t("settings.zai.edit")}
                </button>
                <button ref={removeButton} type="button" disabled={busy} onClick={() => setConfirmRemoval(!confirmRemoval)}>
                  {t(confirmRemoval ? "settings.cancel" : "settings.zai.remove")}
                </button>
              </div>
              {confirmRemoval && (
                <>
                  <p role="status" id={`${routeId}-remove`}>{t("settings.zai.removeWarning")}</p>
                  <button type="button" aria-describedby={`${routeId}-remove`} onClick={event => {
                    restoreRemovalFocus.current = document.activeElement === event.currentTarget;
                    void remove();
                  }}>
                    {t("settings.keyPool.confirmRemove")}
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              <p role="status">{busy ? t("settings.zai.saving") : configured ? t("settings.zai.editing") : t("settings.zai.notConfigured")}</p>
              <div className="integration-actions" ref={entryActions}>
                <ApiKeyEntry provider="zai" configured={configured} busy={busy} saveErrorId={error ? `${routeId}-key-error` : undefined}
                  value={apiKey} onChange={value => { setApiKey(value); setError(null); }} save={save} />
                {configured ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setApiKey("");
                      setError(null);
                      setFocusEdit(true);
                      setEditing(false);
                    }}
                  >
                    {t("settings.cancel")}
                  </button>
                ) : null}
              </div>
            </>
          )}
          {keyLoaded && error ? <p id={`${routeId}-key-error`} className="setting-error" role="alert">{t("settings.usage.error", { message: error })}</p> : null}
          <p className="muted">{t("settings.zai.security")}</p>
          <div className="zai-route">
            <label className="zai-route-switch" htmlFor={routeId}>
              {/* 끄기는 항상 허용 — 켜기만 잠근다(거절 토스트가 여기서 끄라고 안내한다). */}
              <input
                id={routeId}
                type="checkbox"
                role="switch"
                aria-checked={routed}
                checked={routed}
                disabled={busy || (routingLocked && !routed)}
                aria-describedby={`${routeId}-description`}
                onChange={(event) => setClaudeProvider(event.target.checked ? "zai-coding-plan" : "anthropic")}
              />
              <span>{t("settings.zai.route.label")}</span>
            </label>
            <p id={`${routeId}-description`} className="muted">{t("settings.zai.route.description")}</p>
            {/* 키 상태 조회가 끝나기 전에는 사유를 단정하지 않는다(위 "확인하는 중" 문구와 충돌). */}
            {!keyLoaded ? null : !configured ? (
              <p className="muted zai-route-hint">{t("settings.zai.route.needsKey")}</p>
            ) : !routingCapability ? (
              <p className="muted zai-route-hint">{t("settings.zai.route.daemonOutdated")}</p>
            ) : null}
            <label className="zai-route-model" htmlFor={modelId}>
              <span>{t("settings.zai.route.mainModel")}</span>
              <select
                id={modelId}
                ref={modelSelect}
                className="setting-select"
                value={customModel ? ZAI_CUSTOM_MODEL : zaiMainModel}
                disabled={modelLocked}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === ZAI_CUSTOM_MODEL) {
                    setCustomModel(true);
                    setMissingModel(false);
                    setModelDraft("");
                  } else {
                    setCustomModel(false);
                    setZaiMainModel(value);
                  }
                }}
              >
                {ZAI_MAIN_MODELS.map((model) => (
                  <option key={model} value={model}>
                    {ZAI_MODEL_LABELS[model] ?? model} ({model})
                  </option>
                ))}
                <option value={ZAI_CUSTOM_MODEL}>{t("settings.zai.route.customOption")}</option>
              </select>
            </label>
            {customModel ? (
              <>
                <div className="integration-actions">
                  <input
                    className="integration-key-field"
                    type="text"
                    value={modelDraft}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="glm-5.4[1m]"
                    aria-label={t("settings.zai.route.customModel")}
                    aria-invalid={!!modelErrorId}
                    aria-describedby={modelErrorId}
                    aria-errormessage={modelErrorId}
                    disabled={modelLocked}
                    onChange={(event) => {
                      setMissingModel(false);
                      setModelDraft(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing ||
                          event.nativeEvent.keyCode === 229) return;
                      event.preventDefault();
                      if (!event.repeat) applyCustomModel();
                    }}
                  />
                  <button
                    type="button"
                    className="primary"
                    disabled={modelLocked || !draftValid || !draftPending}
                    onClick={applyCustomModel}
                  >
                    {t("settings.zai.route.customApply")}
                  </button>
                </div>
                {modelErrorId ? (
                  <p id={modelErrorId} className="setting-error" role="alert">
                    {normalizedDraft ? t("settings.zai.route.customInvalid", { max: ZAI_MAIN_MODEL_MAX_LENGTH })
                      : t("settings.zai.route.customRequired")}
                  </p>
                ) : null}
                <p className="muted">{t("settings.zai.route.customHint", { model: zaiMainModel })}</p>
              </>
            ) : null}
            <p className="muted">{t("settings.zai.route.haikuNote", { model: ZAI_HAIKU_MODEL })}</p>
            <ul className="muted zai-route-notes">
              <li>{t("settings.zai.route.note.scope")}</li>
              <li>{t("settings.zai.route.note.login")}</li>
              <li>{t("settings.zai.route.note.unavailable")}</li>
            </ul>
          </div>
        </>
      )}
    </section>
  );
}

function apiKeyIssue(value: string) {
  const trimmed = value.trim();
  return /\p{Cc}/u.test(trimmed) || new TextEncoder().encode(trimmed).length > 1024
    ? "settings.apiKey.invalidFormat" : trimmed.length < 8 ? "settings.apiKey.tooShort" : null;
}

function ApiKeyEntry({ provider, configured, busy, value, onChange, save, saveErrorId }: {
  saveErrorId?: string;
  provider: "zai" | "kimi" | "minimax";
  configured: boolean;
  busy: boolean;
  value: string;
  onChange: (value: string) => void;
  save: () => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const [attempted, setAttempted] = useState(false);
  const issue = apiKeyIssue(value);
  const invalid = attempted && issue !== null;
  return (
    <>
      <input
        ref={input}
        className="integration-key-field"
        type="password"
        autoFocus={configured}
        required
        readOnly={busy}
        value={value}
        autoComplete="off"
        spellCheck={false}
        aria-label={t(`settings.${provider}.apiKey`)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : saveErrorId}
        placeholder={t(`settings.${provider}.${configured ? "replacePlaceholder" : "placeholder"}`)}
        onChange={event => onChange(event.target.value)}
        onBlur={() => { if (value && issue) setAttempted(true); }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.repeat || busy || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          // 저장 직후 초점을 받은 편집 버튼에 같은 Enter가 다시 전달되지 않도록 한다.
          event.preventDefault();
          if (issue) setAttempted(true);
          else void save();
        }}
      />
      <button type="button" className="primary" disabled={busy || !!issue} onClick={event => {
        if (document.activeElement === event.currentTarget) input.current?.focus();
        void save();
      }}>
        {t(`settings.${provider}.save`)}
      </button>
      {invalid && <span className="setting-error" id={errorId} role="alert">{t(issue)}</span>}
    </>
  );
}

/** Single subscription-key card (Kimi Code, MiniMax M Plan); copy lives under `settings.<id>.*`. */
interface ApiKeyPanelProps {
  id: "kimi" | "minimax";
  getStatus: () => Promise<ApiKeyStatus>;
  saveKey: (apiKey: string) => Promise<ApiKeyStatus>;
  removeKey: () => Promise<ApiKeyStatus>;
  onRemoved?: () => void;
  children?: (key: KeyState) => JSX.Element;
}

interface KeyState {
  configured: boolean;
  keyLoaded: boolean;
  busy: boolean;
}

/** MiniMax 카드의 Claude Code 라우팅 스위치·모델. Z.ai 스위치와 같은 값(claudeProvider)을 써서 하나만 켜진다. */
function MinimaxRoute({ configured, keyLoaded, busy }: KeyState): JSX.Element {
  const { t } = useI18n();
  const id = useId();
  const routed = usePreferences((s) => s.claudeProvider) === "minimax-m-plan";
  const model = usePreferences((s) => s.minimaxMainModel);
  const setClaudeProvider = usePreferences((s) => s.setClaudeProvider);
  const setModel = usePreferences((s) => s.setMinimaxMainModel);
  const capable = useWorkbenchStore((s) => s.claudeMinimaxRouting);
  // 켜는 쪽만 잠근다 — 실행 거절 안내가 여기서 끄라고 한다.
  const locked = !keyLoaded || !configured || !capable;
  return (
    <div className="zai-route">
      <label className="zai-route-switch" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-checked={routed}
          checked={routed}
          disabled={busy || (locked && !routed)}
          aria-describedby={`${id}-description`}
          onChange={(event) => setClaudeProvider(event.target.checked ? "minimax-m-plan" : "anthropic")}
        />
        <span>{t("settings.minimax.route.label")}</span>
      </label>
      <p id={`${id}-description`} className="muted">{t("settings.minimax.route.description")}</p>
      {!keyLoaded ? null : !configured ? (
        <p className="muted zai-route-hint">{t("settings.minimax.route.needsKey")}</p>
      ) : !capable ? (
        <p className="muted zai-route-hint">{t("settings.minimax.route.daemonOutdated")}</p>
      ) : null}
      <label className="zai-route-model" htmlFor={`${id}-model`}>
        <span>{t("settings.minimax.route.model")}</span>
        {/* 라우팅과 무관하게 ccm도 이 값을 쓰므로 잠그지 않는다. */}
        <select id={`${id}-model`} className="setting-select" value={model} onChange={(event) => setModel(event.target.value)}>
          {MINIMAX_MAIN_MODELS.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <p className="muted">{t("settings.minimax.route.modelNote")}</p>
    </div>
  );
}

// 열기와 취소 사이에서 초점이 바뀌어도 누르고 있던 Enter로 다음 버튼을 실행하지 않는다.
function preventRepeatedEnter(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}

function ApiKeyPanel({ id, getStatus, saveKey, removeKey, onRemoved, children }: ApiKeyPanelProps): JSX.Element {
  const { t } = useI18n();
  const errorId = useId();
  const removeDialog = useRef<HTMLDialogElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const dismiss = () => dismissConfirmation(removeDialog.current, removeButton.current);
  const available = isTauri();
  const [configured, setConfigured] = useState(false);
  const [keyLoaded, setKeyLoaded] = useState(false);
  const [keyCheck, setKeyCheck] = useState(0);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entryActions = useRef<HTMLDivElement>(null);
  const [focusEdit, setFocusEdit] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!available) return;
    let active = true;
    setKeyLoaded(false);
    setConfigured(false);
    setEditing(false);
    setApiKey("");
    setError(null);
    void getStatus().then(
      (status) => {
        if (active) {
          setConfigured(status.configured);
          setKeyLoaded(true);
        }
      },
      (value) => {
        if (active) setError(errorText(value));
      },
    );
    return () => { active = false; };
  }, [available, getStatus, keyCheck]);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const status = await saveKey(apiKey);
      setConfigured(status.configured);
      setKeyLoaded(true);
      setApiKey("");
      setFocusEdit(entryActions.current?.contains(document.activeElement) ?? false);
      setSaved(true);
      setEditing(false);
      refreshUsageSoon();
    } catch (value) { setError(keySaveErrorText(t, value)); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const status = await removeKey();
      onRemoved?.();
      setConfigured(status.configured);
      setKeyLoaded(true);
      setApiKey("");
      setEditing(false);
      refreshUsageSoon();
    } catch (value) { setError(errorText(value)); }
    finally { setBusy(false); }
  };

  return (
    <section className="integration-block" data-setting-id={id}>
      <h2>{t(`settings.item.${id}.label`)}</h2>
      <p>{t(`settings.item.${id}.description`)}</p>
      {!available ? <p className="muted">{t("settings.usage.desktopOnly")}</p> : (
        <>
          <p className="muted">{t(`settings.${id}.loginHint`)}</p>
          {!keyLoaded && error !== null ? (
            <KeyCheckFailed error={error} retry={() => setKeyCheck(n => n + 1)} />
          ) : !keyLoaded ? <p role="status">{t(`settings.${id}.checking`)}</p> : configured && !editing ? (
            <>
              <p role="status">{saved ? t(`settings.${id}.saved`) : t(`settings.${id}.configured`)}</p>
              <div className="integration-actions">
                <button autoFocus={focusEdit} type="button" disabled={busy} onClick={() => {
                  setSaved(false);
                  setError(null);
                  setEditing(true);
                }}>{t(`settings.${id}.edit`)}</button>
                <button ref={removeButton} type="button" disabled={busy} aria-haspopup="dialog"
                  onKeyDown={preventRepeatedEnter}
                  onClick={() => showConfirmation(removeDialog.current!)}>{t(`settings.${id}.remove`)}</button>
              </div>
              <dialog ref={removeDialog} aria-labelledby={errorId + "-remove"} {...confirmationKeys(dismiss)}>
                <p id={errorId + "-remove"}>{t("settings.keyPool.removeWarning", { label: t(`settings.item.${id}.label`) })}</p>
                <button type="button" aria-keyshortcuts="Escape" onKeyDown={preventRepeatedEnter} onClick={dismiss}>
                  {t("settings.cancel")}
                </button>
                <button type="button" onClick={() => {
                  if (!removeDialog.current?.open || busy) return;
                  dismiss();
                  void remove();
                }}>{t("settings.keyPool.confirmRemove")}</button>
              </dialog>
            </>
          ) : (
            <>
              <p role="status">{busy ? t("settings.zai.saving") : configured ? t(`settings.${id}.editing`) : t(`settings.${id}.notConfigured`)}</p>
              <div className="integration-actions" ref={entryActions}>
                <ApiKeyEntry provider={id} configured={configured} busy={busy} saveErrorId={error ? errorId : undefined}
                  value={apiKey} onChange={value => { setApiKey(value); setError(null); }} save={save} />
                {configured ? (
                  <button type="button" disabled={busy} onClick={() => {
                    setApiKey("");
                    setError(null);
                    setFocusEdit(true);
                    setEditing(false);
                  }}>{t("settings.cancel")}</button>
                ) : null}
              </div>
            </>
          )}
          {keyLoaded && error ? <p id={errorId} className="setting-error" role="alert">{t("settings.usage.error", { message: error })}</p> : null}
          <p className="muted">{t(`settings.${id}.security`)}</p>
          {children?.({ configured, keyLoaded, busy })}
        </>
      )}
    </section>
  );
}

/** `IntegrationPanel`이 CLI별로 두 번 인스턴스화하는 hooks 카드 설정. */
interface HooksPanelProps {
  cli: HookCli;
  /** `<section data-setting-id>` 값(검색·강조 스크롤용). */
  settingId: string;
  /** i18n 키 접두사 — "settings.hooks" | "settings.codexHooks". */
  i18nPrefix: string;
  statusCommand: string;
  applyCommand: string;
  removeCommand: string;
  /** 비-Tauri 폴백 스니펫에 보여 줄 명령(데몬 경로를 모르는 브라우저 dev). */
  fallbackCommand: string;
}

/**
 * Claude Code·Codex 공용 hooks 카드. 두 CLI는 파일 위치·관리 이벤트
 * 목록만 다르고 상태 조회 → 미리보기 → 동의 적용 → 제거 흐름은 완전히
 * 같다(§2.1) — 그래서 이벤트/명령/문구 접두사만 props로 받는 제네릭
 * 컴포넌트 하나로 둔다.
 */
function HooksPanel({
  cli,
  settingId,
  i18nPrefix,
  statusCommand,
  applyCommand,
  removeCommand,
  fallbackCommand,
}: HooksPanelProps): JSX.Element {
  const { t } = useI18n();
  const tp = (key: string, params?: Record<string, string | number>) => t(`${i18nPrefix}.${key}`, params);
  const [status, setStatus] = useState<HooksStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 첫 상태 조회가 끝나기 전에는 "no status" 오류를 띄우지 않는다.
  const [loaded, setLoaded] = useState(false);
  const available = isTauri();

  const refresh = useCallback(async () => {
    if (!available) return;
    setBusy(true);
    setError(null);
    try { setStatus(await tauriIpcAdapter.invoke<HooksStatus>(statusCommand)); }
    catch (value) {
      setStatus(null);
      setError(errorText(value));
    }
    finally { setBusy(false); setLoaded(true); }
  }, [available, statusCommand]);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (command: string) => {
    setBusy(true);
    setError(null);
    try { setStatus(await tauriIpcAdapter.invoke<HooksStatus>(command)); }
    catch (value) { setError(errorText(value)); }
    finally { setBusy(false); }
  };

  const view = classifyHooksStatus(status, available ? { kind: "ready" } : { kind: "not-tauri" });
  return (
    <section className="integration-block" data-setting-id={settingId}>
      <h2>{tp("title")}</h2>
      <p className="muted">{tp("description")}</p>
      {!available ? (
        <div className="hooks-fallback"><p>{tp("notTauri")}</p><pre className="hooks-snippet">{manualSnippet(cli, fallbackCommand)}</pre></div>
      ) : !loaded || (!status && busy) ? (
        <p className="muted" role="status">{tp("busy")}</p>
      ) : view.kind === "unavailable" ? (
        <p className="setting-error" role="alert">{tp("error", { message: error ?? view.message ?? "" })}</p>
      ) : (
        <>
          <p><code className="hooks-path">{view.status.path}</code>{view.status.exists ? null : <span className="muted"> {tp("fileMissing")}</span>}</p>
          <p className="muted">{tp("command")}: <code>{view.status.hookCommand}</code></p>
          {view.kind === "registered" ? (
            <>
              <p role="status">{tp("registered", { count: view.status.managedEntries, expected: view.status.expectedEntries })}</p>
              <button type="button" disabled={busy} onClick={() => void run(removeCommand)}>{tp("remove")}</button>
            </>
          ) : view.kind === "partial" ? (
            <>
              <p role="status">{tp("partial", { count: view.status.managedEntries, expected: view.status.expectedEntries })}</p>
              <p>{tp("preview")}</p>
              <pre className="hooks-diff">{addedLines(cli, view.status.proposed).map((line) => `+ ${line}`).join("\n")}</pre>
              <div className="integration-actions">
                <button type="button" className="primary" disabled={busy} onClick={() => void run(applyCommand)}>{tp("apply")}</button>
                <button type="button" disabled={busy} onClick={() => void run(removeCommand)}>{tp("remove")}</button>
              </div>
            </>
          ) : (
            <>
              <p>{tp("preview")}</p>
              <pre className="hooks-diff">{addedLines(cli, view.status.proposed).map((line) => `+ ${line}`).join("\n")}</pre>
              <p className="muted">{tp("consent")}</p>
              <button type="button" className="primary" disabled={busy} onClick={() => void run(applyCommand)}>{tp("apply")}</button>
            </>
          )}
          {busy ? <p className="muted" role="status">{tp("busy")}</p> : null}
          {error ? <p className="setting-error" role="alert">{tp("error", { message: error })}</p> : null}
        </>
      )}
      {available && loaded && (
        <button type="button" disabled={busy} onClick={() => void refresh()}>{tp("refresh")}</button>
      )}
    </section>
  );
}

// 상태를 공유하는 두 카드만 주기적으로 다시 그린다.
function GatewayCards({ active }: { active: boolean }): JSX.Element {
  const controller = useContext(ControllerContext);
  const gateway = useGatewayStatus(controller, active);
  return (
    <>
      <GatewayPanel controller={controller} gateway={gateway} />
      <KeyPoolPanel controller={controller} gateway={gateway} />
    </>
  );
}

/** 게이트웨이 상태 폴 주기(사용량은 이벤트가 없고 폴로 읽는다). */
const GATEWAY_POLL_MS = 2000;

/** `gateway.status` 공유 폴링 결과 — 게이트웨이 카드와 키 풀 카드가 함께 읽는다. */
interface GatewayFeed {
  /** 데스크톱 + 컨트롤러가 있을 때만 폴한다(테스트 렌더에는 컨트롤러가 없다). */
  available: boolean;
  status: GatewayStatus | null;
  /** 구 데몬(gateway.* 없음) — 모르는 메서드 거절일 때만 참. */
  unsupported: boolean;
  /** 일시적 조회 실패 문구. 마지막 상태는 그대로 둔다. */
  error: string | null;
  refresh(): Promise<void>;
  /** 정책 변경 + 상태 새로고침. 그 전에 나간 폴 응답은 버린다. */
  setPolicy(params: GatewayPolicyParams): Promise<GatewayPolicy>;
}

/**
 * `gateway.status` 폴링을 한 곳에서 돌린다(GatewayCards가 한 번만 부른다).
 *
 * - 순번 가드: 응답은 마지막으로 보낸 조회의 것만 반영한다. 정책 변경이
 *   시작되면 순번을 올려 진행 중인 폴을 무효로 만든다 — 늦게 도착한 옛
 *   상태가 방금 바꾼 정책을 덮어쓰지 못하게.
 * - 조회가 아직 돌고 있으면 주기 틱은 건너뛴다(느린 데몬에 요청이 쌓이지 않게).
 * - 창이 숨어 있으면 주기 틱을 건너뛰고, 다시 보이는 순간 한 번 읽는다.
 * - 패널이 가려져 있으면(다른 설정 그룹으로 옮김) 폴하지 않고, 다시 보이면 곧바로 한 번 읽는다.
 * - 언마운트 뒤 도착한 응답은 버린다.
 * - 모르는 메서드 거절([`isUnknownMethod`])만 "지원 안 함"이다. 나머지 실패는 일시적이라 보고
 *   마지막 상태를 유지한 채 오류 문구만 낸다.
 */
function useGatewayStatus(controller: SessionController | null, active: boolean): GatewayFeed {
  const available = isTauri() && controller !== null;
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(0);
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    if (!available || !controller) return;
    const seq = ++seqRef.current;
    inFlightRef.current += 1;
    try {
      const next = await controller.gatewayStatus();
      if (!activeRef.current || seq !== seqRef.current) return;
      setStatus(next);
      setUnsupported(false);
      setError(null);
    } catch (value) {
      if (!activeRef.current || seq !== seqRef.current) return;
      if (isUnknownMethod(value)) {
        setUnsupported(true);
        setStatus(null);
        setError(null);
      } else {
        setError(errorText(value));
      }
    } finally {
      inFlightRef.current -= 1;
    }
  }, [available, controller]);

  useEffect(() => {
    if (!available || !active) return;
    // 창이 숨어 있는 동안(트레이·최소화·다른 앱)은 폴하지 않는다 — 보는 사람이
    // 없는 카드를 위해 2초마다 데몬을 깨울 이유가 없다. 다시 보이면 곧바로 한 번
    // 읽는다(이미 도는 조회가 있으면 그 응답을 기다린다).
    const poll = (): void => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (inFlightRef.current === 0) void refresh();
    };
    poll();
    const timer = window.setInterval(poll, GATEWAY_POLL_MS);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", poll);
    };
  }, [available, active, refresh]);

  const setPolicy = useCallback(async (params: GatewayPolicyParams): Promise<GatewayPolicy> => {
    if (!controller) throw new Error("gateway controller unavailable");
    // 진행 중인 폴은 바뀌기 전 정책을 읽었을 수 있다 — 응답을 버리게 순번을 올린다.
    seqRef.current += 1;
    const policy = await controller.gatewaySetPolicy(params);
    await refresh();
    return policy;
  }, [controller, refresh]);

  return { available, status, unsupported, error, refresh, setPolicy };
}

/**
 * 관측 게이트웨이 카드: Z.ai 라우팅 Claude pane의 토큰 사용량 계량 + 킬 스위치.
 *
 * - 정책(사용·차단·키 풀 전략)의 참 진실 원본은 preferences다. 데몬 정책은
 *   데몬 수명이라 컨트롤러가 붙을 때·재접속할 때 다시 적용한다
 *   (SessionController.applyGatewayPolicy) — 이 카드는 바꿀 때만 쓴다.
 * - 바꿀 때는 데몬이 받아들인 뒤에만 선호를 저장한다.
 * - 상태는 부모의 공유 폴(2초)로 읽는다 — 데몬 재시작으로 꺼진 것도 보인다.
 * - 구 데몬(gateway.* 없음)은 안내 문구로만 흡수한다.
 */
function GatewayPanel({ controller, gateway }: { controller: SessionController | null; gateway: GatewayFeed }): JSX.Element {
  const { t, language } = useI18n();
  const { available, status, unsupported } = gateway;
  const enabled = usePreferences((s) => s.gatewayObservability);
  const setEnabled = usePreferences((s) => s.setGatewayObservability);
  const setBlocked = usePreferences((s) => s.setGatewayBlocked);
  const routed = usePreferences((s) => s.claudeProvider) === "zai-coding-plan";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async (value: boolean) => {
    if (!controller) return;
    setBusy(true);
    setError(null);
    try {
      const policy = await gateway.setPolicy({ enabled: value, blocked: null, pool_strategy: null });
      setEnabled(policy.enabled);
    } catch (value_) { setError(errorText(value_)); }
    finally { setBusy(false); }
  };

  const toggleBlock = async () => {
    if (busy || !controller || !status) return;
    setBusy(true);
    setError(null);
    try {
      const policy = await gateway.setPolicy({ enabled: null, blocked: !status.blocked, pool_strategy: null });
      setBlocked(policy.blocked);
    } catch (value) { setError(errorText(value)); }
    finally { setBusy(false); }
  };

  const switchId = useId();
  const descriptionId = switchId + "-description";
  const routingHintId = routed ? undefined : switchId + "-routing";
  // 정책을 바꾸는 중에는 이전 상태로 불일치를 안내하지 않는다.
  const mismatchId = status && !busy && status.enabled !== enabled ? switchId + "-mismatch" : undefined;
  // 시스템이 아닌 앱 언어로 — 독일어 시스템의 영어 화면에 1.234.567이 나왔다.
  const fmt = (n: number): string => n.toLocaleString(language);
  const totals = status?.totals;
  // 동작 오류가 우선, 없으면 폴 오류(마지막 상태는 그대로 보인다).
  const shownError = error ?? gateway.error;

  return (
    <section className="integration-block" data-setting-id="gatewayObservability">
      <h2>{t("settings.item.gatewayObservability.label")}</h2>
      <p>{t("settings.item.gatewayObservability.description")}</p>
      {!available ? <p className="muted">{t("settings.usage.desktopOnly")}</p> : unsupported ? (
        <p className="muted">{t("settings.gateway.daemonUnsupported")}</p>
      ) : (
        <>
          <div className="zai-route">
            <label className="zai-route-switch" htmlFor={switchId}>
              <input
                id={switchId}
                type="checkbox"
                role="switch"
                aria-checked={enabled}
                aria-describedby={[descriptionId, routingHintId, mismatchId].filter(Boolean).join(" ")}
                checked={enabled}
                disabled={busy}
                onChange={(event) => void toggle(event.currentTarget.checked)}
              />
              <span>{t("settings.gateway.toggle.label")}</span>
            </label>
            <p id={descriptionId} className="muted">{t("settings.gateway.toggle.description")}</p>
            {routingHintId ? <p id={routingHintId} className="muted zai-route-hint">{t("settings.gateway.needsRouting")}</p> : null}
            {mismatchId ? (
              <p id={mismatchId} className="setting-error">{t("settings.gateway.policyMismatch")}</p>
            ) : null}
          </div>
          <div className="gateway-status">
            {status ? <>
              <p role="status">
                {status.listening
                  ? t("settings.gateway.status.listening", { port: status.port })
                  : t("settings.gateway.status.notListening")}
              </p>
              {status.blocked ? (
                <p className="setting-error" role="alert">{t("settings.gateway.blocked")}</p>
              ) : null}
              {totals ? (
                <p className="muted">
                  {t("settings.gateway.totals", {
                    input: fmt(totals.input_tokens),
                    output: fmt(totals.output_tokens),
                    cacheRead: fmt(totals.cache_read_tokens),
                    cacheWrite: fmt(totals.cache_write_tokens),
                    requests: fmt(totals.requests),
                    failures: fmt(totals.failures),
                  })}
                </p>
              ) : null}
              {status.sessions.length > 0 ? (
                <>
                  <p className="muted">{t("settings.gateway.sessions", { count: status.sessions.length })}</p>
                  <GatewaySessions sessions={status.sessions} />
                </>
              ) : null}
            </> : <p role="status">{t("settings.gateway.checking")}</p>}
            {status || gateway.error ? (
              <div className="integration-actions">
                {/* 라우팅이 꺼져 있으면 막을 요청이 없다 — 차단만 잠그고 해제는 열어 둔다. */}
                {status ? <button
                  type="button"
                  disabled={!status.blocked && !status.enabled}
                  aria-disabled={busy || undefined}
                  onClick={() => void toggleBlock()}
                >
                  {status.blocked ? t("settings.gateway.unblock") : t("settings.gateway.block")}
                </button> : null}
                <button type="button" disabled={busy} onClick={() => void gateway.refresh()}>
                  {t("settings.gateway.refresh")}
                </button>
              </div>
            ) : null}
            {status && !status.enabled ? (
              <p className="muted zai-route-hint">{t("settings.gateway.blockNeedsGateway")}</p>
            ) : null}
          </div>
        </>
      )}
      {shownError ? <p className="setting-error" role="alert">{t("settings.usage.error", { message: shownError })}</p> : null}
    </section>
  );
}

/** 백엔드 풀 저장소의 별명 상한(바이트, term-secrets pool). */
const KEY_POOL_LABEL_MAX_BYTES = 64;

const GatewaySessions = memo(function GatewaySessions({ sessions }: { sessions: GatewayStatus["sessions"] }) {
  return (
    <ul className="gateway-sessions">
      {sessions.map(({ workload_id, model, usage }) => (
        <GatewaySessionRow key={workload_id} model={model} input={usage.input_tokens}
          output={usage.output_tokens} requests={usage.requests} failures={usage.failures} />
      ))}
    </ul>
  );
});

// 폴링마다 새 객체가 오므로 행에 표시하는 값만 비교한다.
const GatewaySessionRow = memo(function GatewaySessionRow({ model, input, output, requests, failures }: {
  model: string | null; input: number; output: number; requests: number; failures: number;
}) {
  const { t, language } = useI18n();
  return (
    <li>
      <code>{model ?? "—"}</code>{" "}
      {t("settings.gateway.sessionRow", {
        input: input.toLocaleString(language),
        output: output.toLocaleString(language),
        requests,
      })}
      {failures > 0 ? ` · ${t("settings.gateway.failures", { count: failures })}` : ""}
    </li>
  );
});

function keySaveErrorText(t: ReturnType<typeof useI18n>["t"], value: unknown): string {
  const message = errorText(value);
  return message === "credential_store_error" ? t("settings.keyPool.error.store") : message;
}

/** 브리지가 그대로 넘기는 풀 오류 코드 → 안내 문구 키. 그 밖의 문구는 원문대로. */
const KEY_POOL_ERROR_KEYS: Record<string, string> = {
  key_pool_full: "settings.keyPool.error.full",
  api_key_invalid: "settings.keyPool.error.invalid",
  credential_store_error: "settings.keyPool.error.store",
};

function keyPoolErrorText(t: ReturnType<typeof useI18n>["t"], value: unknown): string {
  const message = errorText(value);
  const key = KEY_POOL_ERROR_KEYS[message];
  return key ? t(key) : message;
}

/**
 * API 키 풀 카드(09): Z.ai 라우팅용 키를 여러 개 등록하고 게이트웨이가
 * 세션 단위로 돌려 쓰게 한다. 비밀은 이 카드에서 브리지(앱 로컬 암호화
 * 저장소)로만 흐르고, 상태(쿨다운·격리)는 게이트웨이가 보고하는 대로
 * 읽기만 한다. 풀은 관측 게이트웨이가 켜져 수신 중일 때만 쓰인다 — 꺼져
 * 있거나 풀이 비어 있으면 기존 단일 키(Z.ai Coding Plan 카드)가 쓰인다.
 */
function KeyPoolPanel({ controller, gateway }: { controller: SessionController | null; gateway: GatewayFeed }): JSX.Element {
  const { t } = useI18n();
  const available = isTauri();
  const strategy = usePreferences((s) => s.gatewayPoolStrategy);
  const setStrategy = usePreferences((s) => s.setGatewayPoolStrategy);
  const [strategyDraft, setStrategyDraft] = useState<{ value: GatewayPoolStrategy; error?: string } | null>(null);
  const [keys, setKeys] = useState<PoolKeyView[] | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PoolKeyView | null>(null);
  const [failedRemoval, setFailedRemoval] = useState<string | null>(null);
  const retryRemoval = useRef<HTMLButtonElement>(null);
  const poolHeading = useRef<HTMLHeadingElement>(null);
  const restoreRemovalFocus = useRef(false);
  const [listError, setListError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const edits = useRef({ label: 0, key: 0 });
  const keyInput = useRef<HTMLInputElement>(null);
  const [addError, setAddError] = useState<{ message: string; previous: boolean } | null>(null);
  const addPending = useRef(false);
  const [operation, setOperation] = useState<"add" | "remove" | "strategy" | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState<string | null>(null);
  const keyId = useId();
  const { status } = gateway;
  const poolStates = useMemo(() => new Map(status?.pool?.map(key => [key.id, key])), [status?.pool]);
  // 풀은 게이트웨이를 거치는 요청에만 쓰인다 — 켜져 있고 실제로 수신 중이어야 한다.
  const poolLive = status !== null && status.enabled && status.listening;
  // 상태를 아직 모르는 동안(첫 조회 중)은 안내를 단정하지 않는다.
  const showPoolOff = !gateway.available || gateway.unsupported || (status !== null && !poolLive);
  const labelTooLong = new TextEncoder().encode(label).length > KEY_POOL_LABEL_MAX_BYTES;
  const labelErrorId = labelTooLong ? keyId + "-label-error" : undefined;
  const [keyAttempted, setKeyAttempted] = useState(false);
  const keyIssue = apiKeyIssue(apiKey);
  const invalidKey = keyAttempted && keyIssue !== null;

  const poolError = (value: unknown): string => keyPoolErrorText(t, value);

  useEffect(() => {
    if (busy || !restoreRemovalFocus.current) return;
    restoreRemovalFocus.current = false;
    if (document.activeElement === document.body) (retryRemoval.current ?? poolHeading.current)?.focus();
  }, [busy, keys, failedRemoval, error]);

  const refresh = useCallback(async () => {
    if (!available) return;
    setListError(null);
    try {
      const loaded = await listZaiKeyPool();
      // 조회 중 추가한 키 목록을 이전 응답으로 덮어쓰지 않는다.
      setKeys(current => current ?? loaded);
    } catch (value) {
      setListError(errorText(value));
    }
  }, [available]);

  useEffect(() => { void refresh(); }, [refresh]);

  const add = async () => {
    // Enter와 클릭이 같은 렌더 사이에 들어와도 한 번만 저장한다.
    if (busy || addPending.current) return;
    if (keyIssue) {
      setKeyAttempted(true);
      return;
    }
    setKeyAttempted(false);
    addPending.current = true;
    const submitted = { ...edits.current };
    setAddError(null);
    setFailedRemoval(null);
    setOperation("add");
    setError(null);
    try {
      setKeys(await addZaiKeyPoolKey(label, apiKey));
      // 다음 키를 입력하는 중이면 저장 이후 편집하지 않은 칸만 비운다.
      if (edits.current.label === submitted.label) setLabel("");
      if (edits.current.key === submitted.key) setApiKey("");
    } catch (value) {
      const previous = edits.current.label !== submitted.label || edits.current.key !== submitted.key;
      setAddError({ message: poolError(value), previous });
    } finally {
      addPending.current = false;
      setOperation(null);
    }
  };

  const remove = async (id: string) => {
    setAddError(null);
    setFailedRemoval(null);
    setPendingRemoval(null);
    setOperation("remove");
    setError(null);
    try { setKeys(await removeZaiKeyPoolKey(id)); }
    catch (value) { setFailedRemoval(id); setError(poolError(value)); }
    finally { setOperation(null); }
  };

  const changeStrategy = async (value: GatewayPoolStrategy) => {
    if (!controller) return;
    setStrategyDraft({ value });
    setOperation("strategy");
    try {
      const policy = await gateway.setPolicy({ enabled: null, blocked: null, pool_strategy: value });
      setStrategy(policy.pool_strategy);
      setStrategyDraft(null);
    } catch (cause) {
      setStrategyDraft({ value, error: errorText(cause) });
    }
    finally { setOperation(null); }
  };

  const stateOf = (id: string): string => {
    const found = poolStates.get(id);
    if (!found) return t("settings.keyPool.stateUnknown");
    switch (found.state) {
      case "cooling": return t("settings.keyPool.stateCooling", { seconds: Math.ceil((found.cooldown_remaining_ms ?? 0) / 1000) });
      case "quarantined": return t("settings.keyPool.stateQuarantined");
      case "unused": return t("settings.keyPool.stateUnused");
      default: return t("settings.keyPool.stateActive", { requests: found.requests });
    }
  };

  return (
    <section className="integration-block" data-setting-id="apiKeyPool">
      <h2 ref={poolHeading} tabIndex={-1}>{t("settings.item.apiKeyPool.label")}</h2>
      <p>{t("settings.item.apiKeyPool.description")}</p>
      {!available ? <p className="muted">{t("settings.usage.desktopOnly")}</p> : (
        <>
          {showPoolOff ? <p className="muted zai-route-hint">{t("settings.keyPool.gatewayOff")}</p> : null}
          {keys === null && listError !== null ? (
            <KeyCheckFailed error={listError} retry={() => void refresh()} />
          ) : keys === null ? (
            <p role="status">{t("settings.keyPool.checking")}</p>
          ) : keys.length === 0 ? (
            <p className="muted">{t("settings.keyPool.empty")}</p>
          ) : (
            <ul className="gateway-sessions key-pool-list">
              {keys.map((key) => (
                <li key={key.id} style={pendingRemoval === key || failedRemoval === key.id ? { flexWrap: "wrap" } : undefined}>
                  <code title={key.label}>{key.label}</code>
                  <span className="muted"> · {stateOf(key.id)}</span>
                  <button
                    type="button"
                    className="key-pool-remove"
                    ref={failedRemoval === key.id ? retryRemoval : undefined}
                    aria-describedby={failedRemoval === key.id ? keyId + "-remove-error" : undefined}
                    disabled={busy}
                    aria-expanded={pendingRemoval === key}
                    aria-label={`${t(pendingRemoval === key ? "settings.cancel" : "settings.keyPool.remove")} · ${key.label}`}
                    onClick={() => setPendingRemoval(pendingRemoval === key ? null : key)}
                  >
                    {t(pendingRemoval === key ? "settings.cancel" : "settings.keyPool.remove")}
                  </button>
                  {failedRemoval === key.id && error && (
                    <p id={keyId + "-remove-error"} className="setting-error" role="alert" style={{ flexBasis: "100%" }}>
                      {t("settings.usage.error", { message: error })}
                    </p>
                  )}
                  {pendingRemoval === key && (
                    <div style={{ flexBasis: "100%", overflowWrap: "anywhere" }}>
                      <p role="status">{t("settings.keyPool.removeWarning", { label: key.label })}</p>
                      <button type="button" disabled={busy} onClick={event => {
                        restoreRemovalFocus.current = document.activeElement === event.currentTarget;
                        void remove(key.id);
                      }}>
                        {t("settings.keyPool.confirmRemove")}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="integration-actions">
            <input
              className="integration-key-field key-pool-label"
              type="text"
              value={label}
              placeholder={t("settings.keyPool.labelPlaceholder")}
              aria-label={t("settings.keyPool.labelField")}
              aria-invalid={labelTooLong}
              aria-describedby={labelErrorId}
              onChange={(event) => {
                edits.current.label++;
                setAddError(null);
                setLabel(event.target.value);
              }}
            />
            <input
              className="integration-key-field"
              type="password"
              value={apiKey}
              autoComplete="off"
              spellCheck={false}
              aria-label={t("settings.keyPool.apiKey")}
              ref={keyInput}
              aria-invalid={invalidKey || undefined}
              aria-describedby={invalidKey ? keyId + "-key-error" : addError && !addError.previous ? keyId + "-add-error" : undefined}
              placeholder={t("settings.keyPool.placeholder")}
              onChange={(event) => {
                edits.current.key++;
                setAddError(null);
                setApiKey(event.target.value);
              }}
              onBlur={() => { if (apiKey && keyIssue) setKeyAttempted(true); }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.repeat && !event.nativeEvent.isComposing && !labelTooLong) void add();
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={busy || labelTooLong || !!keyIssue}
              onClick={event => {
                if (document.activeElement === event.currentTarget) keyInput.current?.focus();
                void add();
              }}
            >
              {t("settings.keyPool.add")}
            </button>
          </div>
          {operation === "add" && <p role="status">{t("settings.zai.saving")}</p>}
          {invalidKey && <p id={keyId + "-key-error"} className="setting-error" role="alert">{t(keyIssue)}</p>}
          {addError && <p id={keyId + "-add-error"} className="setting-error" role="alert">
            {addError.previous
              ? <>{t("settings.keyPool.previousAddFailed")} {addError.message}</>
              : t("settings.usage.error", { message: addError.message })}
          </p>}
          {/* maxLength로 별명을 조용히 자르지 않고 입력 전체의 UTF-8 바이트 수를 검사한다. */}
          {labelTooLong ? (
            <p id={labelErrorId} className="setting-error" role="alert">{t("settings.keyPool.labelTooLong", { max: KEY_POOL_LABEL_MAX_BYTES })}</p>
          ) : null}
          <label className="zai-route-model" htmlFor={keyId}>
            <span>{t("settings.keyPool.strategy")}</span>
            <select
              id={keyId}
              className="setting-select"
              value={strategyDraft?.value ?? strategy}
              aria-describedby={strategyDraft?.error !== undefined ? keyId + "-strategy-error" : undefined}
              disabled={busy || !controller || !poolLive}
              onChange={(event) => void changeStrategy(event.target.value as GatewayPoolStrategy)}
            >
              <option value="round_robin">{t("settings.keyPool.strategy.roundRobin")}</option>
              <option value="fill_first">{t("settings.keyPool.strategy.fillFirst")}</option>
            </select>
          </label>
          {strategyDraft?.error !== undefined && <>
            <p id={keyId + "-strategy-error"} className="setting-error" role="alert">
              {t("settings.keyPool.strategy.failed", {
                message: strategyDraft.error,
                current: t(strategy === "round_robin" ? "settings.keyPool.strategy.roundRobin" : "settings.keyPool.strategy.fillFirst"),
              })}
            </p>
            <button type="button" disabled={busy || !controller || !poolLive}
              onClick={() => void changeStrategy(strategyDraft.value)}>
              {t("settings.keyPool.strategy.retry")}
            </button>
          </>}
          <p className="muted">{t("settings.keyPool.strategy.note")}</p>
          <p className="muted">{t("settings.keyPool.security")}</p>
        </>
      )}
      {error && !failedRemoval ? <p className="setting-error" role="alert">{t("settings.usage.error", { message: error })}</p> : null}
    </section>
  );
}

/**
 * 구 데몬이 모르는 메서드를 거절한 것인가. 데몬 디스패처는
 * `INVALID_ARGUMENT` + `unknown method "…"`로 답하고(dispatch.rs), 브리지가
 * 붙인 `METHOD_NOT_FOUND`도 받는다 — 후자는 생성된 ErrorCode 합집합에 없어
 * 문자열로 비교한다.
 */
function isUnknownMethod(value: unknown): boolean {
  if (!(value instanceof RpcClientError)) return false;
  if ((value.code as string) === "METHOD_NOT_FOUND") return true;
  return value.code === "INVALID_ARGUMENT" && value.message.startsWith("unknown method");
}

function errorText(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "object" && value !== null && "message" in value && typeof value.message === "string") {
    return value.message;
  }
  return String(value);
}
