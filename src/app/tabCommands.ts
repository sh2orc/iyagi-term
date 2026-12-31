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
import { refocusActiveTerminal } from "./focusTerminal";

/**
 * mission 탭을 닫을 때의 안내 문구 키 — "계속 실행됩니다"는 실행 중인 작업에만 쓴다. 끝났거나 초안·일시정지·
 * 멈추는 중인 작업에 그렇게 말하면 방금 멈춘 작업이 다시 도는 것처럼 읽힌다.
 * 요약을 아직 모르면(null) 실행 중으로 안내한다 — 닫는다고 취소되지 않는다는 사실이 더 중요하다.
 */
export function missionTabClosedNoticeKey(state: MissionState | null): string {
  return state === null || state === "running" ? "missions.tabClosed.running" : "missions.tabClosed.finished";
}

/**
 * 보고 있지 않은 탭이 확인창 없이 닫히면(빈 탭, 끝난 셸, '닫을 때 종료' 설정, AI 작업 탭) 탭 전환도 대화상자도 없어
 * 초점을 돌려줄 계기가 없다 — 그 탭 안에 있던 초점은 탭과 함께 사라져 화살표도 입력도 닿지 않는다. 그래서 미리
 * 옮긴다: 키보드로 닫았으면 선택된 탭에서 탐색을 이어가고, 아니면 보고 있는 터미널로 간다.
 */
function keepFocusAfterInactiveClose(controller: Pick<SessionController, "focusPaneTerminal">, tabId: string): void {
  if (typeof document === "undefined" || useWorkbenchStore.getState().modal !== null) return;
  const focused = document.activeElement;
  const inside = focused?.closest<HTMLElement>('[role="tab"]')?.dataset.tabId === tabId;
  if (focused && focused !== document.body && !inside) return;
  // shortcut: 키보드로 닫았는지를 초점 표시로 짐작한다 — 화살표로 간 탭의 ×를 마우스로 눌러도 키보드로 볼 수 있다.
  // 탭 ×가 아는 값(Workbench의 onClose(keyboard))을 인자로 넘겨받게 되면 그 값으로 바꾼다.
  const keyboard = inside && focused?.matches(":focus-visible") === true;
  // 마우스로 닫을 때는 탭 줄이 선택된 탭 쪽으로 밀리지 않게 한다.
  document.querySelector<HTMLElement>('.tab-bar [role="tab"][aria-selected="true"]')?.focus({ preventScroll: !keyboard });
  if (!keyboard) refocusActiveTerminal(controller);
}

export function requestCloseTab(controller: Pick<SessionController, "requestClosePanes" | "focusPaneTerminal">, tabId: string): void {
  const { tabs, activeTabId } = useWorkbenchStore.getState();
  const tab = tabs.find((candidate) => candidate.id === tabId);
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
    if (activeTabId !== tabId) keepFocusAfterInactiveClose(controller, tabId);
    return;
  }
  controller.requestClosePanes(
    listLeaves(tab.root).map((leaf) => leaf.id),
    tabId,
  );
  if (activeTabId !== tabId) keepFocusAfterInactiveClose(controller, tabId);
}
