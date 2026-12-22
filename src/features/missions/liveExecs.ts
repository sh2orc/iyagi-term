/**
 * 자원 장부에 자리를 잡은 AI 작업 실행을 작업 화면 밖(대기열 서랍·자원 표시줄)에서 읽는다.
 * 새 상태를 두지 않는다 — 미션 store의 runs/execs가 원본이다.
 */

import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Run } from "../../generated/Run";
import { isFinishedMissionState } from "./missionStatus";
import { selectLiveExecRuns } from "./runReconciliation";
import { useMissionStore } from "./store";

const NONE: string[] = [];

/**
 * `needed`인 동안의 실행 목록. store는 연 적 있는 작업의 실행만 갖고 있으므로, `readUnopened`면 이번 앱
 * 실행에서 아직 읽지 않은 진행 중 작업을 한 번 읽어 온다(작업 탭을 연 것과 같은 동기화 — 이후 변경 힌트를 따른다).
 * 수만 필요한 곳은 읽어 오지 않는다 — 정확한 수는 데몬 장부(hostWait.ts `useLedgerUsage`)가 준다.
 */
export function useLiveExecRuns(needed: boolean, readUnopened = needed): Run[] {
  const unread = useMissionStore(useShallow(s => !readUnopened ? NONE : Object.values(s.missions)
    .filter(m => m.state !== "draft" && !isFinishedMissionState(m.state) && m.archived_at === null && !s.sync[m.id])
    .map(m => m.id)));
  useEffect(() => {
    // syncMission은 실패해도 동기화 기록을 남기므로 같은 작업을 되풀이해 읽지 않는다.
    for (const id of unread) void useMissionStore.getState().syncMission(id);
  }, [unread]);
  return useMissionStore(useShallow(s => needed ? selectLiveExecRuns(s) : (NONE as unknown as Run[])));
}
