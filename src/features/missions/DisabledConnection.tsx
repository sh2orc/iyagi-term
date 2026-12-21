import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { nextModelText } from "./labels";
import type { OfficeBinding } from "./officeAssignment";

export function DisabledConnection({ task, binding, busy, retry, previousProvider }: {
  task: Task; binding: OfficeBinding; busy: boolean; retry?: boolean; previousProvider?: string;
}) {
  const { t } = useI18n();
  return <span role="status" data-testid="disabled-connection">
    {t("missions.detail.connectionOff", { model: nextModelText(t, binding, previousProvider) })}{" "}
    <button type="button" className="link" disabled={busy} data-testid={retry ? "retry-model-settings" : undefined}
      onClick={() => useWorkbenchStore.getState().openSettings("missions", binding.id, {
        missionId: task.mission_id, taskId: task.id, ...(retry && { retryAttempt: task.attempt_count }),
      })}>{t("missions.error.action.openSettings")} →</button>
  </span>;
}
