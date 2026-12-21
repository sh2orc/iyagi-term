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
import type { AgentFilter } from "./FleetAgents";
import type { BatchPickerReturn, BatchPosition } from "./MissionBatch";
import type { DashboardPosition } from "./MissionDashboard";
import type { FleetChatPosition, NoteVisit } from "./fleetInbox";
import type { MissionMapView } from "./MissionMap";
import { missionEntryState, PRODUCTION_BUILD, type MissionEntryState } from "./capability";
import { focusedRepositoryHint, openMissionCreate } from "./entry";
import { freshMissionDraftId } from "./createDraft";
import { officeDetailTab, useMissionUiStore } from "./uiStore";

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
  agentsOpen?: boolean;
  agentFilters?: { filter: AgentFilter; query: string };
  savedTeam?: { id: string; label: string; clientVersion: number };
  fleetPage?: number; sort?: MissionSort; scrollTop?: number; focusMissionId?: string; inspectedId?: string;
  batchOriginId?: string;
  batchPosition?: BatchPosition;
  batchPicker?: BatchPickerReturn;
  dashboardPosition?: DashboardPosition;
  fleetView?: { view: MissionMapView; manage: boolean; moreFilters: boolean; pinnedOnly: boolean };
};
const listReturns = new WeakMap<TabState | ModalState, ListReturn>();

type CreateRequest = NonNullable<WorkbenchState["missionCreate"]>;

// Keep navigation state in memory when the composer replaces the fleet modal.
export function openMissionFromFleet(scope: Omit<ListReturn, "source">, options: {
  teamFirst?: true; groupId?: string; path?: string | null;
  fresh?: boolean; draftId?: number; templateId?: string;
  goal?: string | null; sameGoalOf?: string | null; followUpOf?: string | null;
} = {}) {
  const store = useWorkbenchStore.getState();
  const path = options.path === undefined ? focusedRepositoryHint(store) : options.path;
  const draftId = options.fresh ? freshMissionDraftId(path ?? "") : options.draftId;
  const request: CreateRequest = options.teamFirst && store.missionCreate
    ? { ...store.missionCreate, teamFirst: true }
    : {
      kind: "mission-create", repositoryPath: path,
      ...(draftId !== undefined && { draftId }),
      ...(options.templateId && { templateId: options.templateId, selectTemplate: true as const }),
      ...(options.goal && { goal: options.goal }),
      ...(options.sameGoalOf && { sameGoalOf: options.sameGoalOf }),
      ...(options.followUpOf && { followUpOf: options.followUpOf }),
      ...(options.teamFirst && { teamFirst: true as const }),
      ...(options.groupId !== undefined && { groupId: options.groupId }),
    };
  listReturns.set(request, { ...scope, source: store.activeTabId });
  store.openModal(request);
}

export function returnToMissionFleet(request: CreateRequest, savedTeam?: ListReturn["savedTeam"]) {
  const store = useWorkbenchStore.getState();
  const origin = listReturns.get(request);
  if (store.missionCreate !== request) return;
  store.closeMissionCreate();
  if (!origin || origin.source !== store.activeTabId || store.modal || store.page !== "terminal") return;
  const modal = { kind: "mission-list" } as const;
  listReturns.set(modal, savedTeam ? { ...origin, savedTeam } : origin);
  store.openModal(modal);
}

export function missionFleetOrigin(request: CreateRequest) {
  return listReturns.get(request);
}

// A prior tab's search or fleet view can hide the mission that just left settings.
export function openMissionRecoveryList(archivedId?: string): void {
  const store = useWorkbenchStore.getState();
  const modal = { kind: "mission-list" } as const;
  listReturns.set(modal, {
    query: "", filter: archivedId ? "archived" : "all", source: store.activeTabId,
    sort: "updated", focusMissionId: archivedId,
  });
  store.openModal(modal);
}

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

// 상단 버튼은 현재 화면에서 직접 선택한 좌석만 이어받는다. 목록으로 돌아갈 위치는 복사하지 않는다.
export function openWorkspaceOffice(missionId?: string) {
  const ui = missionId ? useMissionUiStore.getState().getUi(missionId) : undefined;
  const seat = ui?.rightPane === "detail" && ui.selectedByUser && ui.selectedTaskId
    ? { taskId: ui.selectedTaskId, recordId: ui.selectedRunId ?? undefined,
      detailTab: ui.selectedRunId ? undefined : officeDetailTab(ui.detailTab) } : undefined;
  useWorkbenchStore.getState().openModal({
    kind: "ai-office", missionId, seat, fromBoard: ui?.rightPane === "board",
  });
}

// Returning through the board must keep the original room, search and pinned log.
export function openBoardOffice(missionId: string) {
  const store = useWorkbenchStore.getState();
  const modal = { kind: "ai-office", missionId, fromBoard: true } as const;
  const tab = store.tabs.find(item => item.id === store.activeTabId);
  const origin = tab?.kind === "mission" && tab.missionId === missionId ? listReturns.get(tab) : undefined;
  if (origin?.inspectedId === missionId && origin.fleetPage !== undefined) listReturns.set(modal, origin);
  store.openModal(modal);
}

// 상단에서 직접 연 오피스는 뒤에 있는 탭의 목록 기록을 물려받지 않는다.
export function fleetOfficeReturn(store: WorkbenchState) {
  return store.modal?.kind === "ai-office" ? listReturns.get(store.modal) : undefined;
}

// 고정한 로그와 공간·카드 탐색 위치는 대화 상대와 독립적으로 유지한다.
function withChat(origin: ListReturn | undefined, missionId: string, chat?: FleetChatPosition, visit?: NoteVisit) {
  if (origin?.inspectedId !== missionId) return;
  const position = origin.dashboardPosition;
  const previous = position?.inspector?.missionId === missionId ? position.inspector : undefined;
  if (!chat && !previous?.chat && !visit) return;
  const notes = visit ?? previous?.notes;
  const source = previous?.followChat && chat ? chat.runId : previous?.source;
  // 빈 문자열도 명시적인 최신 로그 추적 설정이다. 대화를 닫아도 보존한다.
  const inspector = chat || notes || source !== undefined ? { ...previous, missionId, source, chat, notes } : undefined;
  return { ...origin, dashboardPosition: { ...position, inspector } };
}

export function rememberOfficeChat(missionId: string, chat?: FleetChatPosition, visit?: NoteVisit) {
  const store = useWorkbenchStore.getState();
  const { modal } = store;
  if (modal?.kind !== "ai-office" || modal.missionId !== missionId) return;
  const origin = listReturns.get(modal);
  const next = withChat(origin, missionId, chat, visit);
  if (!next) return;
  listReturns.set(modal, next);
  // Closing the office with Escape skips the explicit trip back through Team monitor.
  if (modal.fromBoard) {
    const tab = store.tabs.find(item => item.id === store.activeTabId);
    if (tab?.kind === "mission" && tab.missionId === missionId && listReturns.get(tab) === origin) {
      rememberMissionList(tab.id, next);
    }
  }
}

export function rememberBoardChat(missionId: string, chat?: FleetChatPosition) {
  const store = useWorkbenchStore.getState();
  const tab = store.tabs.find(item => item.id === store.activeTabId);
  if (tab?.kind !== "mission" || tab.missionId !== missionId) return;
  const origin = listReturns.get(tab);
  if (origin?.fleetPage === undefined || origin.inspectedId !== missionId) return;
  const previous = origin.dashboardPosition?.inspector?.chat;
  // Opening the same recipient in Team chat must not reset a note being read in the fleet.
  if (previous && chat && previous.runId === chat.runId && previous.taskId === chat.taskId) {
    if (!chat.noteCursor && !chat.returnNote) return;
    if (chat.returnNote && previous.noteCursor && !chat.noteCursor) chat = { ...chat, noteCursor: previous.noteCursor };
    if (previous.returnChat && !chat.returnChat) chat = { ...chat, returnChat: previous.returnChat };
  }
  const next = withChat(origin, missionId, chat);
  if (next) rememberMissionList(tab.id, next);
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
export function requestNewMission(production: boolean = PRODUCTION_BUILD, templateId?: string, intent: "suggest" | "select" = "suggest"): boolean {
  const store = useWorkbenchStore.getState();
  const entry = missionEntryState(store.missionProtocol, production);
  if (entry.hidden) return false;
  if (!entry.enabled) {
    if (entry.reasonKey) flashToast(t(entry.reasonKey));
    return false;
  }
  if (intent === "select" && templateId && store.missionCreate) {
    // 설정으로 이동하기 전의 저장소와 후속 작업을 유지한다. 그룹은 작성 중에 바뀌었을 수 있다.
    const request: CreateRequest = {
      ...store.missionCreate, teamFirst: undefined, groupId: undefined, templateId, selectTemplate: true,
    };
    const origin = listReturns.get(store.missionCreate);
    if (origin) listReturns.set(request, origin);
    store.openModal(request);
  } else {
    openMissionCreate(focusedRepositoryHint(store), { templateId, selectTemplate: intent === "select" });
  }
  return true;
}
