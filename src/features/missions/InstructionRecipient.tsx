import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { runModelText, llmName } from "./labels";
import { teamAssignment, type OfficeBinding } from "./officeAssignment";
import { useMissionStore } from "./store";
import type { RecipientRunProblem } from "./messageSubmission";

export function RecipientRunNotice({ missionId, problem, id, focusEditor }: {
  missionId: string; problem: RecipientRunProblem;
  id: string; focusEditor: () => void;
}) {
  const { t } = useI18n();
  const checking = useMissionStore(s => !!s.sync[missionId]?.loading);
  return <div className="mission-draft-recipient team-check-run">
    <span id={id} role="status">{t(checking ? "missions.sync.loading" : problem)}</span>
    <button type="button" disabled={checking} onClick={() => {
      focusEditor();
      void useMissionStore.getState().syncMission(missionId);
    }}>{t("missions.sync.retry")}</button>
  </div>;
}

// Show the same upcoming assignment that will be checked when sending.
export function InstructionRecipient({ mission, task, assigned, showDefaultEffort, previous, previousProvider }: {
  mission: Mission; task: Task; assigned?: OfficeBinding; showDefaultEffort?: boolean;
  previous?: { id: string; attempt?: number };
  previousProvider?: string;
}) {
  const { t } = useI18n();
  const active = useMissionStore(s => task.mission_id === mission.id && task.active_run_id ? s.runs[task.active_run_id] : null);
  const prior = useMissionStore(s => {
    if (!previous || previous.id === task.active_run_id || task.mission_id !== mission.id) return null;
    const run = s.runs[previous.id];
    return run?.id === previous.id && run.task_id === task.id && run.mission_id === mission.id &&
      (previous.attempt === undefined || previous.attempt === run.attempt) ? run : null;
  });
  const { run, binding, model, labelKey } = teamAssignment(task, active ?? null, task.active_run_id ? undefined : assigned);
  const priorBinding = prior?.binding_snapshot;
  const providerChanged = priorBinding && binding && priorBinding.runtime === binding.runtime &&
    priorBinding.provider_id && binding.provider_id && priorBinding.provider_id !== binding.provider_id;
  const showProvider = !task.active_run_id || providerChanged || (previousProvider && previousProvider !== binding?.provider_id);
  return <>
    {prior && <><br />
      {[t("missions.talk.previousRun"), t("missions.team.attempt", { n: prior.attempt }),
        runModelText(prior), providerChanged && priorBinding?.provider_id].filter(Boolean).join(" · ")}
      {" → "}<strong>{t(task.active_run_id ? "missions.composer.currentAgent" : "missions.composer.nextModel")}</strong>
    </>}
    {run && " · " + t("missions.team.attempt", { n: run.attempt })}
    {binding && " · " + llmName(binding)}
    {showProvider && binding?.provider_id && " · " + binding.provider_id}
    {model && " · " + t(labelKey) + " " + model}
    {(binding?.effort || (binding && showDefaultEffort)) && " · Effort " + (binding?.effort ?? t("missions.settings.effortDefault"))}
  </>;
}
