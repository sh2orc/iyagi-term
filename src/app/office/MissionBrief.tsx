import { useMemo, useState } from "react";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { microsToDollars, summarizeUsage } from "../../features/missions/costs";
import { fleetOfficeReturn, rememberMissionList } from "../../features/missions/entryPoints";
import { flowStages, type FlowStage } from "../../features/missions/executionKind";
import { flowChecks, flowReview } from "../../features/missions/flowEvidence";
import { fleetChatPosition, type FleetChatPosition } from "../../features/missions/fleetInbox";
import { activePhaseLabelKey, missionStateLabelKey } from "../../features/missions/labels";
import { isCurrentRequest, requestOrder, selectMissionRuns } from "../../features/missions/selectors";
import { openMissionTabAndSync, useMissionStore } from "../../features/missions/store";
import { showMissionBoard, useMissionUiStore } from "../../features/missions/uiStore";
import { UsageSummary } from "../../features/missions/UsageSummary";
import { formatElapsedTime } from "../../features/missions/viewUtils";
import { confirmPageNavigation } from "../pageRoutes";

export function useOfficeNavigation(mission: Mission | undefined, pinnedTaskId?: string, chat?: FleetChatPosition) {
  const [limit, setLimit] = useState(false);
  function openMission(decisionId?: string, stage?: FlowStage) {
    if (!mission || !confirmPageNavigation()) return;
    const state = useMissionStore.getState();
    const live = state.missions[mission.id];
    if (!live) return;
    let focusTaskId = pinnedTaskId;
    if (decisionId) {
      const decision = state.decisions[decisionId];
      if (decision?.mission_id !== mission.id || decision.state !== "open" ||
          !isCurrentRequest(decision, id => state.tasks[id])) return;
      focusTaskId = decision.affected_task_ids.length === 1 ? decision.affected_task_ids[0] : undefined;
    }
    if (focusTaskId && state.tasks[focusTaskId]?.mission_id !== mission.id) focusTaskId = undefined;
    const origin = fleetOfficeReturn(useWorkbenchStore.getState());
    const tabId = openMissionTabAndSync(live.id, live.title);
    if (tabId === null) {
      setLimit(true);
      return;
    }
    if (origin?.inspectedId === mission.id) rememberMissionList(tabId, origin);
    // Keep the seat for the return trip without routing the board to its chat
    // when the user asked to inspect a request or a workflow stage.
    const seat = pinnedTaskId ?? focusTaskId;
    const position = chat && fleetChatPosition(chat.taskId, chat);
    showMissionBoard(live, {
      expandCurrentStage: true, stage, focusTaskId: stage ? undefined : focusTaskId,
      chat: decisionId || stage ? undefined : position,
      officeReturn: (decisionId || stage) && seat
        ? { taskId: seat, chat: position, source: decisionId ? "decision" : "stage" }
        : stage ? { source: "stage" } : undefined,
    });
    if (decisionId) useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: decisionId });
    useWorkbenchStore.getState().closeModal();
  }
  return { limit, openMission, pinnedTaskId, chat };
}

export type StageActivity = Map<FlowStage, { running: number; waiting: number }>;

export function MissionBrief({ mission, decisions, labels, navigation, byId, activity }: {
  mission: Mission; decisions: readonly Decision[]; labels: Map<string, string>;
  byId: ReadonlyMap<string, Task>; activity: StageActivity;
  navigation: ReturnType<typeof useOfficeNavigation>;
}) {
  const { t } = useI18n();
  const runs = useMissionStore(s => selectMissionRuns(s, mission.id));
  const { limit, openMission, pinnedTaskId, chat } = navigation;
  const usage = useMemo(() => summarizeUsage(runs), [runs]);
  const findings = useMissionStore(s => mission.candidate_id ? s.findings : null);
  const verifications = useMissionStore(s => mission.candidate_id ? s.verifications : null);
  const review = useMemo(() => flowReview(mission, findings ? Object.values(findings) : []), [mission, findings]);
  const checks = useMemo(() => flowChecks(mission, byId, verifications ? Object.values(verifications) : []),
    [mission, byId, verifications]);
  const current = mission.phase === "done" ? "awaiting_acceptance" : mission.phase;
  const reported = usage.reportedRuns
    ? t("missions.cost.reported", { amount: "$" + microsToDollars(usage.observed) })
    : t("missions.cost.notReported");
  // Keep the oldest request first within each priority, without mutating store data.
  const [first, ...rest] = [...decisions].sort(requestOrder);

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
    <button type="button" className="office-open-board" title={pinnedTaskId ? labels.get(pinnedTaskId) : t("missions.fleet.boardHint")} onClick={() => openMission()}>
      {t(chat ? "missions.office.continueOnBoard" : pinnedTaskId ? "missions.office.locateOnBoard" : "missions.workspace.board")} →
    </button>
    {limit && <p role="alert">{t("missions.tabLimit", { count: MAX_MISSION_TABS })}</p>}
    <nav className="office-stages" aria-label={t("missions.flow.title")}>
      {flowStages.map((stage, index) => {
        const live = activity.get(stage);
        const name = t(`missions.flow.${stage}`);
        const failed = stage === "validating" && checks.failed > 0;
        const open = stage === "reviewing" && review.open > 0;
        const evidence = failed ? t("missions.flow.failedChecks", { count: checks.failed })
          : open ? t("missions.flow.open", { count: review.open })
          : stage === "validating" && checks.total && mission.candidate_id
            ? t("missions.flow.checks", { done: checks.done, total: checks.total })
          : stage === "reviewing" && !mission.policy.require_independent_review && !live ? t("missions.flow.optional")
          : null;
        const status = [live?.running && t("missions.flow.runningTasks", { count: live.running }),
          live?.waiting && t("missions.flow.waitingTasks", { count: live.waiting }), evidence].filter(Boolean).join(" · ");
        const action = t("missions.office.openStage", { stage: name });
        const blockers = open && review.blocking ? t("missions.flow.blockers", { count: review.blocking }) : null;
        return <button type="button" key={stage} data-phase={stage} aria-current={stage === current ? "step" : undefined}
          data-live={!!live?.running || undefined} data-warning={failed || !!blockers || !!live?.waiting || undefined}
          title={[action, blockers].filter(Boolean).join(" · ")} aria-label={[action, status, blockers].filter(Boolean).join(" · ")}
          onClick={() => openMission(undefined, stage)}>
          <span aria-hidden="true">{index + 1}</span> {name}
          {status && <small>{status}</small>}
        </button>;
      })}
    </nav>
    {first && <div className="office-requests">
      {request(first)}
      {rest.length > 0 && <details>
        <summary>{t("missions.office.moreRequests", { count: rest.length })}</summary>
        <div>{rest.map(request)}</div>
      </details>}
    </div>}
  </section>;
}
