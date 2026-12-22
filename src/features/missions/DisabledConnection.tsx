import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { nextModelText } from "./labels";
import type { OfficeBinding } from "./officeAssignment";

type ConnectionProps = { task: Task; binding: OfficeBinding; busy: boolean; retry?: boolean };

export function ConnectionSettingsLink({ task, binding, busy, retry }: ConnectionProps) {
  const { t } = useI18n();
  return <button type="button" className="link" disabled={busy} data-testid={retry ? "retry-model-settings" : undefined}
    onClick={() => useWorkbenchStore.getState().openSettings("missions", binding.id, {
      missionId: task.mission_id, taskId: task.id, ...(retry && { retryAttempt: task.attempt_count }),
    })}>{t("missions.error.action.openSettings")} →</button>;
}

export function DisabledConnection({ previousProvider, ...props }: ConnectionProps & { previousProvider?: string }) {
  const { t } = useI18n();
  return <span role="status" data-testid="disabled-connection">
    {t("missions.detail.connectionOff", { model: nextModelText(t, props.binding, previousProvider) })}{" "}
    <ConnectionSettingsLink {...props} />
  </span>;
}
