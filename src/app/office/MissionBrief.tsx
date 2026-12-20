import { useMemo, useState } from "react";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { microsToDollars, summarizeUsage } from "../../features/missions/costs";
import { fleetOfficeReturn, rememberMissionList } from "../../features/missions/entryPoints";
import { activePhaseLabelKey, missionStateLabelKey } from "../../features/missions/labels";
import { selectMissionRuns } from "../../features/missions/selectors";
import { openMissionTabAndSync, useMissionStore } from "../../features/missions/store";
import { showMissionBoard, useMissionUiStore } from "../../features/missions/uiStore";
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

  function openMission(decisionId?: string) {
    if (!confirmPageNavigation()) return;
    if (decisionId) {
      const decision = useMissionStore.getState().decisions[decisionId];
      if (decision?.mission_id !== mission.id || decision.state !== "open") return;
    }
    const origin = fleetOfficeReturn(useWorkbenchStore.getState());
    const tabId = openMissionTabAndSync(mission.id, mission.title);
    if (tabId === null) {
      setLimit(true);
      return;
    }
    if (origin?.inspectedId === mission.id) rememberMissionList(tabId, origin);
    if (decisionId) useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: decisionId });
    else showMissionBoard(mission, { expandCurrentStage: true });
    useWorkbenchStore.getState().closeModal();
  }

  function request(d: Decision) {
    const targets = d.affected_task_ids.map(id => labels.get(id) ?? id).join(", ") || t("missions.office.whole");
    return <button key={d.id} type="button" data-blocking={d.blocking || undefined} onClick={() => openMission(d.id)}>
      <b>{t(d.blocking ? "missions.decision.blocking" : "missions.office.nonBlocking")}</b>
      <strong>{t(`missions.banner.kind.${d.kind}`)}</strong>
      <span title={targets}>{targets}</span>
      <span>{t("missions.office.review")} →</span>
    </button>;
  }

  return <section className="office-brief" aria-label={t("missions.office.overview")}>
    <strong>{t(activePhaseLabelKey(mission) ?? missionStateLabelKey(mission.state))}</strong>
    <span>{t("missions.detail.elapsed")} · {formatElapsedTime(mission.active_time_ms)}</span>
    <details>
      <summary>{t("missions.office.usage")} · {reported}
        {usage.unknownCost > 0 && <b> · {t("missions.office.unpriced", { count: usage.unknownCost })}</b>}
      </summary>
      <UsageSummary runs={runs} />
    </details>
    <button type="button" className="office-open-board" title={t("missions.fleet.boardHint")} onClick={() => openMission()}>
      {t("missions.workspace.board")} →
    </button>
    {limit && <p role="alert">{t("missions.tabLimit", { count: MAX_MISSION_TABS })}</p>}
    {first && <div className="office-requests">
      {request(first)}
      {rest.length > 0 && <details>
        <summary>{t("missions.office.moreRequests", { count: rest.length })}</summary>
        <div>{rest.map(request)}</div>
      </details>}
    </div>}
  </section>;
}
