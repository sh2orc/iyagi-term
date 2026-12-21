import { useId } from "react";
import type { Binding } from "../../generated/Binding";
import type { RoleBinding } from "../../generated/RoleBinding";
import { useI18n } from "../../i18n";
import { canBackUp } from "./bindingSupport";
import type { MissionTeamDraft } from "./createDraft";
import { distinctBindingNames, roleLabel } from "./labels";

// The picker retains hidden reviewer choices so that toggling review is reversible.
export function keepsTemplateModels(roles: RoleBinding[], draft: MissionTeamDraft | undefined,
  bindings: Binding[] | null, review: boolean) {
  if (!draft) return true;
  const picked = Object.entries(draft.picks).filter(([role, id]) => id && (review || role !== "reviewer"));
  return picked.length === roles.length && roles.every(({ role, primary_binding_id: id }) => {
    if (draft.picks[role] !== id) return false;
    const effort = draft.roleEfforts?.[role] ?? draft.efforts[id];
    return effort === undefined || effort === (bindings?.find(binding => binding.id === id)?.effort ?? "");
  });
}

export function MissionFallbacks({ roles, bindings, custom, enabled, disabled, onChange }: {
  roles: RoleBinding[]; bindings: Binding[]; custom: boolean; enabled: boolean; disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const { t } = useI18n();
  const hint = useId();
  const routes = roles.filter(entry => entry.fallback_binding_ids.length);
  if (!routes.length) return null;
  if (custom) return <p className="muted" role="status" data-testid="create-custom-fallbacks">
    {t("missions.create.customFallbacks")}
  </p>;

  const byId = new Map(bindings.map(binding => [binding.id, binding]));
  const connectionName = distinctBindingNames(bindings);
  const groups = new Map<string, { names: string[]; choices: string[] }>();
  for (const entry of routes) {
    const primary = byId.get(entry.primary_binding_id);
    const choices = entry.fallback_binding_ids.map(id => {
      const binding = byId.get(id);
      if (!binding) return t("missions.team.unavailable");
      return canBackUp(primary, binding, entry.role)
        ? connectionName(binding) : connectionName(binding) + " · " + t("missions.create.fallbackUnavailable");
    });
    const key = JSON.stringify([entry.fallback_binding_ids, choices]);
    const name = roleLabel(t, entry.role);
    const group = groups.get(key);
    if (group) group.names.push(name);
    else groups.set(key, { names: [name], choices });
  }
  return <div className="mission-create-fallbacks" data-testid="create-fallbacks">
    <label>
      <input type="checkbox" checked={enabled} disabled={disabled} aria-describedby={hint}
        onChange={event => onChange(event.target.checked)} />
      {t("missions.create.useFallbacks")}
    </label>
    <div id={hint} className="muted" role="status">
      {enabled ? <>
        {t("missions.create.fallbackHint")}
        {[...groups].map(([key, group]) => <div key={key}>
          <strong>{group.names.join(" · ")}</strong> → {group.choices.join(" → ")}
        </div>)}
      </> : t("missions.create.waitForReset")}
    </div>
  </div>;
}
