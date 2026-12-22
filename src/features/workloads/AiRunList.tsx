/**
 * 대기열 서랍의 AI 작업 실행 목록: 관리 실행과 같은 동시 실행 자리를 쓰는 AI CLI 프로세스.
 * 행은 미션 store의 실행·프로세스 기록을 그대로 보이고, 관리(중지·재시도·모델 변경)는
 * 그 작업의 보드에 있는 기존 동작으로 넘긴다 — 여기서 따로 요청을 만들지 않는다.
 */

import type { Run } from "../../generated/Run";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { ProcessStatus } from "../missions/CliProcesses";
import { roleLabel, runModelText, runStateLabel } from "../missions/labels";
import { lastOutputText, useLivenessNow } from "../missions/lastOutput";
import { useMissionConnectionStore } from "../missions/missionConnection";
import { openMissionTabAndSync, useMissionStore } from "../missions/store";
import { showMissionBoard } from "../missions/uiStore";

export function AiRunList({ runs }: { runs: readonly Run[] }): JSX.Element | null {
  const { t } = useI18n();
  const missions = useMissionStore(s => s.missions);
  const tasks = useMissionStore(s => s.tasks);
  const disconnected = useMissionConnectionStore(s => s.status === "disconnected");
  const now = useLivenessNow(runs.length > 0);
  if (!runs.length) return null;
  const manage = (run: Run): void => {
    const state = useMissionStore.getState();
    const mission = state.missions[run.mission_id];
    if (!mission) return;
    if (openMissionTabAndSync(mission.id, mission.title) === null) {
      useWorkbenchStore.getState().setToast(t("missions.tabLimit", { count: MAX_MISSION_TABS }));
      return;
    }
    showMissionBoard(mission, {
      expandCurrentStage: true,
      focusTaskId: state.tasks[run.task_id]?.mission_id === mission.id ? run.task_id : undefined,
    });
  };
  return (
    <section className="workload-list ai-run-list" aria-label={t("queue.aiRuns", { n: runs.length })}>
      <div className="workload-list-head"><h3>{t("queue.aiRuns", { n: runs.length })}</h3></div>
      <ul>
        {runs.map(run => {
          const task = tasks[run.task_id];
          const title = task?.title || run.task_id;
          const mission = missions[run.mission_id]?.title;
          return (
            <li key={run.id} className="workload-row" data-ai-run={run.id}>
              <div className="workload-head">
                <span className="workload-title" title={mission}>{title}</span>
                <span className="workload-state">{runStateLabel(t, run.state)}</span>
              </div>
              <div className="workload-meta">
                {mission && <span style={{ overflowWrap: "anywhere" }}>{mission}</span>}
                {task && <span>{roleLabel(t, task.role)}</span>}
                <span>{runModelText(run)}</span>
                <ProcessStatus run={run} disconnected={disconnected} />
                <span>{lastOutputText(t, run, now)}</span>
              </div>
              <div className="workload-actions">
                <button type="button" disabled={!missions[run.mission_id]}
                  aria-label={[t("missions.board.manage"), title, mission].filter(Boolean).join(" · ")}
                  onClick={() => manage(run)}>{t("missions.board.manage")}</button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
