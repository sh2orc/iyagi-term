/**
 * 앱 셸의 AI 작업 진입점 공용 규칙: 상단 막대 버튼·명령 팔레트·메뉴 막대·단축키·
 * pane ⋯ 메뉴가 같은 가용성 판정(capability.ts)과 같은 동작을 쓴다.
 *
 * - 데몬이 프로토콜을 선언하지 않았으면: 개발 빌드는 비활성 + 사유, 프로덕션 빌드는 숨김.
 * - 데몬이 앱보다 새로우면: 비활성 + "앱을 업데이트하세요".
 */

import { t } from "../../i18n";
import { flashToast, useWorkbenchStore, type ModalState, type TabState, type WorkbenchState } from "../../store/workbenchStore";
import type { MissionListFilter, MissionSort } from "./MissionList";
import type { BatchPickerReturn, BatchPosition } from "./MissionBatch";
import type { DashboardPosition } from "./MissionDashboard";
import type { MissionMapView } from "./MissionMap";
import { missionEntryState, PRODUCTION_BUILD, type MissionEntryState } from "./capability";
import { focusedRepositoryHint, openMissionCreate } from "./entry";

export { missionEntryState, type MissionEntryState } from "./capability";

/** React 진입점용: 원시값(protocol)만 구독하고 판정은 렌더에서 한다. */
export function useMissionEntryState(): MissionEntryState {
  const protocol = useWorkbenchStore((s) => s.missionProtocol);
  return missionEntryState(protocol);
}

/** AI 작업 목록 대화상자를 연다. */
export function openMissionList(): void {
  useWorkbenchStore.getState().openModal({ kind: "mission-list" });
}

// 검색어는 방문 기록에 쓰지 않고 상세 탭과 복귀한 대화상자의 수명 동안만 보관한다.
type ListReturn = {
  query: string; filter: MissionListFilter; source: string | null;
  fleetPage?: number; sort?: MissionSort; scrollTop?: number; focusMissionId?: string; inspectedId?: string;
  batchOriginId?: string;
  batchPosition?: BatchPosition;
  batchPicker?: BatchPickerReturn;
  dashboardPosition?: DashboardPosition;
  fleetView?: { view: MissionMapView; manage: boolean; moreFilters: boolean; pinnedOnly: boolean };
};
const listReturns = new WeakMap<TabState | ModalState, ListReturn>();
// 목록 버튼은 마지막 조건을 쓰지만, 같은 탭을 여러 번 방문한 뒤 뒤로 갈 때는 각 출발점의 조건이 필요하다.
const listVisits = new WeakMap<TabState, Map<number, ListReturn>>();

export function openMissionFleet(): void {
  showFleet();
}

export function openFailedMissionFleet(): void {
  showFleet("failed");
}

// 오피스를 거쳐 돌아와도 관제의 검색 조건과 선택을 유지한다. 창을 닫으면 함께 사라진다.
export function openFleetOffice(missionId: string, scope: Pick<ListReturn,
  "query" | "filter" | "sort" | "fleetPage" | "fleetView" | "dashboardPosition" | "batchPicker" | "batchPosition">) {
  const store = useWorkbenchStore.getState();
  const modal = { kind: "ai-office", missionId } as const;
  listReturns.set(modal, { ...scope, source: store.activeTabId, inspectedId: missionId });
  store.openModal(modal);
}

// 상단에서 직접 연 오피스는 뒤에 있는 탭의 목록 기록을 물려받지 않는다.
export function fleetOfficeReturn(store: WorkbenchState) {
  return store.modal?.kind === "ai-office" ? listReturns.get(store.modal) : undefined;
}

function showFleet(filter?: "failed"): void {
  const store = useWorkbenchStore.getState();
  const modal = { kind: "mission-list" } as const;
  const saved = filter ? undefined : missionListReturn(store);
  listReturns.set(modal, saved?.fleetPage !== undefined ? saved
    : { query: "", filter: filter ?? "all", source: store.activeTabId, fleetPage: 0 });
  store.openModal(modal);
}

export function rememberMissionList(tabId: string, saved: ListReturn): void {
  const tab = useWorkbenchStore.getState().tabs.find(tab => tab.id === tabId);
  if (!tab) return;
  // 검색하지 않은 전체 목록도 뒤로 가기에서 다시 열어야 한다.
  listReturns.set(tab, saved);
  const position = window.history.state?.iyagiPosition;
  if (typeof position === "number" && saved.source !== tabId) {
    const visits = listVisits.get(tab) ?? new Map<number, ListReturn>();
    visits.set(position, saved);
    listVisits.set(tab, visits);
  }
}

function tabListReturn(store: WorkbenchState) {
  const tab = store.tabs.find(tab => tab.id === store.activeTabId);
  return tab && listReturns.get(tab);
}

export function missionListReturn(store: WorkbenchState) {
  return (store.modal && listReturns.get(store.modal)) || tabListReturn(store);
}

export function fleetReturnsToSpaces(store: WorkbenchState) {
  const view = missionListReturn(store)?.fleetView;
  return view?.view === "spaces" && !view.manage;
}

export function restoreMissionList(previous: WorkbenchState, position: number): void {
  // 연속으로 뒤로 갈 때 열린 목록은 직전에 떠난 탭의 조건을 담고 있다.
  const tab = previous.tabs.find(tab => tab.id === previous.activeTabId);
  const saved = tab && listVisits.get(tab)?.get(position);
  const store = useWorkbenchStore.getState();
  if (saved && saved.source === store.activeTabId && !store.modal) {
    const modal = { kind: "mission-list" } as const;
    listReturns.set(modal, { ...saved, focusMissionId: tab?.kind === "mission" ? tab.missionId : undefined });
    store.openModal(modal);
  }
}

/**
 * 단축키·메뉴의 "새 AI 작업": 쓸 수 있으면 보고 있는 터미널의 저장소로 대화상자를 열고,
 * 비활성이면 사유를 잠깐 알린다. 숨김 상태(프로덕션 + 프로토콜 없음)에서는 아무것도 하지 않는다.
 * 대화상자를 열었으면 true.
 */
export function requestNewMission(production: boolean = PRODUCTION_BUILD, templateId?: string): boolean {
  const store = useWorkbenchStore.getState();
  const entry = missionEntryState(store.missionProtocol, production);
  if (entry.hidden) return false;
  if (!entry.enabled) {
    if (entry.reasonKey) flashToast(t(entry.reasonKey));
    return false;
  }
  openMissionCreate(focusedRepositoryHint(store), { templateId });
  return true;
}
