import type { Role } from "../../generated/Role";
import { useI18n } from "../../i18n";
import { roleLabel } from "./labels";

/** Follow the same repair path from the mission footer and the standalone team form. */
export function focusTeamInput(setup: HTMLElement | null) {
  if (!setup) return;
  const picker = setup.querySelector(".mission-role-picker");
  const fields = Array.from(picker?.querySelectorAll<HTMLSelectElement>("select:not(:disabled)") ?? []);
  const field = fields.find(item => item.getAttribute("aria-invalid") === "true")
    ?? fields.find(item => item.required && !item.value && item.options.length > 1)
    ?? picker?.querySelector<HTMLInputElement>('input[data-consent-required]:not(:disabled):not(:checked)')
    ?? fields.find(item => item.closest(".mission-shared-model"));
  if (field) {
    field.focus();
    field.closest(".mission-role-line, .mission-quick-setup-experimental, .mission-shared-model")
      ?.scrollIntoView?.({ block: "nearest" });
    return;
  }
  const details = setup.querySelector<HTMLDetailsElement>(".mission-team-single");
  if (details) details.open = true;
  (setup.querySelector<HTMLButtonElement>(".mission-quick-setup-toolbar button:not(:disabled)") ?? setup).focus();
}

export function focusRoleModel(container: HTMLElement | null, role: Role, effort = false) {
  const row = container?.querySelector<HTMLElement>(`.mission-role-line[data-role="${role}"]`);
  const model = (effort ? row?.querySelector<HTMLSelectElement>(".mission-effort select:not(:disabled)") : null)
    ?? row?.querySelector<HTMLSelectElement>(".mission-role-model select:not(:disabled)");
  if (!row || !model) return false;
  model.focus();
  // Keep the role name and effort visible alongside the focused model.
  row.scrollIntoView?.({ block: "nearest" });
  return true;
}

export function RoleShortcuts({ roles, model, disabled, edit }: {
  roles: readonly Role[];
  model: (role: Role) => string;
  disabled: boolean;
  edit: (role: Role) => void;
}) {
  const { t } = useI18n();
  return <span className="mission-role-links">
    {roles.map(role => {
      const name = roleLabel(t, role);
      const label = t("missions.teamPicker.editSeat", { role: name, model: model(role) });
      return <button key={role} type="button" className="link" data-edit-role={role}
        disabled={disabled} aria-label={label} title={label} onClick={() => edit(role)}>{name}</button>;
    })}
  </span>;
}
