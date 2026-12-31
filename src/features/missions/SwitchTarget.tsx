import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import "./cliUseI18n";
import { distinctBindingNames } from "./labels";
import type { OfficeBinding } from "./officeAssignment";
import { retryBindingUnavailable } from "./RetryModel";
import { reviewedInstallationFailed, reviewedTaskUnsupported } from "./usePendingBinding";

type NamedBinding = OfficeBinding & { label: string };

/** 이 할 일을 이어서 맡을 수 있는 연결. 지금과 다른 CLI를 먼저 둔다. */
export function switchTargets(models: ReadonlyMap<string, NamedBinding> | undefined, task: Task, currentId: string | null) {
  const runtime = models?.get(currentId ?? "")?.runtime;
  return models && [...models.values()]
    .filter(item => item.id !== currentId && !retryBindingUnavailable(item) && !reviewedInstallationFailed(item)
      && !reviewedTaskUnsupported(item, task.kind))
    .sort((a, b) => Number(a.runtime === runtime) - Number(b.runtime === runtime));
}

/** 멈추기 전에 이어서 쓸 연결을 고른다. 고를 것이 없으면 멈추기 전에 알린다. */
export function SwitchTarget({ targets, value, onChange, onOpenSettings }: {
  targets?: readonly NamedBinding[]; value: string; onChange: (id: string) => void; onOpenSettings: () => void;
}): JSX.Element {
  const { t } = useI18n();
  if (targets && !targets.length) return <p data-testid="switch-none">{t("missions.cliSwitch.none")}{" "}
    <button type="button" className="link" onClick={onOpenSettings}>{t("missions.create.openSettings")}</button>
  </p>;
  const name = distinctBindingNames(targets ?? []);
  return <label className="mission-switch-target">{t("missions.cliSwitch.target")}
    <select value={value} disabled={!targets} data-testid="switch-target" onChange={event => onChange(event.currentTarget.value)}>
      <option value="">{t("missions.cliSwitch.later")}</option>
      {targets?.map(item => <option key={item.id} value={item.id}>{name(item)}</option>)}
    </select>
  </label>;
}
