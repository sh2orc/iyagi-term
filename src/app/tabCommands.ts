/**
 * 탭 닫기 요청 — 탭 ×·탭 메뉴·메뉴 막대가 같은 규칙을 쓴다.
 *
 * terminal 탭은 모든 pane의 닫기 확인(창만 닫기 / 터미널도 종료)을 거친 뒤 탭을 닫는다. mission 계열
 * 탭 닫기는 로컬 숨김이다(05 §8) — 종료 확인·취소 요청이 없고 실행은 데몬에 그대로 있다. mission 탭을
 * 닫으면 "계속 실행되며 AI 작업 목록에서 다시 열 수 있다"를 잠깐 알린다(토스트는 행동 버튼이 없어 문구만).
 */

import type { MissionState } from "../generated/MissionState";
import { t } from "../i18n";
import { useMissionStore } from "../features/missions/store";
import type { SessionController } from "../features/terminal/sessionController";
import { listLeaves } from "../features/terminal/splitTree";
import { flashToast, selectActiveTab, useWorkbenchStore } from "../store/workbenchStore";

/**
 * mission 탭을 닫을 때의 안내 문구 키 — "계속 실행됩니다"는 실행 중인 작업에만 쓴다. 끝났거나 초안·일시정지·
 * 멈추는 중인 작업에 그렇게 말하면 방금 멈춘 작업이 다시 도는 것처럼 읽힌다.
 * 요약을 아직 모르면(null) 실행 중으로 안내한다 — 닫는다고 취소되지 않는다는 사실이 더 중요하다.
 */
export function missionTabClosedNoticeKey(state: MissionState | null): string {
  return state === null || state === "running" ? "missions.tabClosed.running" : "missions.tabClosed.finished";
}

export function requestCloseTab(controller: Pick<SessionController, "requestClosePanes">, tabId: string): void {
  const tab = useWorkbenchStore.getState().tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  if (tab.kind !== "terminal") {
    // 확인창 없이 닫히는 탭의 닫기 단추에 초점이 있었다면 같은 탭 목록에서 탐색을 이어간다.
    const focused = typeof document === "undefined" ? null : document.activeElement;
    const closing = focused?.matches(".tab-close") ? focused.closest<HTMLElement>('[role="tab"][aria-selected="true"]') : null;
    const list = closing?.dataset.tabId === tabId ? closing.closest('[role="tablist"]') : null;
    useWorkbenchStore.getState().closeTab(tabId);
    if (list && (document.activeElement === focused || document.activeElement === document.body)) {
      const active = selectActiveTab(useWorkbenchStore.getState());
      if (active && active.kind !== "terminal") {
        Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'))
          .find(element => element.dataset.tabId === active.id)?.focus();
      }
    }
    if (tab.kind === "mission") {
      const state = useMissionStore.getState().missions[tab.missionId]?.state ?? null;
      flashToast(t(missionTabClosedNoticeKey(state)));
    }
    return;
  }
  controller.requestClosePanes(
    listLeaves(tab.root).map((leaf) => leaf.id),
    tabId,
  );
}
