/**
 * agent-view 탭(05-ui §2·§6): 같은 run을 관찰하는 별도 보기 — 새 실행이
 * 아니다. MissionPage의 오른쪽 상세와 같은 RunDetail 컴포넌트를 골라 본다.
 * 작업 기록(또는 할 일)이 사라졌으면 무한 로딩 대신 탭 닫기를 권한다 — 단 이 보기가 연 뒤의
 * 동기화가 끝나기 전에는 판단하지 않는다(이전 동기화 결과로 "기록 없음"이 잠깐 비치지 않게).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { selectOpenDecisions } from "./selectors";
import { openMissionTabAndSync, useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { RunDetail } from "./RunDetail";
import { missionError, MissionErrorNotice } from "./errors";
import { classifySyncError, syncErrorCause, useMissionConnection } from "./missionConnection";
import { useArtifactText } from "./viewUtils";

const GOAL_PREVIEW_LIMIT = 80;
const goalSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** 한글 자모와 조합 이모지를 한 글자로 센다. 구형 WebView에서는 기존 코드 포인트 단위를 유지한다. */
function goalPreview(text: string): string {
  if (text.length <= GOAL_PREVIEW_LIMIT) return text;
  let count = 0;
  let end = 0;
  for (const part of goalSegmenter?.segment(text) ?? text) {
    if (count === GOAL_PREVIEW_LIMIT) return `${text.slice(0, end)}…`;
    end += typeof part === "string" ? part.length : part.segment.length;
    count++;
  }
  return text;
}

export function MissionAgentView(props: { missionId: string; taskId: string }): JSX.Element {
  const { t } = useI18n();
  const mission = useMissionStore((s) => s.missions[props.missionId] ?? null);
  const task = useMissionStore((s) => s.tasks[props.taskId]?.mission_id === props.missionId ? s.tasks[props.taskId] : null);
  const syncMission = useMissionStore((s) => s.syncMission);
  const { reconnects, status } = useMissionConnection();
  const previousReconnects = useRef(reconnects);
  const syncStatus = useMissionStore((s) => s.sync[props.missionId] ?? null);
  const detailTab = useMissionUiStore((s) => s.perMission[props.missionId]?.agentDetailTabs[props.taskId] ?? "activity");
  const patchUi = useMissionUiStore((s) => s.patchUi);

  /** 이 보기가 요청한 동기화가 한 번 끝났는가(그 전에는 로딩으로 보인다). */
  const [syncedFor, setSyncedFor] = useState<{ missionId: string; taskId: string } | null>(null);
  useEffect(() => {
    let alive = true;
    setSyncedFor(null);
    // 연결이 끊긴 동안 변경 알림을 놓칠 수 있다. 이전 연결의 조회가 진행 중이면
    // syncMission이 그 요청을 공유하므로, 끝난 뒤 새 연결에서 한 번 더 읽는다.
    const pending = previousReconnects.current !== reconnects && useMissionStore.getState().sync[props.missionId]?.loading;
    previousReconnects.current = reconnects;
    void syncMission(props.missionId).then(() => {
      if (alive && pending) return syncMission(props.missionId);
    }).finally(() => {
      if (alive) setSyncedFor({ missionId: props.missionId, taskId: props.taskId });
    });
    return () => {
      alive = false;
    };
  }, [props.missionId, props.taskId, syncMission, reconnects]);

  const [goalAttempt, setGoalAttempt] = useState(0);
  const goal = useArtifactText(mission?.goal_ref ?? null, goalAttempt);
  const goalText = goal.error ? "" : goal.text ?? "";
  const goalLine = useMemo(() => goalPreview(goalText), [goalText]);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // 별도 탭을 연 버튼이 사라진 경우에만 작업 제목에서 탐색을 이어간다.
    if (document.activeElement === document.body) titleRef.current?.focus();
  }, [mission?.id, task?.id]);

  // mission 기록이 없거나, 이 보기의 snapshot을 다 받았는데(더 새 힌트도 없음) 이 할 일이 없으면
  // 더 기다릴 것이 없다. 동기화가 끝나기 전·진행 중에는 로딩으로 둔다.
  const settledSync = syncedFor?.missionId === props.missionId && syncedFor.taskId === props.taskId
    && !syncStatus?.loading ? syncStatus : null;
  const notFound = settledSync && (
    classifySyncError(settledSync.error) === "not_found" ||
    (mission !== null && task === null && settledSync.error === null && !settledSync.dirty && settledSync.atSeq !== "0")
  );

  // 다시 시도하는 동안 오류 알림째 로딩 문구로 바뀌어 초점이 문서로 빠진다 — 또 실패하면 새 알림의 다시 시도로 옮긴다.
  const loadingRef = useRef<HTMLDivElement | null>(null);
  const retryFocus = useRef(false);
  useEffect(() => {
    if (!retryFocus.current || !settledSync) return;
    retryFocus.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    loadingRef.current?.querySelector<HTMLButtonElement>('[data-action="retry"]')?.focus();
  }, [settledSync]);

  if (notFound) {
    const closeTab = () => {
      const workbench = useWorkbenchStore.getState();
      const tab = workbench.tabs.find(
        (candidate) => candidate.kind === "agent-view" && candidate.taskId === props.taskId,
      );
      if (tab) workbench.closeTab(tab.id);
    };
    return (
      <div className="mission-page mission-page-loading mission-not-found" data-testid="mission-not-found">
        <h2>{t("missions.notFound.title")}</h2>
        <p className="muted">{t("missions.notFound.body")}</p>
        <button type="button" onClick={closeTab} data-testid="not-found-close">
          {t("missions.notFound.closeTab")}
        </button>
      </div>
    );
  }

  const syncError = settledSync?.error ? missionError(t, syncErrorCause(settledSync.error)) : null;
  const retrySync = () => {
    if (!mission || !task) retryFocus.current = true;
    else titleRef.current?.focus();
    void syncMission(props.missionId);
  };
  const loginRecovery = syncError?.action === "login" ? (
    <div className="mission-sync-error">
      <MissionErrorNotice error={syncError} />
      <button type="button" data-action="retry" onClick={retrySync}>{t("missions.error.action.retry")}</button>
    </div>
  ) : null;

  if (!mission || !task) {
    return (
      <div className="mission-page mission-page-loading" ref={loadingRef}>
        {loginRecovery ?? (syncError ? (
          <MissionErrorNotice error={{ ...syncError, action: "retry" }} onRetry={retrySync} />
        ) : (
          <p className="muted" role="status">{t("missions.sync.loading")}</p>
        ))}
      </div>
    );
  }

  // 별도 탭은 실행 기록을 유지하고, 질문과 승인은 같은 작업의 기존 결정 화면에서 처리한다.
  const openInMission = (decisionId?: string) => {
    const state = useMissionStore.getState();
    const current = state.missions[mission.id];
    if (!current || state.tasks[task.id]?.mission_id !== current.id || status === "disconnected") return;
    if (decisionId && !selectOpenDecisions(state, current.id).some(item => item.id === decisionId)) return;
    if (openMissionTabAndSync(current.id, current.title) === null) return;
    const ui = useMissionUiStore.getState();
    if (decisionId) {
      ui.patchUi(current.id, { decisionPanelId: decisionId });
    } else {
      ui.closeSheet(current.id);
      ui.chooseRightPane(current.id, "lead");
      ui.patchUi(current.id, { narrowView: "lead", decisionPanelId: null });
    }
  };
  // 재연결 때 인증이 만료돼도 기존 실행 기록을 읽으면서 같은 탭에서 다시 조회할 수 있다.
  return (
    <div className="mission-page mode-wide mission-agent-view" data-testid="mission-agent-view">
      <header className="mission-header">
        <div className="mission-header-title">
          <h2 ref={titleRef} tabIndex={-1}>{task.title}</h2>
          {goal.error ? <>
            <span role="alert">{t("missions.agentView.goalFailed")}</span>
            <button type="button" onClick={() => setGoalAttempt(n => n + 1)}>{t("missions.error.action.retry")}</button>
          </> : goal.text === null ? (
            <span className="muted" role="status">{t("missions.agentView.goalLoading")}</span>
          ) : (
            <span className="muted" title={goalText || undefined}>· {goalLine}</span>
          )}
        </div>
      </header>
      {loginRecovery}
      <RunDetail
        mission={mission}
        task={task}
        onOpenQuestion={status === "disconnected" ? undefined : openInMission}
        onOpenLead={status === "disconnected" ? undefined : () => openInMission()}
        onSelectRelatedTask={related => useWorkbenchStore.getState().openAgentViewTab(mission.id, related.id, related.title)}
        detailTab={detailTab}
        onDetailTabChange={(tab) => {
          const { agentDetailTabs } = useMissionUiStore.getState().getUi(props.missionId);
          patchUi(props.missionId, { agentDetailTabs: { ...agentDetailTabs, [props.taskId]: tab } });
        }}
      />
    </div>
  );
}
