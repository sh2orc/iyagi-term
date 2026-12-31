import { useId, useState, type Dispatch, type SetStateAction } from "react";
import type { Binding } from "../../generated/Binding";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSwarmCatalog } from "../../i18n/missionSwarmCatalog";
import { isTauri, tauriIpcAdapter } from "../bridge/ipc";
import { runtimeNames } from "./labels";

registerCatalog("missionSwarm", missionSwarmCatalog);

type Preset = { id: string; name: string } & Pick<Binding, "provider_id" | "auth_route">;
/** What `iyagi-termd connection add` registers for each CLI, and the provider and route the key then belongs to. */
const PRESETS: Partial<Record<Binding["runtime"], Preset[]>> = {
  opencode: [
    { id: "zai-coding", name: "Z.ai Coding Plan", provider_id: "zai-coding-plan", auth_route: "subscription" },
    { id: "zai-api", name: "Z.ai API", provider_id: "zai", auth_route: "api_key" },
    { id: "openai-api", name: "OpenAI API", provider_id: "openai", auth_route: "api_key" },
    { id: "anthropic-api", name: "Anthropic API", provider_id: "anthropic", auth_route: "api_key" },
  ],
  codex: [{ id: "codex-api", name: "OpenAI API", provider_id: "openai", auth_route: "api_key" }],
  claude: [{ id: "claude-api", name: "Anthropic API", provider_id: "anthropic", auth_route: "api_key" }],
};
type Route = Pick<Binding, "runtime"> & Partial<Pick<Binding, "provider_id" | "auth_route">>;
const presetOf = (binding: Route) => PRESETS[binding.runtime]?.find(preset =>
  preset.provider_id === binding.provider_id && preset.auth_route === binding.auth_route);

/** The desktop app hands the key to the daemon's own command. A plain browser cannot. */
export function canRegisterKey(binding: Route): boolean {
  return isTauri() && (binding.runtime === "opencode" || !!presetOf(binding));
}

/** Registers an API key and fills in the two references it gets back, so nobody has to run a command. */
export function ConnectionKey({ binding, busy, change, run }: {
  binding: Binding; busy: boolean;
  change: Dispatch<SetStateAction<Binding>>;
  /** The form's own runner: locks the form, then shows what went wrong. */
  run: (action: () => Promise<void>) => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const id = useId();
  const [key, setKey] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [added, setAdded] = useState<string>();
  const preset = presetOf(binding);
  const valid = /^[\x21-\x7e]{8,4096}$/.test(key.trim());
  const invalid = attempted && !!key && !valid;
  const add = () => {
    setAttempted(true);
    if (!preset || !valid || busy) return;
    void run(async () => {
      const refs = await tauriIpcAdapter.invoke<Pick<Binding, "endpoint_ref" | "credential_ref" | "provider_id" | "auth_route">>(
        "connection_key_add", { preset: preset.id, apiKey: key.trim() },
      ).catch((cause: { message?: string } | null) => {
        const reason = ["credential_locked", "credential_denied", "credential_unavailable"].find(code => code === cause?.message);
        throw new Error(t(`missions.connectionKey.error.${reason ?? "failed"}`));
      });
      setKey("");
      setAttempted(false);
      setAdded(refs.credential_ref ?? undefined);
      change(current => current.id !== binding.id ? current : { ...current, ...refs,
        label: current.label.trim() ? current.label : `${runtimeNames[current.runtime]} · ${preset.name}` });
    });
  };
  return <div className="mission-field is-wide" data-testid="connection-key">
    <span id={id + "-hint"} className="mission-field-hint">{t("missions.connectionKey.hint")}</span>
    <div className="mission-field-row">
      {binding.runtime === "opencode" && <label className="mission-field">
        <span className="mission-field-label">{t("missions.connectionKey.kind")}</span>
        <select value={preset?.id ?? ""} disabled={busy} onChange={event => {
          const next = PRESETS.opencode!.find(item => item.id === event.target.value)!;
          // A key and a model belong to one provider.
          setKey("");
          change(current => ({ ...current, provider_id: next.provider_id, auth_route: next.auth_route,
            model_id: "", effort: null, credential_ref: null, endpoint_ref: null }));
        }}>
          {!preset && <option value="" disabled>{t("missions.connectionKey.pick")}</option>}
          {PRESETS.opencode!.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label className="mission-field">
        <span className="mission-field-label">{t("missions.connectionKey.key")}</span>
        <input type="password" value={key} readOnly={busy} autoComplete="off" spellCheck={false}
          aria-invalid={invalid || undefined} aria-describedby={invalid ? id + "-invalid" : id + "-hint"}
          onChange={event => setKey(event.target.value)} onBlur={() => setAttempted(true)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }} />
      </label>
      <button type="button" disabled={busy || !preset || !valid} onClick={add}>{t("missions.connectionKey.add")}</button>
    </div>
    {invalid && <span id={id + "-invalid"} className="setting-error" role="alert">{t("missions.connectionKey.invalid")}</span>}
    {binding.credential_ref && <span className="mission-field-hint" role="status">
      {added === binding.credential_ref ? t("missions.connectionKey.added", { action: t("missions.settings.saveModel") })
        : t("missions.connectionKey.existing")}
    </span>}
  </div>;
}
