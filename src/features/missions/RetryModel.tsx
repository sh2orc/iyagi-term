import { useMemo } from "react";
import type { Binding } from "../../generated/Binding";
import type { LaunchPolicy } from "../../generated/LaunchPolicy";
import type { Mission } from "../../generated/Mission";
import { microsToDollars, summarizeUsage } from "./costs";
import { selectMissionRuns, selectTaskActionGuard, taskActionGuardHolds } from "./selectors";
import { useMissionStore } from "./store";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { validResourcePolicy } from "./bindingSupport";
import { DisabledConnection } from "./DisabledConnection";
import { nextModelText, type LabelTranslate } from "./labels";
import type { OfficeBinding } from "./officeAssignment";
import { reviewedEstimate, reviewedInstallationFailed, reviewedResources, reviewedTaskUnsupported, retryRouteChanges, type useBindingCatalog } from "./usePendingBinding";
import { formatGiB } from "../monitor/format";

export function retryResourceChanges(t: LabelTranslate, before?: LaunchPolicy, after?: LaunchPolicy) {
  if (!before || !after) return null;
  const fields = {
    cpu_slots: "hosts.resourceCpu", reservation_bytes: "missions.detail.memoryReservation",
    cpu_max_cores: "caps.limit.cpu_max_cores", memory_max_bytes: "caps.limit.memory_max_bytes",
    pids_max: "caps.limit.pids_max", enforcement: "policy.legend",
  } as const satisfies Record<keyof LaunchPolicy, string>;
  const changes: string[] = [];
  for (const key of Object.keys(fields) as (keyof LaunchPolicy)[]) {
    if (before[key] === after[key]) continue;
    const value = (policy: LaunchPolicy) => {
      const raw = policy[key];
      if (raw == null) return t("policy.unsetPlaceholder");
      if (key === "enforcement") return t(`policy.enforcement.${policy.enforcement}.label`);
      return key.endsWith("_bytes") ? formatGiB(Number(raw)) : String(raw);
    };
    const from = value(before), to = value(after);
    // Close memory limits can round to the same display value.
    const delta = from === to && key.endsWith("_bytes")
      ? `${before[key]} B → ${after[key]} B` : `${from} → ${to}`;
    changes.push(`${t(fields[key])} ${delta}`);
  }
  return changes.length ? [t("missions.detail.resourcesChanged"), ...changes].join(" · ") : null;
}

// Undefined means no selection yet. A null estimate is subject to the unknown-cost policy.
export function useRetryCostHint(mission: Mission, next: string | null | undefined) {
  const { t } = useI18n();
  const { unknown_cost: unknownCost, max_cost_usd_micros: cap } = mission.policy;
  const runs = useMissionStore(s => next !== undefined && (unknownCost === "block" || cap != null)
    ? selectMissionRuns(s, mission.id) : null);
  const usage = useMemo(() => runs && summarizeUsage(runs), [runs]);
  if (!usage) return null;
  // Preview budget::cost_admission. The daemon rechecks the balance at dispatch.
  if (unknownCost === "block") {
    if (usage.unknownCost) return t("missions.detail.retryUnpricedHistory");
    if (next == null) return t("missions.detail.retryMissingEstimate");
  }
  if (cap == null) return null;
  const remaining = BigInt(cap) - usage.observed - usage.estimated;
  if (remaining <= 0n) return t("missions.detail.retryCapReached");
  return next != null && BigInt(next) > remaining
    ? t("missions.detail.retryOverBudget", { estimate: microsToDollars(BigInt(next)), remaining: microsToDollars(remaining) })
    : null;
}

export function retryBindingUnavailable(saved?: OfficeBinding) {
  const policy = reviewedResources(saved);
  return !saved || saved.enabled === false || (policy != null && !validResourcePolicy(policy));
}

// Start from the saved connection while keeping task-specific edits separate.
export function RetryModel({ mission, task, saved, previous, catalog, busy, effortRejected, failureDecisionId }: {
  mission: Mission;
  task: Task;
  saved?: OfficeBinding;
  previous?: Binding | null;
  catalog: ReturnType<typeof useBindingCatalog>;
  busy: boolean;
  effortRejected?: boolean;
  failureDecisionId?: string;
}) {
  const { t } = useI18n();
  const estimate = reviewedEstimate(saved);
  const costHint = useRetryCostHint(mission, estimate);
  const recovery = task.state === "blocked" && task.blocked_code === "outcome_unknown_ended";
  const focusEffort = effortRejected && task.state === "failed" && !!saved && saved.id === task.binding_id;
  const openRetrySettings = (bindingId: string) => {
    const state = useMissionStore.getState();
    const retryGuard = focusEffort && {
      ...selectTaskActionGuard(state, task),
      ...(failureDecisionId && { failureDecisionId, requireFailureAlternative: true }),
    };
    if (retryGuard && !taskActionGuardHolds(state, retryGuard)) return;
    useWorkbenchStore.getState().openSettings("missions", bindingId, {
      missionId: task.mission_id, taskId: task.id,
      ...(!recovery && { retryAttempt: task.attempt_count }),
      ...(retryGuard && { retryGuard, focusEffort: true }),
    });
  };
  if (!saved) {
    if (!catalog.failed && !catalog.models) return <>{t("missions.detail.reassignLoading")}</>;
    const missingId = catalog.models && (task.state === "failed" || recovery)
      ? task.binding_id : null;
    if (missingId) return <button type="button" className="link mission-retry-settings" disabled={busy}
      data-testid="retry-model-settings" onClick={() => openRetrySettings(missingId)}>
      {t("missions.detail.retryMissingBinding")} →
    </button>;
    return <>{t("missions.office.modelUnknown")}{" "}
      <button type="button" className="link" disabled={busy} onClick={catalog.retry}>
        {t("missions.detail.refreshBindings")}
      </button>
    </>;
  }
  if (saved.enabled === false) return <DisabledConnection task={task} binding={saved} busy={busy}
    retry={!recovery} previousProvider={previous?.provider_id} />;
  const model = nextModelText(t, saved, previous?.provider_id);
  if (retryBindingUnavailable(saved)) return <span role="status">
    {t("missions.blocked.resourcePolicy")} · {t("missions.team.repairConnection", { model })}{" "}
    <button type="button" className="link mission-retry-settings" disabled={busy}
      data-testid="retry-model-settings" onClick={() => openRetrySettings(saved.id)}>
      {t("missions.error.action.openSettings")} →
    </button>
  </span>;
  const route = previous && retryRouteChanges(t, previous, saved).join(" · ");
  const changes = retryResourceChanges(t, previous?.resource_policy, reviewedResources(saved));
  return <>
    <button type="button" className="link mission-retry-settings" disabled={busy}
      title={t("missions.detail.retrySettingsHint")} data-testid="retry-model-settings"
      onClick={() => openRetrySettings(saved.id)}>
      {focusEffort ? t("missions.detail.editRetryEffort") + " · " + model : t("missions.decision.failure.savedModel", { model })} →
    </button>
    {reviewedInstallationFailed(saved) ? <span role="status"> {t("missions.settings.probeFailed")}</span>
      : reviewedTaskUnsupported(saved, task.kind) && <span role="status"> {t("missions.compatibility.unsupported")}</span>}
    {estimate != null && <> · {t("missions.detail.retryEstimate", { amount: microsToDollars(BigInt(estimate)) })}</>}
    {route && <span> · {route}</span>}
    {changes && <span data-testid="retry-resource-changes"> {changes}</span>}
    {costHint && <span role="status" data-testid="retry-cost-hint"> {costHint}</span>}
  </>;
}
