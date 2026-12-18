import { useMemo, useState } from "react";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { microsToDollars, summarizeUsage } from "../../features/missions/costs";
import { missionStateLabelKey } from "../../features/missions/labels";
import { selectMissionRuns } from "../../features/missions/selectors";
import { openMissionTabAndSync, useMissionStore } from "../../features/missions/store";
import { useMissionUiStore } from "../../features/missions/uiStore";
import { UsageSummary } from "../../features/missions/UsageSummary";
import { formatElapsedTime } from "../../features/missions/viewUtils";
import { confirmPageNavigation } from "../pageRoutes";

export function MissionBrief({ mission, decisions, labels }: {
  mission: Mission; decisions: Decision[]; labels: Map<string, string>;
}) {
  const { t } = useI18n();
  const runs = useMissionStore(s => selectMissionRuns(s, mission.id));
  const [limit, setLimit] = useState(false);

  const usage = useMemo(() => summarizeUsage(runs), [runs]);
  const reported = usage.reportedRuns
    ? t("missions.cost.reported", { amount: "$" + microsToDollars(usage.observed) })
    : t("missions.cost.notReported");
  // Keep the oldest request first within each priority, without mutating store data.
  const [first, ...rest] = [...decisions].sort((a, b) => Number(b.blocking) - Number(a.blocking));

  function review(id: string) {
    if (!confirmPageNavigation()) return;
    const decision = useMissionStore.getState().decisions[id];
    if (decision?.mission_id !== mission.id || decision.state !== "open") return;
    if (openMissionTabAndSync(mission.id, mission.title) === null) {
      setLimit(true);
      return;
    }
    useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: id });
    useWorkbenchStore.getState().closeModal();
  }

  function request(d: Decision) {
    const targets = d.affected_task_ids.map(id => labels.get(id) ?? id).join(", ") || t("missions.office.whole");
    return <button key={d.id} type="button" data-blocking={d.blocking || undefined} onClick={() => review(d.id)}>
      <b>{t(d.blocking ? "missions.decision.blocking" : "missions.office.nonBlocking")}</b>
      <strong>{t(`missions.banner.kind.${d.kind}`)}</strong>
      <span title={targets}>{targets}</span>
      <span>{t("missions.office.review")} →</span>
    </button>;
  }

  return <section className="office-brief" aria-label={t("missions.office.overview")}>
    <strong>{t(missionStateLabelKey(mission.state))}</strong>
    <span>{t("missions.detail.elapsed")} · {formatElapsedTime(mission.active_time_ms)}</span>
    <details>
      <summary>{t("missions.office.usage")} · {reported}
        {usage.unknownCost > 0 && <b> · {t("missions.office.unpriced", { count: usage.unknownCost })}</b>}
      </summary>
      <UsageSummary runs={runs} />
    </details>
    {first && <div className="office-requests">
      {request(first)}
      {rest.length > 0 && <details>
        <summary>{t("missions.office.moreRequests", { count: rest.length })}</summary>
        <div>{rest.map(request)}</div>
      </details>}
      {limit && <p role="alert">{t("missions.tabLimit", { count: MAX_MISSION_TABS })}</p>}
    </div>}
  </section>;
}
