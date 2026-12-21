/**
 * 끝난 작업에서 새 작업 대화상자를 여는 흐름(05 §3·§9).
 *
 * - 완료: `이 결과로 후속 작업 만들기` — 이전 제목과 원래 목표를 인용한 초안.
 * - 실패·취소: `같은 목표로 새 작업` — 원래 목표 그대로.
 *
 * 목표 원문은 store에 두지 않으므로 goal artifact를 화면 수명 캐시로 다시 읽는다.
 * 읽지 못해도 대화상자는 연다(후속 초안은 제목만, 같은 목표는 빈 입력).
 */

import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { readArtifactText } from "./bodyCache";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { focusedRepositoryHint, openMissionCreate, type OpenMissionCreateOptions } from "./entry";

export type NewMissionSource = "follow-up" | "same-goal" | "choose-repository";

let cancelPendingOpen: (() => void) | null = null;

export async function readGoalText(mission: Mission): Promise<string | null> {
  const client = getMissionClient();
  if (!client) return null;
  try {
    return await readArtifactText(client, mission.goal_ref.id, Number(mission.goal_ref.bytes));
  } catch {
    return null;
  }
}

/** 새 작업 대화상자에 넣을 목표 초안. */
export function newMissionGoalDraft(mission: Pick<Mission, "title">, source: NewMissionSource, goal: string | null): string | null {
  const original = goal?.trim() || null;
  if (source !== "follow-up") return original === null ? null : goal;
  return original !== null
    ? t("missions.followUp.goalDraft", { title: mission.title, goal: original })
    : t("missions.followUp.goalDraftNoGoal", { title: mission.title });
}

/** 저장소 복구 시에는 원래 경로나 현재 터미널을 추정하지 않고 사용자가 직접 선택한다. */
export async function openNewMissionFrom(
  mission: Mission, source: NewMissionSource, stillCurrent: () => boolean = () => true,
  open: (path: string | null, options: OpenMissionCreateOptions) => void = openMissionCreate,
): Promise<void> {
  cancelPendingOpen?.();
  const path = source === "choose-repository" ? null
    : mission.repository_path || focusedRepositoryHint(useWorkbenchStore.getState());
  // 목표를 기다리는 동안 새 초안을 열었다가 닫아도 이전 요청은 다시 열지 않는다.
  const unsubscribe = useWorkbenchStore.subscribe((next, previous) => {
    if (next.missionCreate !== previous.missionCreate || next.activeTabId !== previous.activeTabId
      || next.page !== previous.page || next.modal !== previous.modal) cancel();
  });
  // 목표를 읽는 중 연결 대상이 바뀌면 이전 데몬의 목표로 새 작업을 열지 않는다.
  const unsubscribeClient = subscribeMissionClient(cancel);
  function cancel() {
    if (cancelPendingOpen !== cancel) return;
    unsubscribe();
    unsubscribeClient();
    cancelPendingOpen = null;
  }
  cancelPendingOpen = cancel;
  try {
    const goal = await readGoalText(mission);
    if (cancelPendingOpen === cancel && stillCurrent()) {
      open(path, {
        goal: newMissionGoalDraft(mission, source, goal),
        ...(source === "follow-up" ? { followUpOf: mission.id } : { sameGoalOf: mission.id }),
      });
    }
  } finally {
    cancel();
  }
}
