import type { Role } from "../../generated/Role";
import { useI18n } from "../../i18n";
import { roleLabel } from "./labels";

export function focusRoleModel(container: HTMLElement | null, role: Role) {
  const row = container?.querySelector<HTMLElement>(`.mission-role-line[data-role="${role}"]`);
  const model = row?.querySelector<HTMLSelectElement>(".mission-role-model select:not(:disabled)");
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
