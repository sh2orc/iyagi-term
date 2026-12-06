import { useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { CLI_MODEL_DEFAULT, HANDOFF_PROVIDERS, usePreferences, validHandoffModel, ZAI_MAIN_MODELS, type HandoffModel, type HandoffProvider } from "../../store/preferences";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { getManagedRunDeps } from "../workloads/managedRunDeps";
import { anthropicModelId } from "../missions/QuickSetup";

const routeNames = { opencode: "OpenCode", kimi: "Kimi Code", codex: "Codex", claude: "Claude Code", zai: "Claude Code · Z.ai Coding Plan" };

export function HandoffModelFields({ provider, value, onChange, disabled }: {
  provider: HandoffProvider;
  value: HandoffModel;
  onChange: (value: HandoffModel) => void;
  disabled?: boolean;
}): JSX.Element {
  const { t } = useI18n();
  const id = "handoff-" + useId().replaceAll(":", "");
  const [kimiModels, setKimiModels] = useState<string[]>([]);
  const [runtime, setRuntime] = useState<DetectedRuntime | undefined>();
  const [status, setStatus] = useState<"idle" | "loading" | "loaded" | "failed">("idle");
  const pending = useRef(false);
  const load = async () => {
    if (pending.current) return;
    pending.current = true;
    setStatus("loading");
    try {
      if (provider === "kimi") {
        const aliases = (await getManagedRunDeps()?.client.handoffRoutes())?.kimi_catalog ?? [];
        setKimiModels(aliases);
        setStatus(aliases.length ? "loaded" : "failed");
        return;
      }
      const catalog = await getManagedRunDeps()?.client.runtimeDetect();
      const match = catalog?.runtimes.find(entry => entry.runtime === (provider === "zai" ? "claude" : provider));
      setRuntime(match);
      setStatus(match ? "loaded" : "failed");
    } catch { setStatus("failed"); }
    finally { pending.current = false; }
  };
  const entries = provider === "zai"
    ? runtime?.alt_models?.find(route => route.provider_id === "zai-coding-plan")?.models ?? []
    : runtime?.models ?? [];
  const candidates = provider === "zai" ? [...ZAI_MAIN_MODELS] : provider === "claude" ? ["opus", "sonnet", "haiku"] : [...kimiModels];
  for (const model of [...entries.map(entry => entry.id), runtime?.configured_model_id, runtime?.proven_model_id]) {
    if (model && (provider !== "claude" || anthropicModelId(model)) && validHandoffModel(provider, { model, effort: "" })) candidates.push(model);
  }
  const efforts = entries.find(entry => entry.id === value.model)?.efforts;
  const hints = efforts?.length ? efforts : provider === "codex" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high", "xhigh", "max"];
  return <fieldset className="handoff-model-fields" disabled={disabled}>
    <legend>{routeNames[provider]}</legend>
    <label>{t("handoff.model")}
      <input list={id + "-models"} value={value.model} maxLength={128} placeholder={t("handoff.cliDefault")}
        onChange={event => onChange({ model: event.target.value, effort: "" })} />
    </label>
    <datalist id={id + "-models"}>{[...new Set(candidates)].map(model => <option key={model} value={model} />)}</datalist>
    <label>{t("handoff.effort")}
      <input list={id + "-efforts"} value={value.effort} maxLength={32} placeholder={t("handoff.cliDefault")}
        onChange={event => onChange({ ...value, effort: event.target.value })} />
    </label>
    <datalist id={id + "-efforts"}>{hints.map(effort => <option key={effort} value={effort} />)}</datalist>
    {status !== "loaded" && <button type="button" disabled={status === "loading"} onClick={() => void load()}>
      {t(status === "loading" ? "handoff.catalogLoading" : "handoff.catalog")}
    </button>}
    {status === "failed" && <span role="status">{t("handoff.catalogFailed")}</span>}
    {!validHandoffModel(provider, value) && <span role="alert">{t("handoff.invalidModel")}</span>}
  </fieldset>;
}

export function HandoffModelSettings(): JSX.Element {
  const { t } = useI18n();
  const saved = usePreferences(s => s.handoffModels);
  const setModel = usePreferences(s => s.setHandoffModel);
  const [drafts, setDrafts] = useState<typeof saved>({});
  const dirty = HANDOFF_PROVIDERS.filter(provider => {
    const draft = drafts[provider];
    const old = saved[provider] ?? CLI_MODEL_DEFAULT;
    return draft && (draft.model !== old.model || draft.effort !== old.effort);
  });
  return <section className="integration-block" data-setting-id="handoffModels">
    <h2>{t("settings.item.handoffModels.label")}</h2>
    <p>{t("settings.item.handoffModels.description")}</p>
    {HANDOFF_PROVIDERS.map(provider => <HandoffModelFields key={provider} provider={provider}
      value={drafts[provider] ?? saved[provider] ?? CLI_MODEL_DEFAULT} onChange={value => setDrafts(prev => ({ ...prev, [provider]: value }))} />)}
    <button type="button" disabled={!dirty.length || dirty.some(provider => !validHandoffModel(provider, drafts[provider]!))}
      onClick={() => { dirty.forEach(provider => setModel(provider, drafts[provider]!)); setDrafts({}); }}>{t("handoff.saveModels")}</button>
  </section>;
}
