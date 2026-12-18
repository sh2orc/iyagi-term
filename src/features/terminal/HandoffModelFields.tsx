import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { CLI_MODEL_DEFAULT, HANDOFF_PROVIDERS, MINIMAX_MAIN_MODELS, usePreferences, validHandoffModel, ZAI_MAIN_MODELS, type HandoffModel, type HandoffProvider } from "../../store/preferences";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import { getManagedRunDeps } from "../workloads/managedRunDeps";
import { compactModelLabel } from "./agentModel";

export const routeNames = { opencode: "OpenCode", kimi: "Kimi Code", codex: "Codex", claude: "Claude Code", zai: "Claude Code · Z.ai Coding Plan", minimax: "Claude Code · MiniMax M Plan" };
/** Claude Code, Codex, Z.ai and MiniMax have fixed model sets; OpenCode and Kimi report their own list. */
// shortcut: copied from Codex 0.174.0's catalog (~/.codex/models_cache.json, 2026-12-08); update when Codex ships new models.
const GPT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  "gpt-6.2-sol": [...GPT_EFFORTS, "ultra"], "gpt-6.2-astra": [...GPT_EFFORTS, "ultra"], "gpt-6.1-sol": [...GPT_EFFORTS, "ultra"],
  "gpt-6-luna": GPT_EFFORTS,
};
// shortcut: copied from Claude Code 2.1.337's /model picker, default first (2026-12-08); update when the picker changes.
const FIXED_MODELS: Partial<Record<HandoffProvider, readonly string[]>> = {
  claude: ["claude-opus-5-5", "claude-fable-5-1", "claude-haiku-4-5-20251001", "claude-sonnet-5", "claude-opus-5", "claude-fable-5",
    "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"],
  codex: Object.keys(CODEX_EFFORTS),
  zai: ZAI_MAIN_MODELS,
  minimax: MINIMAX_MAIN_MODELS,
};
/** Select value for "type it in"; `<` never appears in a valid model id or effort. */
const TYPED = "<typed>";

// Detection probes every installed CLI, so fields mounted together share one run.
let detecting: Promise<RuntimeDetectResult | undefined> | null = null;
function detectRuntimes(): Promise<RuntimeDetectResult | undefined> {
  return detecting ??= Promise.resolve().then(() => getManagedRunDeps()?.client.runtimeDetect())
    .finally(() => { detecting = null; });
}

export function HandoffModelFields({ provider, value, onChange, disabled }: {
  provider: HandoffProvider;
  value: HandoffModel;
  onChange: (value: HandoffModel) => void;
  disabled?: boolean;
}): JSX.Element {
  const { t } = useI18n();
  const id = useId();
  const modelError = !validHandoffModel(provider, { model: value.model, effort: "" });
  const effortError = !validHandoffModel(provider, { model: "", effort: value.effort });
  const validation = (invalid: boolean) => invalid ? {
    "aria-invalid": true, "aria-describedby": id + "-error", "aria-errormessage": id + "-error",
  } : {};
  const fixed = FIXED_MODELS[provider];
  const [kimiModels, setKimiModels] = useState<string[]>([]);
  const [runtime, setRuntime] = useState<DetectedRuntime | undefined>();
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">(fixed ? "loaded" : "loading");
  const [retry, setRetry] = useState(0);
  const [typed, setTyped] = useState({ model: false, effort: false });
  // 다시 불러오는 동안 단추가 사라져 초점이 문서 맨 앞으로 빠진다 — 끝나면 단추(또 실패)나 모델 칸(성공)으로 돌려준다.
  const retryButton = useRef<HTMLButtonElement>(null);
  const modelSelect = useRef<HTMLSelectElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (status === "loading" || !refocus.current) return;
    refocus.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (status === "failed" ? retryButton.current : modelSelect.current)?.focus();
  }, [status]);
  useEffect(() => {
    if (FIXED_MODELS[provider]) return;
    let active = true;
    const done = (ok: boolean) => { if (active) setStatus(ok ? "loaded" : "failed"); };
    setStatus("loading");
    if (provider === "kimi") {
      Promise.resolve().then(() => getManagedRunDeps()?.client.handoffRoutes()).then(routes => {
        const aliases = routes?.kimi_catalog ?? [];
        if (active) setKimiModels(aliases);
        done(aliases.length > 0);
      }, () => done(false));
    } else {
      detectRuntimes().then(catalog => {
        const match = catalog?.runtimes.find(entry => entry.runtime === provider);
        if (active) setRuntime(match);
        done(Boolean(match));
      }, () => done(false));
    }
    return () => { active = false; };
  }, [provider, retry]);
  const entries = runtime?.models ?? [];
  const models = [...new Set([...(fixed ?? kimiModels), ...entries.map(entry => entry.id), runtime?.configured_model_id, runtime?.proven_model_id])]
    .filter((model): model is string => !!model && validHandoffModel(provider, { model, effort: "" }));
  const efforts = entries.find(entry => entry.id === value.model)?.efforts ??
    (provider === "codex" && Object.hasOwn(CODEX_EFFORTS, value.model) ? CODEX_EFFORTS[value.model] : undefined);
  const effortChoices = efforts?.length ? efforts : provider === "codex" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high", "xhigh", "max"];
  // Keep a focused custom field in typed mode even if cleared or matched by a late catalog.
  const typedModel = typed.model || (value.model !== "" && !models.includes(value.model));
  const typedEffort = typed.effort || (value.effort !== "" && !effortChoices.includes(value.effort));
  const pick = (field: "model" | "effort", next: string) => {
    setTyped(prev => ({ ...prev, [field]: next === TYPED }));
    if (next !== TYPED) onChange(field === "model" ? { model: next, effort: "" } : { ...value, effort: next });
  };
  return <fieldset className="handoff-model-fields" disabled={disabled}>
    <legend>{routeNames[provider]}</legend>
    <label htmlFor={id + "-model"}>{t("handoff.model")}
      <select id={id + "-model"} ref={modelSelect} value={typedModel ? TYPED : value.model}
        aria-controls={typedModel ? id + "-model-text" : undefined} onChange={event => pick("model", event.target.value)}>
        <option value="">{t("handoff.cliDefault")}</option>
        {models.map(model => <option key={model} value={model}>{compactModelLabel(model)}</option>)}
        <option value={TYPED}>{t("handoff.typed")}</option>
      </select>
    </label>
    {typedModel && <label htmlFor={id + "-model-text"}>{t("handoff.model")} · {t("handoff.typed")}
      <input id={id + "-model-text"} {...validation(modelError)} value={value.model} maxLength={128} placeholder={t("handoff.cliDefault")}
        onFocus={() => { if (!typed.model) pick("model", TYPED); }}
        onChange={event => onChange({ model: event.target.value, effort: "" })} />
    </label>}
    <label htmlFor={id + "-effort"}>{t("handoff.effort")}
      <select id={id + "-effort"} value={typedEffort ? TYPED : value.effort}
        aria-controls={typedEffort ? id + "-effort-text" : undefined} onChange={event => pick("effort", event.target.value)}>
        <option value="">{t("handoff.cliDefault")}</option>
        {effortChoices.map(effort => <option key={effort} value={effort}>{effort}</option>)}
        <option value={TYPED}>{t("handoff.typed")}</option>
      </select>
    </label>
    {typedEffort && <label htmlFor={id + "-effort-text"}>{t("handoff.effort")} · {t("handoff.typed")}
      <input id={id + "-effort-text"} {...validation(effortError)} value={value.effort} maxLength={32} placeholder={t("handoff.cliDefault")}
        onFocus={() => { if (!typed.effort) pick("effort", TYPED); }}
        onChange={event => onChange({ ...value, effort: event.target.value })} />
    </label>}
    {status === "loading" && <span role="status">{t("handoff.catalogLoading")}</span>}
    {provider === "opencode" && status === "loaded" && models.length === 0 && (
      <span role="status">{t("handoff.catalogEmpty")}</span>
    )}
    {status === "failed" && <>
      <span role="status">{t("handoff.catalogFailed")}</span>
      <button ref={retryButton} type="button" aria-label={`${t("handoff.catalog")} — ${routeNames[provider]}`}
        onClick={() => { refocus.current = true; setRetry(n => n + 1); }}>{t("handoff.catalog")}</button>
    </>}
    {(modelError || effortError) && <span id={id + "-error"} role="alert">
      {t(provider === "opencode" && modelError && !effortError ? "handoff.invalidOpenCodeModel" : "handoff.invalidModel")}
    </span>}
  </fieldset>;
}

/**
 * Defaults for every handoff: Auto Input reservations and the terminal's switch dialog both read them.
 * Valid edits save at once, so a rule saved next to them uses what is shown.
 */
export function HandoffModelSettings(): JSX.Element {
  const { t } = useI18n();
  const saved = usePreferences(s => s.handoffModels);
  const setModel = usePreferences(s => s.setHandoffModel);
  // Keeps a half-typed value on screen; the store only accepts valid ones.
  const [drafts, setDrafts] = useState<typeof saved>({});
  // Fields mount on open: each one probes the installed CLIs for its model list.
  const [open, setOpen] = useState(false);
  // Lives inside the Auto Input rule form: Enter in a model field must not create the rule.
  return <details className="handoff-model-settings" open={open} onToggle={event => setOpen(event.currentTarget.open)}
    onKeyDown={event => { if (event.key === "Enter" && (event.target as HTMLElement).matches("input")) event.preventDefault(); }}>
    <summary>{t("automation.handoff.models")}</summary>
    {open && <>
      <p className="automation-hint">{t("automation.handoff.modelsHint")}</p>
      {HANDOFF_PROVIDERS.map(provider => <HandoffModelFields key={provider} provider={provider}
        value={drafts[provider] ?? saved[provider] ?? CLI_MODEL_DEFAULT}
        onChange={value => { setDrafts(prev => ({ ...prev, [provider]: value })); setModel(provider, value); }} />)}
    </>}
  </details>;
}
