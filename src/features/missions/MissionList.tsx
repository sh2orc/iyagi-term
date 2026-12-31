/**
 * AI 작업 목록(modal kind "mission-list").
 *
 * 탭을 닫아도 작업은 데몬에서 계속 실행된다(05 §8) — 이 목록이 다시 여는 자리다.
 *
 * - `mission.list`(보관 제외)를 모두 읽어 결정 필요 / 확정 대기 / 진행 중 / 끝남으로
 *   묶고, 보관됨은 그 필터를 고를 때 `archived: true`로 따로 읽는다.
 * - 행: 제목 · 저장소 이름 · 상태·단계 · 결정 수 · 마지막 갱신. 검색은 제목·저장소.
 * - 행을 누르면 그 작업 탭을 연다(이미 열려 있으면 이동). 탭 상한이면 이 대화상자
 *   안에 안내한다(토스트로 덮지 않는다).
 * - 보관됨 행에는 보관 해제(mission.control `unarchive`).
 * - 읽은 요약은 missionStore에 넣는다 — 열려 있는 탭의 제목·배지도 함께 채워진다.
 * - 작업 공간(계약 D): 열 때 `workspace.usage`로 총 사용량을 보이고, 끝남·보관됨 행에
 *   정리 버튼(확인창) 또는 막힌 이유를 둔다. 사용량 조회 실패는 조용히 숨긴다.
 */

import { flushSync } from "react-dom";
import { memo, startTransition, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BindingListResult } from "../../generated/BindingListResult";
import type { Mission } from "../../generated/Mission";
import { ignoreSecondClick } from "../../app/confirmGestures";
import { t as translateCurrent, useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import { placedTerminals } from "../terminal/layoutRoster";
import { createAgentFilters, FleetAgents } from "./FleetAgents";
import { FleetCliLaunch } from "./FleetCliLaunch";
import { showBatchArchiveUndoToast } from "./ArchiveUndoToast";
import { FleetDrafts } from "./FleetDrafts";
import { MissionIcon } from "./MissionIcon";
import { useMissionCreateDraftStore } from "./createDraft";
import { createFleetTalkSession } from "./FleetTalk";
import { RpcClientError } from "../daemon/client";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionReadGuard, syncRetryDelayMs, useMissionConnection, useMissionConnectionStore } from "./missionConnection";
import { focusedRepositoryHint, openMissionCreate } from "./entry";
import { openNewMissionFrom } from "./followUp";
import { type FleetTab, fleetTabReturn, rememberFleetTab, openFleetFromList, missionListReturn, openFleetOffice, openMissionFromFleet, rememberMissionList, useMissionEntryState } from "./entryPoints";
import { MissionErrorNotice, prepareMissionError, type MissionTranslate, type MissionUiError } from "./errors";
import { cliName, missionStateLabelKey, phaseLabelKey, primaryCliNames } from "./labels";
import {
  isFinishedMissionState,
  isRunningMissionState,
  fleetAttention,
  missionListGroup,
  repositoryName,
  type MissionListGroup,
} from "./missionStatus";
import { mutateWithResync } from "./mutation";
import {
  currentMissionListOrder, listAllMissions, openMissionTabAndSync, subscribeActiveMissionLists, upsertMissionSummaries, useMissionStore,
} from "./store";
import { trackListRead, useSlowListRead } from "./slowListRead";
import { foldMissionSearch as fold, formatClock, newRequestId } from "./viewUtils";
import type { WorkspaceUsageEntry } from "../../generated/WorkspaceUsageEntry";
import { WorkspaceCleanup, useWorkspaceUsage } from "./WorkspaceCleanup";
import { formatStorageSize } from "./workspaceUsage";
import { FLEET_PAGE_SIZE, MissionFleet } from "./MissionFleet";
import { type DashboardDraft, type DashboardReader, FleetToday, MissionDashboard, retainCardSelection, retainRoomSelection } from "./MissionDashboard";
import type { RoomRosterOrder, RoomSearch } from "./roomPlacementHistory";
import { FleetOutputToggle } from "./FleetOutputToggle";
import { useFleetPlaces } from "./fleetOrder";
import { FleetBatchButton } from "./FleetBatchButton";
import { MissionRunStatus, MissionRunSummary } from "./MissionRunSummary";
import { FleetControlButton, type FleetControlAction } from "./FleetControlButton";
import { useFleetPins } from "./useFleetPins";
import type { MissionMapView } from "./MissionMap";
import { useMissionGroups } from "./groupStorage";
import { MissionBatch, retainBatchSelection, type BatchPickerReturn, type BatchPosition } from "./MissionBatch";
import { showMissionBoard, useMissionUiStore } from "./uiStore";
import type { ModelChoiceTarget } from "./orchestrationLanes";
import "./missionList.css";

const SORT_OPTIONS = ["updated", "newest", "oldest", "title"] as const;
export type MissionSort = typeof SORT_OPTIONS[number];

const FLEET_STATES = ["running", "paused", "completed", "failed"] as const;
type FleetState = typeof FLEET_STATES[number];
export type MissionListFilter = "all" | MissionListGroup | FleetState | "attention" | "unresolved";

/** 화면 밖 행은 예상 높이로 스크롤된다. 둘레의 행이 실제 높이로 바뀌는 몇 프레임 동안 초점 행을 화면 안에 잡아 둔다. */
function focusRow(row: HTMLElement | null | undefined) {
  row?.focus();
  let frames = 4;
  const keep = () => {
    if (!row || document.activeElement !== row) return;
    row.scrollIntoView?.({ block: "nearest" });
    if (--frames) requestAnimationFrame(keep);
  };
  requestAnimationFrame(keep);
}

function isFleetState(value: string): value is FleetState {
  return (FLEET_STATES as readonly string[]).includes(value);
}

/** 관제의 상태 집계와 필터가 함께 쓰는 기준. */
function fleetState({ state }: Mission): FleetState | null {
  return isRunningMissionState(state) ? "running" : isFleetState(state) ? state : null;
}

/** 필터 순서(전체 → 결정 필요 → 확정 대기 → 진행 중 → 끝남 → 보관됨). */
export const MISSION_LIST_FILTERS: readonly MissionListFilter[] = [
  "all",
  "decision",
  "acceptance",
  "active",
  "finished",
  "archived",
];

/** "전체"에서 보이는 묶음(보관됨은 따로 고른다). */
const ALL_GROUPS: readonly MissionListGroup[] = ["decision", "acceptance", "active", "finished"];
const FLEET_FILTERS: readonly MissionListFilter[] = ["all", "attention", ...FLEET_STATES, ...ALL_GROUPS];
const reloadKey = "iyagi.mission-list.reload";

function readReloadFilters(projectId: string) {
  try {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== "reload") return;
    const saved = JSON.parse(sessionStorage.getItem(reloadKey) ?? "null");
    if (saved?.projectId === projectId && typeof saved.query === "string"
      && MISSION_LIST_FILTERS.includes(saved.filter) && SORT_OPTIONS.includes(saved.sort)) {
      return saved as { query: string; filter: MissionListFilter; sort: MissionSort };
    }
  } catch { /* 저장소를 사용할 수 없거나 잘못된 값이면 기본 목록을 연다. */ }
}

const RETAIN_ROWS_ABOVE = 100;
// 검색 결과를 묶음 단위로 표시하거나 숨긴다.
const ROW_BLOCK_SIZE = 25;
const SCROLL_BATCH_SIZE = ROW_BLOCK_SIZE * 10;
type ListRow = { mission: Mission; element: JSX.Element };
type SearchRow = {
  mission: Mission;
  group: MissionListGroup;
  fields?: string[];
  lastNeedle?: string;
  matched?: boolean;
};

function isUnresolved({ group, mission }: SearchRow): boolean {
  return group !== "archived" && (group !== "finished" || mission.state === "failed");
}

function inFleetScope(row: SearchRow, filter: MissionListFilter, pinScope: ReadonlySet<string> | null): boolean {
  const { group, mission } = row;
  if (group === "archived" || (pinScope && !pinScope.has(mission.id))) return false;
  if (filter === "attention") return !!fleetAttention(mission, group);
  if (filter === "unresolved") return isUnresolved(row);
  return filter === "all" || filter === group || filter === fleetState(mission);
}

function canMatchCli(row: SearchRow, filter: MissionListFilter, pinScope: ReadonlySet<string> | null): boolean {
  return !!row.mission.role_bindings.length && inFleetScope(row, filter, pinScope);
}

type ListKind = "active" | "archived";
type RowAction = "unarchive" | FleetControlAction;
type RowControlOptions = {
  focusTarget?: HTMLButtonElement | null;
  individualRetry?: boolean;
  retryGroup?: symbol;
  batchCurrent?: () => boolean;
};
type ControlOutcome = "succeeded" | "failed" | "unsent";
type PageControl = {
  action: FleetControlAction;
  connectionKey: string;
  retryGroup: symbol;
  pending: { targets: Mission[]; watchQueue: () => () => void } | null;
  queueStart: number;
  skipped?: ReadonlySet<string>;
  succeeded: number;
  failed: number;
  remainingFailedIds: ReadonlySet<string>;
  // 같은 일괄 요청에서 이번 재시도 대상에 포함되지 않은 실패. 이번 결과 집계와 구분한다.
  deferredFailedIds?: ReadonlySet<string>;
  unsent: number;
};

function currentConnectionKey(): string {
  return `${getMissionClientVersion()}-${useMissionConnectionStore.getState().reconnects}`;
}

function controlList(action: RowAction): ListKind {
  return action === "unarchive" ? "archived" : "active";
}

function canControl(mission: Mission | undefined, action: RowAction): boolean {
  if (!mission) return false;
  if (action === "unarchive") return mission.archived_at !== null;
  if (mission.archived_at !== null) return false;
  if (action === "archive") return isFinishedMissionState(mission.state);
  if (action === "cancel") return !isFinishedMissionState(mission.state) && mission.state !== "stopping";
  // 실행 종료를 기다리는 pausing에서도 데몬은 재개를 받는다.
  return action === "pause" ? mission.state === "running" : mission.state === "paused" || mission.state === "pausing";
}

// paused는 다시 실행된 뒤에만 pausing이 된다. 그사이 새로 건 일시정지를 이전 재개 요청으로 되돌리지 않는다.
function stillControllable(before: Mission | undefined, latest: Mission | undefined, action: RowAction): boolean {
  return canControl(latest, action) && !(action === "resume" && before?.state === "paused" && latest?.state === "pausing");
}

function managementCard(dialog: Element | null | undefined, id: string) {
  const cards = dialog?.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open");
  return Array.from(cards ?? []).find(card => card.dataset.missionId === id);
}

// 해소된 오류의 자리에서 계속 읽되, 다른 작업의 재시도 버튼으로 초점을 넘기지 않는다.
function nearbyErrorDetail(dialog: Element | null | undefined, previous: HTMLElement) {
  const row = previous.closest<HTMLElement>("[data-fleet-error-index]");
  const sourceId = previous.dataset.fleetNextKind;
  if (!dialog || (!row && !sourceId)) return;
  const details = dialog.querySelectorAll<HTMLButtonElement>("[data-fleet-inspect-error]");
  // 같은 유형 이동 버튼만 사라진 경우에는 해당 작업에 남는다.
  if (!row) return Array.from(details).find(button => button.dataset.fleetInspectError === sourceId);
  return details[Math.min(Number(row.dataset.fleetErrorIndex), details.length - 1)];
}

// 페이지 관리에서 다른 작업으로 이동해도 상세를 연 오류로 돌아간다.
// 원래 버튼이 사라졌다면 지금 읽는 작업의 오류를 먼저 찾고, 없으면 기존 순번에서 이어간다.
function errorDetailReturnTarget(dialog: Element | null | undefined, origin: HTMLButtonElement | null) {
  if (!origin || origin.isConnected) return origin;
  return dialog?.querySelector<HTMLButtonElement>('[data-fleet-inspect-error][aria-expanded="true"]')
    ?? nearbyErrorDetail(dialog, origin);
}

function dashboardButton(dialog: Element | null | undefined, id: string | null) {
  if (!dialog || !id) return;
  const buttons = dialog.querySelectorAll<HTMLButtonElement>("[data-card-id], [data-map-id], [data-group-mission], [data-space-id]");
  for (const button of buttons) {
    const data = button.dataset;
    if ((data.cardId ?? data.mapId ?? data.groupMission ?? data.spaceId) === id) return button;
  }
}

type ErrorMessage = (translate: MissionTranslate) => MissionUiError;
const noClientError: ErrorMessage = t => ({
  code: null, reasonCode: null, message: t("missions.sync.noClient"), detail: null, action: null,
});

type RowState = { action: RowAction; retryGroup?: symbol } & (
  | { busy: "request" | "retry" | "refresh"; error?: never }
  | { busy?: never; error: ErrorMessage }
);

// 전체 목록을 복제하지 않고 확인할 작업을 모두 찾으면 탐색을 끝낸다.
function removeListedIds(ids: Set<string>, items: readonly Mission[]) {
  if (!ids.size) return;
  for (const mission of items) {
    if (ids.delete(mission.id) && !ids.size) return;
  }
}

// 첫 진행 공지에서만 제목을 색인하고, 실제 요청한 동명 작업에 한해 경로를 집계한다.
function createPendingControls(missions: ReadonlyMap<string, Mission>, fallback: string) {
  let byTitle: Map<string, Mission | Mission[]> | undefined;
  const counts = new Map<string, { names: Map<string, number>; paths: Map<string, number> }>();
  function locationFor(title: string, mission: Mission) {
    if (!byTitle) {
      byTitle = new Map();
      for (const item of missions.values()) {
        const key = item.title || fallback;
        const group = byTitle.get(key);
        if (!group) byTitle.set(key, item);
        else if (Array.isArray(group)) group.push(item);
        else byTitle.set(key, [group, item]);
      }
    }
    const path = mission.repository_path;
    const name = repositoryName(path);
    const group = byTitle.get(title);
    if (!Array.isArray(group)) return name;
    let totals = counts.get(title);
    if (!totals) {
      totals = { names: new Map(), paths: new Map() };
      for (const item of group) {
        const full = item.repository_path;
        const short = repositoryName(full);
        totals.names.set(short, (totals.names.get(short) ?? 0) + 1);
        totals.paths.set(full, (totals.paths.get(full) ?? 0) + 1);
      }
      counts.set(title, totals);
    }
    if ((totals.paths.get(path) ?? 0) > 1) return path + " · " + mission.id;
    return (totals.names.get(name) ?? 0) > 1 ? path : name;
  }

  return (states: ReadonlyMap<string, RowState>) => {
    const pending = [];
    for (const [id, state] of states) {
      const mission = (state.busy === "request" || state.busy === "retry") && missions.get(id);
      if (!mission) continue;
      const title = mission.title || fallback;
      pending.push({ id, title, location: locationFor(title, mission), action: state.action, retrying: state.busy === "retry" });
    }
    return pending;
  };
}

/** 마지막 갱신 표기: 오늘이면 HH:MM, 올해면 MM-DD HH:MM, 그 밖은 YYYY-MM-DD HH:MM. */
export function formatMissionUpdatedAt(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const clock = formatClock(iso);
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return clock;
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return sameYear ? `${mm}-${dd} ${clock}` : `${date.getFullYear()}-${mm}-${dd} ${clock}`;
}

/** 검색어 일치(제목·저장소 경로·저장소 이름, 대소문자 무시). */
type SearchableMission = Pick<Mission, "title" | "repository_path"> & { id?: string };

function searchFields({ title, repository_path }: SearchableMission, fallbackTitle: string): string[] {
  // 저장소 이름은 전체 경로에 포함되므로 별도로 분리해 검색할 필요가 없다.
  return [fold(title || fallbackTitle), fold(repository_path)];
}

function fleetSearchFields(mission: Mission, group: string, cliByBinding: ReadonlyMap<string, string> | null) {
  const backups = mission.role_bindings.flatMap(role => role.fallback_binding_ids)
    .map(id => cliByBinding?.get(id)).filter(Boolean).join(", ");
  return [group, primaryCliNames(mission, cliByBinding), backups].map(fold);
}

export function missionMatchesQuery(mission: SearchableMission, query: string): boolean {
  const needle = fold(query.trim());
  return !needle || mission.id?.toLowerCase() === needle ||
    searchFields(mission, translateCurrent("missions.tabTitle")).some(field => field.includes(needle));
}

function filterLabelKey(filter: MissionListFilter): string {
  if (filter === "attention") return "missions.fleet.attention";
  if (filter === "unresolved") return "missions.fleet.unresolved";
  if (isFleetState(filter)) return missionStateLabelKey(filter);
  return filter === "all" ? "missions.list.filter.all" : `missions.list.group.${filter}`;
}

function InitialListLoading() {
  const { t } = useI18n();
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(true), 5000);
    return () => clearTimeout(timer);
  }, []);
  return <>{t(delayed ? "missions.list.loadingSlow" : "missions.list.loading")}</>;
}

// 오류가 해소되면 같은 순번에 다른 작업이 올 수 있다. 누른 시점의 작업 ID로 이동 여부를 판단한다.
function NextErrorOfKind({ sourceId, destination, targetId, keys, hintId, onMove }: {
  sourceId: string; destination: Mission; targetId: string; keys: string; hintId: string; onMove: () => void;
}) {
  const { t } = useI18n();
  const [changed, setChanged] = useState(false);
  const noticeId = useId();
  const description = `${targetId}-title ${targetId}-location ${hintId}`;
  return <>
    <FleetBatchButton data-fleet-next-kind={sourceId} targets={[destination]} aria-keyshortcuts={keys}
      title={[destination.title || t("missions.tabTitle"), destination.repository_path, destination.id].join(" · ")}
      aria-controls={targetId} aria-describedby={changed ? `${noticeId} ${description}` : description}
      onTargetsChanged={() => setChanged(true)} onBlurCapture={() => setChanged(false)}
      onClick={() => { setChanged(false); onMove(); }}>
      {t("missions.fleet.nextControlKind")}
    </FleetBatchButton>
    {changed && <span className="muted" id={noticeId} role="status">{t("missions.fleet.destinationChanged")}</span>}
  </>;
}

function FleetContinuation({ mission, create, targetsCurrent }: {
  mission: Mission;
  create: (options: Parameters<typeof openMissionFromFleet>[1]) => void;
  targetsCurrent: (targets: readonly Mission[]) => boolean;
}) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [changed, setChanged] = useState(false);
  const pending = useRef(false);
  const followUp = mission.state === "completed";
  const action = t(followUp ? "missions.lead.followUp" : "missions.outcome.sameGoal");
  const startDraft = async (button: HTMLButtonElement) => {
    if (pending.current) return;
    const connected = missionReadGuard(getMissionClient());
    const current = () => button.isConnected && connected() && targetsCurrent([mission]);
    if (!current()) return setChanged(true);
    pending.current = true;
    setChanged(false);
    setLoading(true);
    try {
      await openNewMissionFrom(mission, followUp ? "follow-up" : "same-goal", current,
        (path, options) => create({ path, ...options }));
    } finally {
      pending.current = false;
      if (button.isConnected) {
        setLoading(false);
        if (!current()) setChanged(true);
      }
    }
  };
  return <>
    <button type="button" className="primary" data-testid="fleet-continue-mission"
      aria-disabled={loading} aria-busy={loading}
      onClick={event => void startDraft(event.currentTarget)}>
      {loading ? t("missions.agentView.goalLoading") : action}
    </button>
    {changed && <span role="status">{t("missions.fleet.destinationChanged")}</span>}
    {followUp && !mission.accepted_at && <small className="muted">{t("missions.composer.followUpBaseNote")}</small>}
  </>;
}

export function MissionFleetPage({ tab }: { tab: FleetTab }) {
  return <section className="mission-fleet-page" aria-labelledby="mission-fleet-title">
    <MissionList fleetTab={tab} />
  </section>;
}

// 앱을 켠 뒤, 또는 터미널 에이전트 화면을 마지막으로 연 뒤 시작한 작업은 통합 관제에서 먼저 보인다.
// 시작 요청이 끝나기 전이나 시작하지 못한 작업은 초안이므로 상태는 가리지 않는다.
// shortcut: 만든 시각으로 판단한다. 오래된 초안을 나중에 시작한 것까지 먼저 보이려면 시작 시각이 필요하다.
let agentsOpenedAt = performance.timeOrigin;
const justStarted = () => Object.values(useMissionStore.getState().missions).some(mission =>
  mission.archived_at === null && Date.parse(mission.created_at) > agentsOpenedAt);

export function MissionList({ onClose, fleetTab, inDialog }: {
  onClose?: () => void; fleetTab?: FleetTab; inDialog?: boolean;
}): JSX.Element {
  const { t, language } = useI18n();
  const groupId = useId();
  const statusId = fleetTab ? "mission-fleet-status" : "mission-list-status";
  const keyboardHintId = fleetTab ? "mission-fleet-keyboard-hint" : "mission-list-keyboard-hint";
  const createHintId = fleetTab ? "mission-fleet-create-hint" : "mission-list-create-hint";
  const openMissionIds = useWorkbenchStore((s) =>
    s.tabs.flatMap((tab) => (tab.kind === "mission" ? [tab.missionId] : [])).join("\n"),
  );
  const entry = useMissionEntryState();
  const [initial] = useState(() => {
    const saved = fleetTab ? fleetTabReturn(fleetTab) : missionListReturn(useWorkbenchStore.getState());
    // 에이전트 화면 뒤에 남은 검색 조건도 새 작업을 가린다.
    return saved?.agentsOpen && justStarted() ? { ...saved, agentsOpen: false,
      query: "", filter: "all" as const, fleetPage: 0, fleetView: undefined, inspectedId: undefined } : saved;
  });
  const [projectId] = useState(loadedProjectId);
  const [filters] = useState(() => initial ?? readReloadFilters(projectId));
  const [fleetPage, setFleetPage] = useState(initial?.fleetPage);
  const [talkSession] = useState(createFleetTalkSession);
  const showFleetOutput = useMissionUiStore(state => state.showFleetOutput);
  const fleet = fleetPage !== undefined;
  const [agentFilters] = useState(() => createAgentFilters(initial?.agentFilters));
  // Decide only on entry. Starting or stopping a CLI must not change the screen mid-action.
  const [agentsOpen, setAgentsOpen] = useState(() => {
    if (initial?.agentsOpen !== undefined) return initial.agentsOpen;
    if (initial?.fleetPage !== 0 || initial.fleetView || initial.inspectedId || initial.focusMissionId ||
      initial.batchOriginId || initial.query || initial.filter !== "all" || justStarted()) return false;
    const store = useWorkbenchStore.getState();
    return placedTerminals(store).some(item => item.agent && item.phase === "live" && !store.panes[item.leafId].reconnecting);
  });
  useEffect(() => { if (agentsOpen) agentsOpenedAt = Date.now(); }, [agentsOpen]);
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState<MissionListFilter>(filters?.filter ?? "all");
  const [sort, setSort] = useState<MissionSort>(filters?.sort ?? "updated");
  const [query, setQuery] = useState(filters?.query ?? "");
  const updateSearch = useCallback((value: string) => {
    setQuery(value);
    if (fleet) setFleetPage(0);
  }, [fleet]);
  const criteria = useRef({ query, filter, sort });
  useLayoutEffect(() => { criteria.current = { query, filter, sort }; }, [query, filter, sort]);
  useLayoutEffect(() => {
    if (fleet) return;
    // 대화상자는 자동으로 열지 않고, 새로고침 후 처음 열 때만 조건을 복원한다.
    try { sessionStorage.removeItem(reloadKey); } catch { return; }
    const save = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      try {
        sessionStorage.setItem(reloadKey, JSON.stringify({ projectId, ...criteria.current }));
      } catch { /* 저장 실패가 화면 이동을 막지 않는다. */ }
    };
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [fleet, projectId]);
  const searchRef = useRef<HTMLInputElement>(null);
  const missionsButton = useRef<HTMLButtonElement>(null);
  const [lists, setLists] = useState<Record<ListKind, readonly Mission[] | null>>({ active: null, archived: null });
  const [loadedKeys, setLoadedKeys] = useState<Partial<Record<ListKind, string>>>({});
  // 첫 목록을 받기 전에는 요약 저장만으로 로딩 화면을 다시 그리지 않는다.
  const storeMissions = useMissionStore(s => lists.active || lists.archived ? s.missions : null);
  const [loading, setLoading] = useState<Record<ListKind, boolean>>({ active: false, archived: false });
  const [loadErrors, setLoadErrors] = useState<Record<ListKind, ErrorMessage | null>>({ active: null, archived: null });
  // 다시 읽기를 시작하면 오류는 지워진다. 실패한 뒤 아직 성공하지 못했는지는 따로 기억한다.
  const [activeUnread, setActiveUnread] = useState(false);
  if (activeUnread !== (!!loadErrors.active || (activeUnread && loading.active))) setActiveUnread(!activeUnread);
  const [rowStates, setRowStates] = useState(new Map<string, RowState>());
  const setRowState = useCallback((id: string, state: RowState | null) => {
    setRowStates(current => {
      const next = new Map(current);
      if (state) next.set(id, state);
      else next.delete(id);
      return next;
    });
  }, []);
  const inFlight = useRef(new Map<string, { action: RowAction; stale: boolean }>());
  useLayoutEffect(() => useMissionStore.subscribe(({ missions }, previous) => {
    if (missions === previous.missions) return;
    // 한 번의 렌더에 상태 변경과 복귀가 합쳐져도 이전 요청을 재전송하지 않는다.
    for (const [id, request] of inFlight.current) {
      if (!stillControllable(previous.missions[id], missions[id], request.action)) request.stale = true;
    }
    setRowStates(current => {
      let next = current;
      for (const [id, state] of current) {
        if (!state.error || stillControllable(previous.missions[id], missions[id], state.action)) continue;
        if (next === current) next = new Map(current);
        next.delete(id);
      }
      return next;
    });
  }), []);
  const [tabLimit, setTabLimit] = useState(false);
  const mounted = useRef(true);
  const requestSeq = useRef<Record<ListKind, number>>({ active: 0, archived: 0 });
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion);
  const resumeTeam = useMissionCreateDraftStore(state => state.team?.clientVersion === clientVersion);
  const missionClient = getMissionClient();
  const { status, reconnects } = useMissionConnection();
  const disconnected = status === "disconnected";
  const offlineId = disconnected ? "mission-list-disconnected" : undefined;
  const connectionKey = `${clientVersion}-${reconnects}`;
  const fleetRefreshKey = `${refresh}-${connectionKey}`;
  const activeReady = !disconnected && loadedKeys.active === connectionKey;
  const archivedReady = !disconnected && loadedKeys.archived === connectionKey;
  const viewKey = "iyagi.fleet.view.v1." + projectId;
  const [view, setView] = useState<MissionMapView>(() => {
    if (initial?.fleetView) return initial.fleetView.view;
    try {
      const saved = localStorage.getItem(viewKey);
      if (saved === "cards" || saved === "groups" || saved === "status" || saved === "repository") return saved;
    } catch { /* Storage is optional. */ }
    return "spaces";
  });
  const changeView = useCallback((next: MissionMapView) => {
    setView(next);
    try { localStorage.setItem(viewKey, next); } catch { /* Keep the choice for this window. */ }
  }, [viewKey]);
  const [manage, setManage] = useState(initial?.fleetView?.manage ?? false);
  const saveViewDraft = useRef<() => void>(null);
  const readDashboard = useRef<DashboardReader>(null);
  const readBatchPicker = useRef<() => BatchPickerReturn | undefined>(null);
  const checkBatchDrafts = useRef<(items: readonly Mission[]) => void>(null);
  const readBatchPosition = useRef<(originId?: string) => BatchPosition | undefined>(null);
  const [batchPosition, setBatchPosition] = useState(initial?.batchPosition);
  // 편집 초안은 같은 대화상자에서만 유지한다. 새로 열린 관제는 탐색 위치만 이어받는다.
  const [fleetDraft, setFleetDraft] = useState<{ dashboard?: DashboardDraft; picker?: BatchPickerReturn } | undefined>(() => {
    const position = initial?.dashboardPosition;
    if (!position) return;
    const cards = position.cards ? { ...position.cards, selection: null } : null;
    return { dashboard: { cards, spaces: position.spaces, inspector: position.inspector, groups: null } };
  });
  useLayoutEffect(() => {
    if (fleet && !agentsOpen && fleetDraft) setFleetDraft(undefined);
  }, [fleet, agentsOpen, fleetDraft]);
  const cancelCardStep = useRef<() => boolean>(null);
  const [selectingCards, setSelectingCards] = useState(false);
  const [moreFilters, setMoreFilters] = useState(initial?.fleetView?.moreFilters ?? false);
  const [pinnedOnly, setPinnedOnly] = useState(initial?.fleetView?.pinnedOnly ?? false);
  const { pins, savePins, readFailed: pinsReadFailed, temporary, saving: savingPins, retryPins } = useFleetPins(projectId, fleet);
  const pinWarningId = fleet && pinsReadFailed ? `${groupId}-pins-warning` : undefined;
  const pinScope = fleet && pinnedOnly ? pins : null;
  const pinFilter = useRef<HTMLButtonElement>(null);
  const changePins = useCallback((ids: string[], pinned: boolean) => {
    // 고정을 해제하면 상세 패널이나 선택 도구가 함께 사라질 수 있다.
    if (pinScope) pinFilter.current?.focus();
    savePins(ids, pinned);
  }, [pinScope, savePins]);
  const compactFleet = fleet && !!missionClient?.missionProgress;
  const showManagement = !compactFleet || manage;
  const listInFlight = useRef<Record<ListKind, string | null>>({ active: null, archived: null });
  const latestActiveList = useRef<readonly Mission[] | null>(null);
  const batchInFlight = useRef<{ connectionKey: string; checkList: (items: readonly Mission[]) => void } | null>(null);
  // 요약 캐시에는 목록에서 사라진 작업도 남는다. 전체 목록에서 빠진 행의 오류와 재시도를 무효화한다.
  const checkControlMembership = useCallback((which: ListKind, items: readonly Mission[], membershipChanged = true) => {
    // 일괄 요청 직전에 시작한 조회도 화면에 반영되면 같은 목록으로 대기 대상을 확인한다.
    if (which === "active") {
      batchInFlight.current?.checkList(items);
      checkBatchDrafts.current?.(items);
      // 같은 구성의 주기적인 요약 갱신에서는 진행률 캐시와 카드 선택을 다시 훑지 않는다.
      if (membershipChanged) readDashboard.current?.checkList(items);
      // 작업 목록으로 전환해 관제가 닫혀 있어도 전체 활성 목록마다 선택을 갱신한다.
      setFleetDraft(previous => {
        if (!previous) return previous;
        const { dashboard } = previous;
        const cards = dashboard?.cards && retainCardSelection(dashboard.cards, items);
        const spaces = membershipChanged && dashboard?.spaces ? retainRoomSelection(dashboard.spaces, items) : dashboard?.spaces;
        let picker = previous.picker;
        if (picker?.current) {
          const retained = retainBatchSelection(picker.current, items);
          if (retained !== picker.current) picker = { current: retained };
        }
        if (dashboard && (cards !== dashboard.cards || spaces !== dashboard.spaces)) {
          return { dashboard: { ...dashboard, cards: cards ?? null, spaces }, picker };
        }
        return picker === previous.picker ? previous : { ...previous, picker };
      });
    }
    if (inFlight.current.size) {
      const missing = new Set<string>();
      for (const [id, request] of inFlight.current) {
        if (controlList(request.action) === which && !request.stale) missing.add(id);
      }
      removeListedIds(missing, items);
      for (const id of missing) inFlight.current.get(id)!.stale = true;
    }
    setRowStates(previous => {
      if (!previous.size) return previous;
      const missing = new Set<string>();
      for (const [id, state] of previous) {
        if (state.error && controlList(state.action) === which) missing.add(id);
      }
      removeListedIds(missing, items);
      if (!missing.size) return previous;
      const next = new Map(previous);
      for (const id of missing) next.delete(id);
      return next;
    });
  }, []);
  // 연결별 일괄 제어는 하나만 진행된다. 마지막 활성 목록 조회가 끝나면 대기열을 이어 간다.
  const resumeQueue = useRef<(() => void) | null>(null);
  const activeRequest = useRef({ order: 0, refreshFleet: false });
  const previousMissions = useRef(useMissionStore.getState().missions);
  useLayoutEffect(() => {
    if (!missionClient || disconnected) return;
    const canRead = missionReadGuard(missionClient);
    return subscribeActiveMissionLists(missionClient, (items, order) => {
      // 직접 요청한 목록은 load에서 처리한다. 그보다 늦게 요청한 전체 목록만 여기서 반영한다.
      if (!canRead() || order <= activeRequest.current.order) return;
      const active = latestActiveList.current;
      const membershipChanged = !active || active.length !== items.length ||
        items.some((item, i) => item.id !== active[i].id || item.archived_at !== active[i].archived_at);
      checkControlMembership("active", items, membershipChanged);
      // 전체 목록으로 확인한 추가·삭제는 요약 변경으로 다시 조회하지 않는다.
      previousMissions.current = useMissionStore.getState().missions;
      if (membershipChanged) {
        latestActiveList.current = items;
        setLists(previous => ({ ...previous, active: items }));
      }
      setLoadedKeys(previous => previous.active === connectionKey ? previous : { ...previous, active: connectionKey });
      setLoadErrors(previous => previous.active ? { ...previous, active: null } : previous);
      if (listInFlight.current.active !== connectionKey) return;
      // 직접 조회보다 뒤에 시작한 전체 목록이 먼저 도착해도 한 번만 반영한다.
      requestSeq.current.active++;
      listInFlight.current.active = null;
      if (activeRequest.current.refreshFleet) setRefresh(value => value + 1);
      setLoading(previous => ({ ...previous, active: false }));
      resumeQueue.current?.();
    });
  }, [missionClient, connectionKey, disconnected, checkControlMembership]);
  const workspace = useWorkspaceUsage(null);
  // 검색할 때 행마다 사용량 전체를 훑지 않는다. 같은 ID가 있으면 기존 find처럼 첫 항목을 쓴다.
  const usageById = useMemo(() => {
    const entries = new Map<string, WorkspaceUsageEntry>();
    for (const entry of workspace.usage?.missions ?? []) {
      const id = entry.mission_id;
      if (!entries.has(id)) entries.set(id, entry);
    }
    return entries;
  }, [workspace.usage]);
  const load = useCallback(
    async (which: ListKind, refreshFleet = false): Promise<void> => {
      if (useMissionConnectionStore.getState().status === "disconnected") return;
      const seq = ++requestSeq.current[which];
      const client = getMissionClient();
      const key = currentConnectionKey();
      const current = () => mounted.current && requestSeq.current[which] === seq && currentConnectionKey() === key;
      const setError = (error: ErrorMessage | null) => setLoadErrors(previous => ({ ...previous, [which]: error }));
      // 재접속으로 이전 요청을 대체하면 최신 조회만 재시도를 막는다.
      listInFlight.current[which] = client ? key : null;
      if (!client) {
        if (current()) {
          setError(noClientError);
          setLoading((previous) => ({ ...previous, [which]: false }));
        }
        return;
      }
      setLoading((previous) => ({ ...previous, [which]: true }));
      setError(null);
      const canRead = missionReadGuard(client);
      const valid = () => current() && canRead();
      try {
        const request = listAllMissions(client, which === "archived", valid);
        if (which === "active") activeRequest.current = { order: currentMissionListOrder(), refreshFleet };
        const items = await request;
        if (!valid()) return;
        checkControlMembership(which, items);
        if (which === "active") latestActiveList.current = items;
        upsertMissionSummaries(items);
        setLists((previous) => ({ ...previous, [which]: items }));
        setLoadedKeys(previous => previous[which] === key ? previous : { ...previous, [which]: key });
        // 목록 갱신에 실패하면 기존 관제 카드의 실행 집계와 출력 위치를 유지한다.
        if (refreshFleet) setRefresh(value => value + 1);
      } catch (cause) {
        if (valid()) setError(prepareMissionError(cause));
      } finally {
        if (current()) {
          listInFlight.current[which] = null;
          if (which === "active") resumeQueue.current?.();
          setLoading((previous) => ({ ...previous, [which]: false }));
        }
      }
    },
    [checkControlMembership],
  );

  useLayoutEffect(() => {
    // 이전 연결의 진행 표시나 재시도 버튼을 같은 ID의 새 작업에 붙이지 않는다.
    inFlight.current.clear();
    setRowStates(previous => previous.size ? new Map() : previous);
  }, [connectionKey]);
  useEffect(() => {
    mounted.current = true;
    // 같은 연결에서 이미 시작한 재시도와 StrictMode의 중복 조회만 합친다.
    const reload = (which: ListKind) => {
      if (listInFlight.current[which] !== connectionKey) void load(which);
    };
    reload("active");
    if (requestSeq.current.archived > 0) reload("archived");
    return () => {
      mounted.current = false;
      resumeQueue.current?.();
    };
  }, [load, connectionKey]);

  // 보관됨은 고를 때만 읽는다(평소 목록을 가볍게).
  useEffect(() => {
    if (!disconnected && filter === "archived" && lists.archived === null && !loading.archived && !loadErrors.archived) {
      // 필터 복원 시 StrictMode가 loading 반영 전에 효과를 다시 실행할 수 있다.
      if (listInFlight.current.archived) return;
      void load("archived");
    }
  }, [filter, lists.archived, loading.archived, loadErrors.archived, load, disconnected]);

  const openIds = useMemo(() => new Set(openMissionIds ? openMissionIds.split("\n") : []), [openMissionIds]);

  // 검색과 상태 필터는 정렬한 목록의 순서를 그대로 사용한다.
  const fallbackTitle = t("missions.tabTitle");
  const rowsByMission = useMemo(() => new WeakMap<Mission, SearchRow>(), [fallbackTitle]);
  const previousOrder = useRef<{ sort: MissionSort; language: string; fallbackTitle: string; rows: SearchRow[] } | null>(null);
  const listedMissions = useMemo(() => {
    const byId = new Map<string, Mission>();
    for (const mission of [...(lists.active ?? []), ...(lists.archived ?? [])]) {
      byId.set(mission.id, storeMissions?.[mission.id] ?? mission);
    }
    return byId;
  }, [lists, storeMissions]);
  const pendingControls = useMemo(() => createPendingControls(listedMissions, fallbackTitle), [listedMissions, fallbackTitle]);
  const pendingRows = useMemo(() => pendingControls(rowStates), [rowStates, pendingControls]);
  // 관제에서 실패 행이 사라진 뒤에도 개별 재시도의 응답을 기다리는 작업을 표시한다.
  const showPending = pendingRows.length > 0 && (disconnected || (fleet && pendingRows.some(row => row.retrying)));
  // 목록을 연 뒤 시작한 새 작업은 기존 행에 요약을 덮어쓰는 것만으로는 나타나지 않는다.
  // 알림이 합쳐져 실행 중 상태를 건너뛸 수 있다. 새 상태가 보이면 서버 목록으로 확인한다.
  useEffect(() => {
    // 조회 응답의 요약이 목록보다 먼저 반영될 수 있다. 목록 반영 후에 새 실행을 비교한다.
    if (loading.active || !lists.active || !storeMissions) return;
    const previous = previousMissions.current;
    previousMissions.current = storeMissions;
    if (previous === storeMissions) return;
    for (const id in storeMissions) {
      const mission = storeMissions[id];
      if (listedMissions.has(id) || previous[id]?.state === mission.state || mission.archived_at !== null) continue;
      if (mission.state !== "draft") {
        void load("active");
        break;
      }
    }
  }, [loading.active, lists.active, listedMissions, storeMissions, load]);
  const sortedRows = useMemo(() => {
    const rowFor = (mission: Mission): SearchRow => {
      const cached = rowsByMission.get(mission);
      if (cached) return cached;
      const row: SearchRow = { mission, group: missionListGroup(mission) };
      rowsByMission.set(mission, row);
      return row;
    };
    let titles: Intl.Collator | undefined;
    const compare = (a: Mission, b: Mission) => {
      if (sort === "title") {
        titles ??= new Intl.Collator(language, { numeric: true, sensitivity: "base" });
        const order = titles.compare(a.title || fallbackTitle, b.title || fallbackTitle);
        if (order) return order;
      } else {
        const field = sort === "updated" ? "updated_at" : "created_at";
        const left = a[field] || "";
        const right = b[field] || "";
        if (left !== right) {
          // 시각이 없는 작업은 정렬 방향과 관계없이 마지막에 둔다.
          if (!left || !right) return left ? -1 : 1;
          const ascending = left < right ? -1 : 1;
          return sort === "oldest" ? ascending : -ascending;
        }
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    };
    const previous = previousOrder.current;
    if (previous?.sort === sort && previous.language === language && previous.fallbackTitle === fallbackTitle
      && previous.rows.length === listedMissions.size) {
      // 상태만 바뀐 요약은 기존 순서에 끼워 넣고, 목록 밖 변경이면 검색 결과까지 재사용한다.
      const field = sort === "title" ? "title" : sort === "updated" ? "updated_at" : "created_at";
      let next: SearchRow[] | undefined;
      let moved = -1;
      const reusable = previous.rows.every(({ mission }, index) => {
        const current = listedMissions.get(mission.id);
        if (current === mission) return true;
        if (!current) return false;
        if (current[field] !== mission[field]) {
          if (moved !== -1) return false;
          moved = index;
        }
        next ??= previous.rows.slice();
        next[index] = rowFor(current);
        return true;
      });
      if (reusable) {
        // 정렬 기준값이 한 건만 바뀌면 나머지 행은 정렬되어 있으므로 삽입 위치만 찾는다.
        if (next && moved !== -1) {
          const [row] = next.splice(moved, 1);
          let low = 0, high = next.length;
          while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (compare(next[mid].mission, row.mission) < 0) low = mid + 1;
            else high = mid;
          }
          next.splice(low, 0, row);
        }
        return next ?? previous.rows;
      }
    }
    return [...listedMissions.values()].sort(compare).map(rowFor);
  }, [listedMissions, rowsByMission, sort, language, fallbackTitle]);
  useLayoutEffect(() => {
    previousOrder.current = { sort, language, fallbackTitle, rows: sortedRows };
  }, [sort, language, fallbackTitle, sortedRows]);
  // 통합 관제에서는 보는 동안 방과 카드의 자리를 지킨다. 정렬을 바꾸거나 갱신하면 다시 세운다.
  const places = useFleetPlaces(fleet ? sortedRows : null, ALL_GROUPS, missionClient, sort, refresh);

  // 목록에는 연결 ID만 있다. 행마다 스냅샷을 읽지 않고 기본 연결 이름을 함께 조회한다.
  const batchDrafts = useMemo(() => fleet ? sortedRows
    .filter(row => row.group !== "archived" && row.mission.state === "draft" && (!pinScope || pinScope.has(row.mission.id)))
    .map(row => row.mission) : [], [fleet, sortedRows, pinScope]);
  // 같은 개수의 역할이라도 기본·대체 연결은 실시간으로 바뀔 수 있다.
  const bindingScope = useMemo(() => {
    const ids = new Set<string>();
    for (const { mission } of sortedRows) {
      for (const role of mission.role_bindings) {
        ids.add(role.primary_binding_id);
        for (const id of role.fallback_binding_ids) ids.add(id);
      }
    }
    return ids.size ? JSON.stringify([...ids].sort()) : "";
  }, [sortedRows]);
  const needsBindings = !!bindingScope;
  const [cliRetry, setCliRetry] = useState(0);
  const cliRequest = `${refresh}-${cliRetry}-${bindingScope}`;
  const pendingBindings = useRef<{
    key: string; scope: string; result: Promise<BindingListResult>; canRetry: boolean;
  } | null>(null);
  const [cliLookup, setCliLookup] = useState<{
    key: string; names: ReadonlyMap<string, string> | null; resolvedScope?: string; failedAt?: string;
  } | null>(null);
  // 같은 연결의 갱신 중에는 CLI 검색 결과와 카드 선택을 유지한다.
  const currentCli = needsBindings && cliLookup?.key === connectionKey ? cliLookup : null;
  const cliByBinding = currentCli?.names ?? null;
  const cliWarningId = fleet && currentCli?.failedAt ? "mission-list-cli-warning" : undefined;
  const retryingCli = !disconnected && !!currentCli?.failedAt && currentCli.failedAt !== cliRequest;
  useEffect(() => {
    const client = getMissionClient();
    if (!bindingScope || !client) {
      pendingBindings.current = null;
      setCliLookup(null);
      return;
    }
    // 연결 중단은 조회 실패가 아니다. 기존 이름과 검색 결과는 재접속까지 유지한다.
    if (disconnected || currentConnectionKey() !== connectionKey) return;
    const canRead = missionReadGuard(client);
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const valid = () => current && canRead();
    const retry = () => {
      if (!valid()) return;
      if (document.hidden) document.addEventListener("visibilitychange", retry, { once: true });
      else void read(false);
    };
    const read = async (canRetry: boolean) => {
      const pending = pendingBindings.current;
      let request = pending?.key === connectionKey && pending.scope === bindingScope ? pending : null;
      try {
        // 전체 갱신이 CLI 재조회와 겹치면 같은 요청과 남은 재시도 횟수를 이어받는다.
        if (!request) {
          request = { key: connectionKey, scope: bindingScope, result: client.bindingList(), canRetry };
          pendingBindings.current = request;
        }
        const { bindings } = await request.result;
        if (!valid()) return;
        setCliLookup(previous => {
          const prior = previous?.key === connectionKey ? previous.names : null;
          // 이름이 같으면 검색 색인과 이미 좁힌 결과를 그대로 쓴다.
          if (prior && prior.size === bindings.length && bindings.every(b => prior.get(b.id) === cliName(b))) {
            return previous?.resolvedScope === bindingScope && !previous.failedAt
              ? previous : { key: connectionKey, names: prior, resolvedScope: bindingScope };
          }
          return { key: connectionKey, names: new Map(bindings.map(b => [b.id, cliName(b)])), resolvedScope: bindingScope };
        });
      } catch (error) {
        if (!valid()) return;
        if ((request?.canRetry ?? canRetry) && error instanceof RpcClientError && error.retryable) {
          timer = setTimeout(retry, syncRetryDelayMs(0));
          return;
        }
        setCliLookup(previous => previous?.key === connectionKey
          ? { ...previous, failedAt: cliRequest }
          : { key: connectionKey, names: null, failedAt: cliRequest });
      } finally {
        if (pendingBindings.current === request) pendingBindings.current = null;
      }
    };
    if (valid()) void read(true);
    return () => {
      current = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [bindingScope, connectionKey, cliRequest, disconnected]);

  const { groups } = useMissionGroups();
  const groupNames = useMemo(() => new Map(groups.flatMap(group =>
    group.members.map(id => [id, group.name] as const))), [groups]);
  // 연결 조회가 끝나거나 그룹이 바뀌면 이전 검색 후보를 다시 사용하지 않는다.
  const fleetFields = useMemo(() => fleet ? new WeakMap<Mission, string[]>() : null,
    [fleet, groupNames, cliByBinding]);
  const needle = fold(query.trim());
  // 전체 ID 일치는 제목·경로의 부분 검색과 달리 직전 결과를 좁히거나 넓힐 수 없다.
  const exactMission = listedMissions.get(needle);
  // 같은 서버에서도 배정이 바뀌면 이전 이름만으로 검색 결과를 확정할 수 없다.
  const searchByCli = fleet && !!needle && !exactMission && needsBindings && !!missionClient;
  const waitingForCli = searchByCli && (currentCli?.failedAt ? disconnected || retryingCli : currentCli?.resolvedScope !== bindingScope);
  type SearchResult = { needle: string; matches: SearchRow[] };
  const lastSearch = useRef<(SearchResult & { source: SearchRow[]; extra: typeof fleetFields; prior?: SearchResult }) | null>(null);
  const filteredRows = useMemo(() => {
    if (!needle) return sortedRows;
    if (exactMission) return [rowsByMission.get(exactMission)!];
    // 같은 목록에서 새 검색어가 이전 검색어를 포함하면 직전 결과만 검사한다.
    const previous = lastSearch.current?.source === sortedRows && lastSearch.current.extra === fleetFields ? lastSearch.current : null;
    if (previous?.needle === needle) return previous.matches;
    if (previous?.prior?.needle === needle) return previous.prior.matches;
    // 검색어를 줄이면 직전 결과는 같은 순서로 모두 포함되므로 제외됐던 행만 검사한다.
    const retained = previous && previous.needle.length > needle.length && previous.needle.includes(needle)
      ? previous.matches : null;
    if (retained === sortedRows) return sortedRows;
    let retainedIndex = 0;
    // '결제 → 결제1 → 결제2'처럼 끝 글자를 바꾸면 두 단계 전 결과도 활용한다.
    const candidates = previous && needle.includes(previous.needle) ? previous.matches
      : previous?.prior && needle.includes(previous.prior.needle) ? previous.prior.matches
      : sortedRows;
    const found = candidates.filter(row => {
      if (retained?.[retainedIndex] === row) {
        retainedIndex++;
        return true;
      }
      // 요약 갱신으로 목록이 바뀌어도 같은 미션 객체의 검색 판정은 유효하다.
      if (row.lastNeedle !== needle) {
        const fields = row.fields ??= searchFields(row.mission, fallbackTitle);
        row.matched = fields.some(field => field.includes(needle));
        row.lastNeedle = needle;
      }
      if (row.matched || !fleetFields) return row.matched;
      let extra = fleetFields.get(row.mission);
      if (!extra) {
        extra = fleetSearchFields(row.mission, groupNames.get(row.mission.id) ?? "", cliByBinding);
        fleetFields.set(row.mission, extra);
      }
      return extra.some(field => field.includes(needle));
    });
    if (found.length === candidates.length) return candidates;
    if (retained && found.length === retained.length) return retained;
    return found;
  }, [sortedRows, needle, fallbackTitle, exactMission, rowsByMission, fleetFields, groupNames, cliByBinding]);
  // A restore may bring rooms back into the text search. Use the same order as
  // fleetMissions before filtering by text or applying manual group positions.
  const roomRosterOrder = useCallback<RoomRosterOrder>(ids => {
    const found = sortedRows.filter(row => ids.has(row.mission.id));
    if (filter !== "all") return places.ids(found.map(row => row.mission.id));
    const byGroup = new Map(ALL_GROUPS.map(group => [group, [] as string[]]));
    for (const row of found) byGroup.get(row.group)?.push(row.mission.id);
    return places.ids(ALL_GROUPS.flatMap(group => byGroup.get(group) ?? []));
  }, [sortedRows, filter, places]);
  const roomSearch = useMemo((): RoomSearch | undefined => {
    if (!fleet || !needle) return;
    const matches = (id: string, destination: string) => {
      if (exactMission) return exactMission.id === id;
      const mission = listedMissions.get(id);
      return !!mission && (searchFields(mission, fallbackTitle).some(field => field.includes(needle)) ||
        fleetSearchFields(mission, destination, cliByBinding).some(field => field.includes(needle)));
    };
    return {
      query, matches,
      canReveal(id) {
        const mission = listedMissions.get(id);
        const row = mission && rowsByMission.get(mission);
        return !!row && inFleetScope(row, filter, pinScope) && !matches(id, groupNames.get(id) ?? "");
      },
      clear: () => updateSearch(""),
    };
  }, [fleet, query, needle, exactMission, fallbackTitle, cliByBinding, listedMissions, rowsByMission, groupNames, filter, pinScope, updateSearch]);
  useLayoutEffect(() => {
    if (lastSearch.current?.source !== sortedRows || lastSearch.current.extra !== fleetFields) lastSearch.current = null;
    const previous = lastSearch.current;
    if (!needle || exactMission || previous?.needle === needle) return;
    // 오타를 지우면 바로 전 결과로 돌아간다. 이전 이력은 연결하지 않고 두 결과만 보관한다.
    lastSearch.current = {
      source: sortedRows, extra: fleetFields, needle, matches: filteredRows,
      prior: previous ? { needle: previous.needle, matches: previous.matches } : undefined,
    };
  }, [sortedRows, needle, filteredRows, exactMission, fleetFields]);

  // 보관되거나 목록에서 빠진 작업의 고정은 유지하되, 검색 전 목록에 있는 고정만 센다.
  const activePinCount = useMemo(() => {
    if (!fleet || !pins.size) return 0;
    let count = 0;
    for (const id of pins) {
      if (listedMissions.get(id)?.archived_at === null) count++;
    }
    return count;
  }, [fleet, pins, listedMissions]);
  const showPinFilter = pinnedOnly || activePinCount > 0;
  const matchingPinCount = useMemo(() => {
    if (!needle || !activePinCount) return activePinCount;
    let count = 0;
    for (const row of filteredRows) {
      if (row.group !== "archived" && pins.has(row.mission.id)) count++;
    }
    return count;
  }, [activePinCount, needle, filteredRows, pins]);
  const grouped = useMemo(() => {
    const groups: Record<Exclude<MissionListFilter, "all">, Mission[]> = {
      attention: [],
      unresolved: [],
      decision: [],
      acceptance: [],
      active: [],
      finished: [],
      archived: [],
      running: [],
      paused: [],
      completed: [],
      failed: [],
    };
    for (const row of filteredRows) {
      if (pinScope && !pinScope.has(row.mission.id)) continue;
      groups[row.group].push(row.mission);
      if (fleet && fleetAttention(row.mission, row.group)) groups.attention.push(row.mission);
      if (fleet && isUnresolved(row)) groups.unresolved.push(row.mission);
      // 결정·확정 대기와 실행 상태는 겹칠 수 있어 상태별 집계는 전체 건수에 더하지 않는다.
      const state = fleetState(row.mission);
      if (fleet && row.group !== "archived" && state) groups[state].push(row.mission);
    }
    return groups;
  }, [filteredRows, fleet, pinScope]);
  // 전체로 돌아올 때도 다른 상태 필터처럼 같은 결과 배열을 재사용한다.
  const allFleetMissions = useMemo(() => {
    let rows: Mission[] | undefined;
    return () => rows ??= ALL_GROUPS.flatMap(group => grouped[group]);
  }, [grouped]);
  const liveFleetMissions = !fleet ? [] : filter === "all" ? allFleetMissions() : grouped[filter];
  const fleetMissions = useMemo(() => places.missions(liveFleetMissions), [places, liveFleetMissions]);
  // CLI 이름이 도착하기 전에는 저장한 페이지보다 검색 결과가 적을 수 있다.
  // 복귀할 페이지는 유지하되 카드와 일괄 제어, 키보드 탐색은 현재 보이는 페이지를 사용한다.
  const lastFleetPage = Math.max(0, Math.ceil(fleetMissions.length / FLEET_PAGE_SIZE) - 1);
  const [cliFocusId, setCliFocusId] = useState<string>();
  // CLI 검색 결과가 앞에 추가되면 탐색 중인 카드가 다른 페이지로 밀릴 수 있다.
  const focusedIndex = !waitingForCli && cliFocusId ? fleetMissions.findIndex(m => m.id === cliFocusId) : -1;
  const visibleFleetPage = focusedIndex >= 0 ? Math.floor(focusedIndex / FLEET_PAGE_SIZE)
    : Math.min(fleetPage ?? 0, lastFleetPage);
  const detailId = useId();
  const [inspectedId, setInspectedId] = useState<string | null>(initial?.inspectedId ?? null);
  const inspected = inspectedId ? fleetMissions.find(m => m.id === inspectedId) ?? null : null;
  // 다른 작업의 CLI 조회가 늦어져도 목록이나 현재 필터에서 빠진 상세는 다시 열지 않는다.
  const pendingMission = inspectedId && !inspected && waitingForCli ? listedMissions.get(inspectedId) : undefined;
  const pendingRow = pendingMission && rowsByMission.get(pendingMission);
  const waitingForInspection = lists.active === null || (!!pendingRow && canMatchCli(pendingRow, filter, pinScope));
  // 페이지 이동 시 전체 지도의 콜백은 유지하고 실제로 열려 있는 화면만 복귀 정보로 남긴다.
  const returnPage = showManagement && !inspected && fleetMissions.length > 0 ? visibleFleetPage : fleetPage;
  const fleetScope = useRef({ fleetPage: returnPage, fleetView: { view, manage, moreFilters, pinnedOnly }, inspectedId: inspected?.id });
  useLayoutEffect(() => {
    fleetScope.current = { fleetPage: returnPage, fleetView: { view, manage, moreFilters, pinnedOnly }, inspectedId: inspected?.id };
  }, [returnPage, view, manage, moreFilters, pinnedOnly, inspected?.id]);
  const showOffice = useCallback((mission: Mission) => {
    openFleetOffice(mission.id, {
      ...criteria.current, ...fleetScope.current,
      scrollTop: searchRef.current?.closest('.mission-fleet-page, [role="dialog"]')?.scrollTop,
      dashboardPosition: readDashboard.current?.position(),
      batchPicker: readBatchPicker.current?.(), batchPosition: readBatchPosition.current?.(),
    });
  }, []);
  const errorOpener = useRef<HTMLButtonElement | null>(null);
  const inspect = useCallback((id: string | null, errorButton?: HTMLButtonElement) => {
    if (id === null || id === inspectedId) {
      readDashboard.current?.rememberInspector();
      const search = searchRef.current;
      const dialog = search?.closest(".mission-list-dialog");
      const opener = errorDetailReturnTarget(dialog, errorButton ?? errorOpener.current)
        ?? (compactFleet && manage ? null : dashboardButton(dialog, inspectedId));
      setInspectedId(null);
      (opener ?? search)?.focus();
    } else {
      if (errorButton || !manage) errorOpener.current = errorButton ?? null;
      setInspectedId(id);
    }
  }, [inspectedId, compactFleet, manage]);
  const previousInspection = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const wasOpen = previousInspection.current === inspectedId;
    previousInspection.current = inspected?.id;
    if (inspected) return;
    const origin = errorOpener.current;
    errorOpener.current = null;
    if (!inspectedId || lists.active === null) return;
    // 상세가 사라지면 조회 중에도 초점을 복구한다. 이미 다른 조작으로 옮겼다면 복귀를 취소한다.
    const lostFocus = document.activeElement === document.body;
    if (!waitingForInspection || (wasOpen && !lostFocus)) setInspectedId(null);
    if (lostFocus) {
      const search = searchRef.current;
      // 실행 중 필터 등에서 오류와 상세가 함께 사라져도 남은 실패를 이어서 읽는다.
      const next = waitingForInspection ? null : errorDetailReturnTarget(search?.closest(".mission-list-dialog"), origin);
      (next ?? search)?.focus();
    }
  }, [inspectedId, inspected, lists.active, waitingForInspection]);

  // 실시간 갱신으로 카드가 사라지면 같은 위치에서, 페이지 이동·제어 버튼을 잃으면 첫 카드에서 이어 간다.
  const fleetFocus = useRef<{ button: HTMLButtonElement; index: number } | null>(null);
  useLayoutEffect(() => {
    const previous = fleetFocus.current;
    if (!previous || !fleet) return;
    const { button } = previous;
    if (button.isConnected && !button.disabled) {
      if (document.activeElement !== button) fleetFocus.current = null;
      else if (button.dataset.missionId) previous.index = Array.from(button.parentElement!.children).indexOf(button);
      return;
    }
    fleetFocus.current = null;
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    const dialog = searchRef.current?.closest(".mission-list-dialog");
    if (!dialog) return;
    const cards = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open"));
    const target = cards.find(card => card.dataset.missionId === button.dataset.missionId)
      ?? cards[Math.min(previous.index, cards.length - 1)]
      ?? dialog.querySelector<HTMLButtonElement>('.mission-list-filter[aria-pressed="true"]');
    target?.focus();
  }, [grouped, fleet, fleetRefreshKey, activeReady, loading.active, loadErrors.active, rowStates]);

  const openMission = useCallback((mission: Mission, fromBatch = false, decisionId?: string, focusTaskId?: string,
    modelChoice?: ModelChoiceTarget, result = false): void => {
    const { fleetPage, fleetView, inspectedId } = fleetScope.current;
    const source = useWorkbenchStore.getState().activeTabId;
    const scrollTop = searchRef.current?.closest('.mission-fleet-page, [role="dialog"]')?.scrollTop;
    const batchPicker = readBatchPicker.current?.();
    const dashboardPosition = readDashboard.current?.position();
    const position = readBatchPosition.current?.(fromBatch ? mission.id : undefined);
    const tabId = openMissionTabAndSync(mission.id, mission.title);
    if (tabId === null) {
      // store가 띄운 상한 토스트 대신 이 대화상자 안에서 안내한다.
      const store = useWorkbenchStore.getState();
      if (store.toast === t("missions.tabLimit", { count: MAX_MISSION_TABS })) store.setToast(null);
      setTabLimit(true);
      return;
    }
    if (result) {
      useMissionUiStore.getState().patchUi(mission.id, {
        rightPane: "result", narrowView: "result", sheetOpen: false, selectedRunId: null, boardOrigin: undefined, decisionPanelId: null,
      });
    } else if (fleetPage !== undefined) {
      const inspector = dashboardPosition?.inspector;
      showMissionBoard(mission, {
        overview: !fromBatch && !decisionId && !focusTaskId,
        expandCurrentStage: !focusTaskId && fleetView.view === "spaces",
        focusTaskId, modelChoice,
        chat: !fromBatch && !decisionId && !focusTaskId && inspectedId === mission.id && inspector?.missionId === mission.id
          ? inspector.chat : undefined,
      });
    }
    if (decisionId || focusTaskId) useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: decisionId ?? null });
    const workbench = useWorkbenchStore.getState();
    if (workbench.missionCreate) workbench.closeMissionCreate();
    rememberMissionList(tabId, {
      ...criteria.current, source, scrollTop, fleetPage,
      fleetView: fleetPage === undefined ? undefined : fleetView,
      dashboardPosition,
      inspectedId: !fromBatch && inspectedId === mission.id ? inspectedId : undefined,
      batchOriginId: fromBatch ? mission.id : undefined,
      batchPicker, batchPosition: position,
    });
    onClose?.();
  }, [onClose, t]);

  const openDashboardDecision = useCallback((mission: Mission, decisionId: string) => {
    openMission(mission, false, decisionId);
  }, [openMission]);

  const openDashboardTask = useCallback((mission: Mission, taskId?: string) => {
    openMission(mission, false, undefined, taskId);
  }, [openMission]);
  const openDashboardModel = useCallback((mission: Mission, target: ModelChoiceTarget) => {
    openMission(mission, false, undefined, target.id, target);
  }, [openMission]);
  const openDashboardResult = useCallback((mission: Mission) => {
    openMission(mission, false, undefined, undefined, undefined, true);
  }, [openMission]);

  const archivedRows = useCallback(() => Array.from(searchRef.current?.closest(".mission-list-dialog")
    ?.querySelectorAll<HTMLElement>(".group-archived .mission-list-rows:not([hidden]) .mission-list-row:not([hidden])") ?? []), []);
  const unarchiveFocus = useRef<{ id: string; index: number; trigger: Element } | null>(null);
  useLayoutEffect(() => {
    const pending = unarchiveFocus.current;
    if (!pending) return;
    const { id, index, trigger } = pending;
    // 응답을 기다리는 동안 사용자가 옮긴 초점은 그대로 둔다.
    if (filter !== "archived" || (document.activeElement !== document.body && document.activeElement !== trigger)) {
      unarchiveFocus.current = null;
      return;
    }
    const current = grouped.archived.findIndex(m => m.id === id);
    if (current >= 0 && rowStates.get(id)?.busy) return;
    unarchiveFocus.current = null;
    const rows = archivedRows();
    if (!rows.length) return searchRef.current?.focus();
    const target = current >= 0 ? rows[current] : rows[Math.min(index, rows.length - 1)];
    target?.querySelector<HTMLButtonElement>(current >= 0 ? ".mission-list-unarchive" : ".mission-list-open")?.focus();
  }, [filter, grouped.archived, rowStates, archivedRows]);

  const retryFocus = useRef<{ id: string; button: HTMLButtonElement } | null>(null);
  useLayoutEffect(() => {
    const pending = retryFocus.current;
    if (!pending) return;
    const { id, button } = pending;
    if (document.activeElement === button && rowStates.get(id)?.busy) return;
    retryFocus.current = null;
    // 최근 변경순 정렬로 다른 묶음에서 행이 다시 만들어진 경우에만 초점을 복구한다.
    if (button.isConnected || document.activeElement !== document.body) return;
    const rows = searchRef.current?.closest(".mission-list-dialog")?.querySelectorAll<HTMLElement>(".mission-list-row");
    Array.from(rows ?? []).find(row => row.dataset.missionId === id)
      ?.querySelector<HTMLButtonElement>(".mission-list-open")?.focus();
  }, [sortedRows, rowStates]);

  const [pageControl, setPageControl] = useState<PageControl | null>(null);
  const [staleControlKey, setStaleControlKey] = useState<string | null>(null);
  const onControlChanged = useCallback(() => setStaleControlKey(connectionKey), [connectionKey]);
  const controlRow = useCallback(async (
    mission: Mission, action: RowAction, { focusTarget: retryTarget, individualRetry, retryGroup, batchCurrent }: RowControlOptions = {},
  ): Promise<ControlOutcome> => {
    const current = () => mounted.current && currentConnectionKey() === connectionKey;
    if (!current() || inFlight.current.has(mission.id)) return "unsent";
    if (action === "unarchive" ? !archivedReady : !activeReady) return "unsent";
    const client = getMissionClient();
    if (!client) {
      setRowState(mission.id, { action, error: noClientError });
      return "unsent";
    }
    // WebKit에서 터치한 재시도 버튼은 포커스를 받지 않을 수 있다.
    const trigger = retryTarget ?? document.activeElement;
    const row = trigger?.closest<HTMLElement>(".mission-list-row");
    if (trigger && row?.dataset.missionId === mission.id) {
      if (action === "unarchive") {
        unarchiveFocus.current = { id: mission.id, index: archivedRows().indexOf(row), trigger };
      } else if (retryTarget) {
        // 재시도 시 오류 안내가 사라지기 전에 같은 작업으로 초점을 돌린다.
        retryTarget.focus();
        retryFocus.current = { id: mission.id, button: retryTarget };
      }
    }
    const request = { action, stale: false };
    const canSend = () => current() && !request.stale && useMissionConnectionStore.getState().status !== "disconnected";
    inFlight.current.set(mission.id, request);
    setRowState(mission.id, { action, busy: individualRetry ? "retry" : "request" });
    let sent = false;
    try {
      await mutateWithResync(mission.id, latest => {
        if (!canSend() || !canControl(latest, action)) return null;
        // 재개가 충돌했거나 일괄 재개의 차례를 기다리는 동안 시간 기록 외의 변경이 있었다면, 그사이 재개했다 다시
        // 멈췄는지 알 수 없다. 새 일시정지를 되돌리지 않게 보내지 않는다.
        if (action === "resume" && (sent || (batchCurrent &&
            (latest.semantic_revision ?? latest.revision) !== (mission.semantic_revision ?? mission.revision)))) return null;
        sent = true;
        return client.missionControl({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          action,
        });
      }, canSend);
      if (action === "archive" && !batchCurrent && client === getMissionClient()) showBatchArchiveUndoToast([mission]);
      if (current() && !batchCurrent) {
        // 개별 재시도가 성공해도 최초 집계와 다른 작업의 재시도 대상은 보존한다.
        if (retryGroup && action !== "unarchive") {
          setPageControl(batch => {
            if (batch?.connectionKey !== connectionKey || batch.action !== action || batch.retryGroup !== retryGroup) return batch;
            const field = batch.remainingFailedIds.has(mission.id) ? "remainingFailedIds" : "deferredFailedIds";
            if (!batch[field]?.has(mission.id)) return batch;
            const remaining = new Set(batch[field]);
            remaining.delete(mission.id);
            return { ...batch, [field]: remaining };
          });
        }
        // 응답을 받은 뒤에는 중복 제어만 막는다. 연결이 끊겼다면 재접속 시 목록을 갱신한다.
        if (useMissionConnectionStore.getState().status !== "disconnected") {
          setRowState(mission.id, { action, busy: "refresh" });
          if (action === "unarchive" || action === "archive") await Promise.all([load("active"), load("archived")]);
          else await load("active");
        }
      }
      if (current()) setRowState(mission.id, null);
      return "succeeded";
    } catch (cause) {
      if (current()) {
        const stale = request.stale || !canControl(useMissionStore.getState().missions[mission.id], action);
        setRowState(mission.id, stale || (batchCurrent && !batchCurrent()) ? null : {
          action, error: prepareMissionError(cause), retryGroup,
        });
      }
      return sent ? "failed" : "unsent";
    } finally {
      if (current()) inFlight.current.delete(mission.id);
    }
  }, [load, setRowState, archivedRows, connectionKey, activeReady, archivedReady]);

  const connectionChanged = pageControl && (pageControl.connectionKey !== connectionKey || status === "disconnected");
  const controllingPage = connectionChanged ? null : pageControl?.pending;
  const pageTrigger = useRef<HTMLButtonElement | null>(null);
  const controlResult = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // 요청 직후 버튼이 비활성화되거나 사라져도 같은 위치에서 처리 결과를 확인한다.
    const trigger = pageTrigger.current;
    if (!trigger) return;
    pageTrigger.current = null;
    if (document.activeElement === trigger || document.activeElement === document.body) controlResult.current?.focus();
  }, [pageControl]);
  const settled = pageControl ? pageControl.succeeded + pageControl.failed + pageControl.unsent : 0;
  // 직전 묶음의 마지막 응답과 다음 묶음 시작 사이에 연결이 바뀔 수 있다.
  const queueStart = pageControl?.queueStart ?? 0;
  const interrupted = connectionChanged && pageControl?.pending;
  const unconfirmed = interrupted ? queueStart - settled : 0;
  const queuedRequest = controllingPage && queueStart < controllingPage.targets.length ? controllingPage : null;
  // 앞 묶음에서 건너뛴 작업은 이미 unsent에 포함된다. 대기 구간에서 제외된 작업만 미리 더한다.
  const skippedInQueue = useMemo(() => {
    const skipped = pageControl?.skipped;
    if (!queuedRequest || !skipped?.size) return 0;
    let count = 0;
    for (let i = queueStart; i < queuedRequest.targets.length; i++) {
      if (skipped.has(queuedRequest.targets[i].id)) count++;
    }
    return count;
  }, [queuedRequest, queueStart, pageControl?.skipped]);
  const processed = settled + skippedInQueue;
  const unsent = (pageControl?.unsent ?? 0) + (interrupted ? interrupted.targets.length - queueStart : skippedInQueue);
  const waitingForList = queuedRequest && loading.active && settled === queueStart
    ? queuedRequest.targets.length - processed : 0;
  useLayoutEffect(() => queuedRequest?.watchQueue(), [queuedRequest]);
  const batchAction = pageControl?.action;
  const queuedPositions = useMemo(() => {
    if (fleet || !queuedRequest) return null;
    const positions = new Map<string, number>();
    for (let i = FLEET_PAGE_SIZE; i < queuedRequest.targets.length; i++) {
      positions.set(queuedRequest.targets[i].id, i);
    }
    return positions;
  }, [fleet, queuedRequest]);
  const recovered = pageControl ? pageControl.failed - pageControl.remainingFailedIds.size : 0;
  const pageStart = visibleFleetPage * FLEET_PAGE_SIZE;
  const pageMissions = fleetMissions.slice(pageStart, pageStart + FLEET_PAGE_SIZE);
  const getControlTargets = useCallback((missions: Mission[], action: FleetControlAction, pending?: Mission[]) => {
    const eligible = missions.filter(m => canControl(m, action));
    const targets = pending ?? eligible.filter(m => !rowStates.get(m.id)?.busy);
    const description = targets.map(m => [m.title || fallbackTitle, m.repository_path, m.id].join(" · ")).join(", ");
    return { hasEligible: eligible.length > 0, targets, description: description || undefined };
  }, [rowStates, fallbackTitle]);
  const batchCurrent = () => mounted.current && currentConnectionKey() === connectionKey &&
    useMissionConnectionStore.getState().status !== "disconnected";
  const activeListCurrent = () => batchCurrent() && !listInFlight.current.active && !loadErrors.active;
  const targetsCurrent = useCallback((targets: readonly Mission[]) => {
    const latest = useMissionStore.getState().missions;
    if (targets.some(m => latest[m.id] !== m)) return false;
    // 요약 캐시는 삭제된 작업도 보관한다. 전체 목록을 받은 직후 화면이 갱신되기 전만 별도로 대조한다.
    const active = latestActiveList.current;
    if (!active) return false;
    if (active === lists.active) return true;
    const missing = new Set(targets.map(m => m.id));
    removeListedIds(missing, active);
    return missing.size === 0;
  }, [lists.active]);
  const checkControlTargets = (targets: readonly Mission[]) => {
    if (!activeListCurrent() || batchInFlight.current?.connectionKey === connectionKey) return false;
    const current = targetsCurrent(targets) && !targets.some(m => inFlight.current.has(m.id));
    setStaleControlKey(current ? null : connectionKey);
    return current;
  };
  const controlPage = (targets: Mission[], action: FleetControlAction, retryOf?: PageControl) => {
    // 버튼이 비활성화되기 전에 들어온 두 번째 요청이 대기열과 집계를 바꾸지 않게 한다.
    if (!missionClient || !activeReady || !targets.length || controllingPage || !checkControlTargets(targets)) return false;
    void runPageControl(targets, action, retryOf);
    return true;
  };
  const runPageControl = async (targets: Mission[], action: FleetControlAction, retryOf?: PageControl) => {
    let waitingFrom = Math.min(FLEET_PAGE_SIZE, targets.length);
    let queueEnd = targets.length;
    let skipped: ReadonlySet<string> | undefined;
    const request = { targets, watchQueue };
    const waitForRefresh = () => new Promise<void>(resolve => {
      resumeQueue.current = () => {
        resumeQueue.current = null;
        resolve();
      };
    });
    const check = (eligible: (id: string) => boolean) => {
      let next: Set<string> | undefined;
      for (let i = waitingFrom; i < queueEnd; i++) {
        const id = targets[i].id;
        if (skipped?.has(id) || eligible(id)) continue;
        (next ??= new Set(skipped)).add(id);
      }
      if (!next) return;
      skipped = next;
      // 제외한 작업은 이번 요청에 다시 포함되지 않는다. 남은 전송 대상이 없으면 갱신 대기를 끝낸다.
      while (queueEnd > waitingFrom && next.has(targets[queueEnd - 1].id)) queueEnd--;
      if (queueEnd === waitingFrom) resumeQueue.current?.();
      setPageControl(current => current?.pending === request ? { ...current, skipped: next } : current);
    };
    const checkList = (items: readonly Mission[]) => {
      if (waitingFrom >= queueEnd || !batchCurrent()) return;
      const missing = new Set<string>();
      for (let i = waitingFrom; i < queueEnd; i++) {
        const id = targets[i].id;
        if (!skipped?.has(id)) missing.add(id);
      }
      removeListedIds(missing, items);
      if (missing.size) check(id => !missing.has(id));
    };
    function watchQueue(): () => void {
      // 한 번의 화면 갱신에 일시정지와 재개가 모두 반영돼도 이전 요청으로 새 상태를 되돌리지 않는다.
      const checkState = (missions: Record<string, Mission>, previous = missions) =>
        check(id => stillControllable(previous[id], missions[id], action));
      checkState(useMissionStore.getState().missions);
      const unsubscribe = useMissionStore.subscribe((state, previous) => {
        if (state.missions !== previous.missions) checkState(state.missions, previous.missions);
      });
      return () => {
        unsubscribe();
        // 연결이 끊기면 목록 응답을 기다리지 않고 남은 요청을 미전송으로 집계한다.
        resumeQueue.current?.();
      };
    }
    // 상태 변경으로 오류가 해소된 뒤 같은 작업에서 생긴 새 실패는 이전 재시도에 섞지 않는다.
    const retryGroup = retryOf?.retryGroup ?? Symbol();
    const deferredFailedIds = retryOf ? new Set(retryOf.deferredFailedIds) : undefined;
    if (deferredFailedIds) {
      for (const id of retryOf?.remainingFailedIds ?? []) deferredFailedIds.add(id);
      for (const target of targets) deferredFailedIds.delete(target.id);
    }
    batchInFlight.current = { connectionKey, checkList };
    const client = getMissionClient();
    const archived = new Set<string>();
    setPageControl({
      action, connectionKey, retryGroup, pending: request, queueStart: waitingFrom, succeeded: 0, failed: 0, unsent: 0,
      remainingFailedIds: new Set<string>(), deferredFailedIds,
    });
    try {
      // 클릭 시점의 카드만 제어하고, 일부 실패해도 전체 목록은 한 번만 다시 읽는다.
      for (let i = 0; i < queueEnd; i += FLEET_PAGE_SIZE) {
        if (i > 0) {
          // 갱신이 끝나기 전에 대기 범위를 줄이면 목록에서 사라진 작업까지 전송하게 된다.
          while (i < queueEnd && batchCurrent() && listInFlight.current.active === connectionKey) {
            await waitForRefresh();
          }
          if (!mounted.current) return;
          if (i >= queueEnd || !batchCurrent()) break;
          const end = Math.min(i + FLEET_PAGE_SIZE, queueEnd);
          waitingFrom = end;
          setPageControl(current => current?.pending === request ? { ...current, queueStart: end } : current);
        }
        await Promise.all(targets.slice(i, waitingFrom).map(async mission => {
          const outcome = skipped?.has(mission.id) ? "unsent" : await controlRow(mission, action, { retryGroup, batchCurrent });
          if (action === "archive" && outcome === "succeeded") archived.add(mission.id);
          if (!mounted.current) return;
          // 실패 즉시 기록해야 다른 응답을 기다리는 동안 목록에서 성공한 개별 재시도가 보존된다.
          setPageControl(current => {
            if (current?.pending !== request) return current;
            if (outcome !== "failed") return { ...current, [outcome]: current[outcome] + 1 };
            return {
              ...current, failed: current.failed + 1,
              remainingFailedIds: new Set(current.remainingFailedIds).add(mission.id),
            };
          });
        }));
        if (!mounted.current) return;
        if (!batchCurrent()) break;
      }
      // 연결 교체로 보내지 못한 나머지도 집계하되, 이미 복구된 작업은 다시 실패 목록에 넣지 않는다.
      setPageControl(current => current?.pending === request ? {
        ...current, pending: null, skipped: undefined, unsent: targets.length - current.succeeded - current.failed,
      } : current);
    } finally {
      if (batchInFlight.current?.checkList === checkList) batchInFlight.current = null;
      if (mounted.current) setPageControl(current => current?.pending === request ? null : current);
      // 도중에 관제를 떠났어도 이미 보관한 작업은 되돌릴 수 있게 한다. 바뀐 연결에는 이 작업들이 없다.
      if (archived.size && client === getMissionClient()) showBatchArchiveUndoToast(targets.filter(m => archived.has(m.id)));
    }
    // 집계는 먼저 확정하고, 전송 전에 시작한 목록 조회가 끝나면 최종 상태를 한 번 더 확인한다.
    while (batchCurrent() && listInFlight.current.active === connectionKey) await waitForRefresh();
    // 보관한 작업은 활성 목록에서 사라질 뿐이다. 보관 목록도 읽어야 상단의 조치 필요 수에서 빠진다.
    if (batchCurrent()) await Promise.all([load("active"), action === "archive" ? load("archived") : undefined]);
  };

  const onRowErrorAction = useCallback((mission: Mission): void => {
    if (useMissionConnectionStore.getState().status === "disconnected") return;
    setRowState(mission.id, null);
    void Promise.all([load("active"), load("archived")]);
  }, [load, setRowState]);

  const captureFleet = useCallback(() => ({
    ...criteria.current, ...fleetScope.current, agentsOpen, agentFilters: agentFilters.getState(),
    dashboardPosition: readDashboard.current?.position(),
    batchPicker: readBatchPicker.current?.(), batchPosition: readBatchPosition.current?.(),
    scrollTop: searchRef.current?.closest('.mission-fleet-page, [role="dialog"]')?.scrollTop,
  }), [agentsOpen, agentFilters]);

  // 탭을 떠날 때 하위 화면이 정리되기 전에 선택과 스크롤을 읽는다.
  useLayoutEffect(() => {
    if (!fleetTab) return;
    return () => rememberFleetTab(fleetTab, captureFleet());
  }, [fleetTab, captureFleet]);

  const createFromFleet = useCallback((options?: Parameters<typeof openMissionFromFleet>[1]) => {
    openMissionFromFleet(captureFleet(), options);
  }, [captureFleet]);
  const createInGroup = useCallback((groupId?: string, path?: string) => {
    createFromFleet({ groupId: groupId ?? "", path, fresh: true });
  }, [createFromFleet]);

  const newMission = (): void => {
    if (fleet) return createFromFleet({ fresh: true });
    openMissionCreate(focusedRepositoryHint(useWorkbenchStore.getState()));
  };

  const allCount = ALL_GROUPS.reduce((sum, group) => sum + grouped[group].length, 0);
  const reason = entry.availability === "preview" ? t("missions.list.daemonUnavailable")
    : entry.reasonKey ? t(entry.reasonKey) : undefined;
  // 빈 목록과 헤더 사이로 버튼이 옮겨져도 선택한 동작에 초점을 유지한다.
  const createActions = useRef<HTMLDivElement | null>(null);
  const restoreCreateFocus = useRef(-1);
  const trackCreateActions = useCallback((group: HTMLDivElement | null) => {
    if (!group && createActions.current) {
      restoreCreateFocus.current = Array.from(createActions.current.children).findIndex(item => item === document.activeElement);
    }
    createActions.current = group;
  }, []);
  useLayoutEffect(() => {
    if (restoreCreateFocus.current >= 0 && document.activeElement === document.body) {
      createActions.current?.querySelectorAll("button")[restoreCreateFocus.current]?.focus();
    }
    restoreCreateFocus.current = -1;
  });
  const newMissionButton = (descriptionId?: string) => {
    if (entry.hidden) return null;
    const cards = !!(descriptionId && fleet && entry.enabled);
    const teamLabel = t(resumeTeam ? "missions.fleet.resumeTeam" : "missions.fleet.createTeam");
    const teamHint = t(resumeTeam ? "missions.fleet.resumeTeamHint" : "missions.fleet.teamShortcut");
    return <div className="mission-list-create-actions" data-cards={cards || undefined} ref={trackCreateActions}>
      <button type="button" className="primary" disabled={!entry.enabled} aria-describedby={descriptionId}
        aria-label={cards ? t("missions.newMission") : undefined}
        title={entry.enabled ? t("missions.newMission.hint") : reason} onClick={newMission} data-testid="mission-list-new">
        {fleet && <MissionIcon name="mission" />}
        {t("missions.newMission")}
        {cards && <small id={descriptionId}>{t("missions.fleet.firstMission")}</small>}
      </button>
      {fleet && <button type="button" disabled={!entry.enabled} data-testid="fleet-new-team"
        aria-label={teamLabel} aria-describedby={cards ? "fleet-team-hint" : undefined}
        title={entry.enabled ? teamHint : reason} onClick={() => createFromFleet({ teamFirst: true, fresh: true })}>
        <MissionIcon name="team" />
        {teamLabel}
        {cards && <small id="fleet-team-hint">{teamHint}</small>}
      </button>}
    </div>;
  };

  const visibleCount = (kind: ListKind, count: number): number | null => {
    if (lists[kind] === null) return null;
    // 연결이 끊겼거나 갱신 중이거나 실패하면 기존 행은 유지하되 이전의 0건을 현재 결과로 안내하지 않는다.
    return count === 0 && (disconnected || loading[kind] || loadErrors[kind] || waitingForCli) ? null : count;
  };
  const countFor = (candidate: MissionListFilter) => visibleCount(
    candidate === "archived" ? "archived" : "active", candidate === "all" ? allCount : grouped[candidate].length,
  );
  const pinCountUnknown = !!pinWarningId && activePinCount === 0;
  const pinnedCount = pinCountUnknown ? null : visibleCount("active", matchingPinCount);

  // 수천 행을 한꺼번에 준비하는 동안에도 첫 스크롤에 실제 행이 보이도록 한다.
  const [stage, setStage] = useState<"initial" | "scroll" | "middle" | "all">("initial");
  const count = countFor(filter);
  // 마지막 페이지가 사라지면 화면에 보이는 페이지를 복귀 위치로도 유지한다.
  useLayoutEffect(() => {
    if (waitingForCli) return;
    if (cliFocusId) setCliFocusId(undefined);
    if (fleetPage === undefined || count === null) return;
    if (fleetPage !== visibleFleetPage) setFleetPage(visibleFleetPage);
  }, [count, fleetPage, visibleFleetPage, waitingForCli, cliFocusId]);
  // 첫 입력이 아직 준비되지 않은 수천 행을 동기적으로 마운트하지 않도록 현재 결과만 먼저 그린다.
  const largeList = sortedRows.length > 1000;
  // 첫 묶음을 준비할 때 검색으로 제외된 행을 숨기기 위해 새로 만들지 않는다.
  const staging = !fleet && stage !== "all" && (largeList ||
    (filter === "all" && (needle ? sortedRows.length > RETAIN_ROWS_ABOVE && filteredRows.length < sortedRows.length
      : allCount > RETAIN_ROWS_ABOVE)));
  const nextStage = stage === "initial" && (count ?? 0) > 1000 ? "scroll"
    : stage === "scroll" && (count ?? 0) > 2000 ? "middle" : "all";

  // 모달 최대 높이(70vh)를 기본 행 높이(45px)로 채운다. 헤더와 간격은 여유분으로 둔다.
  const previewSize = stage === "middle" ? 1500 : stage === "scroll" ? SCROLL_BATCH_SIZE
    : Math.min(ROW_BLOCK_SIZE, Math.max(1, Math.ceil(window.innerHeight * 0.7 / 45)));
  const firstBatch = staging && count !== null && count > previewSize;
  const pendingReturn = useRef(agentsOpen ? undefined : initial);
  const returnCards = fleet && showManagement && !inspected && !initial?.inspectedId ? fleetMissions : null;
  // 조회 중 직접 탐색한 뒤 검색창에 돌아와도 이전 페이지와 상세가 초점을 가져가지 않게 한다.
  const cancelPendingReturn = () => {
    pendingReturn.current = undefined;
    if (inspectedId && !inspected && waitingForInspection) setInspectedId(null);
    // 일부 결과만 먼저 보인 상태에서 탐색하면 저장해 둔 페이지 대신 현재 페이지를 유지한다.
    if (waitingForCli && showManagement && !inspected && fleetMissions.length && fleetPage !== visibleFleetPage) {
      setFleetPage(visibleFleetPage);
    }
  };
  useLayoutEffect(() => {
    if (!initial || !pendingReturn.current) return;
    if (fleetPage !== pendingReturn.current.fleetPage || query !== initial.query || filter !== initial.filter || sort !== initial.sort) {
      pendingReturn.current = undefined;
      return;
    }
    // 실행 묶음은 검색 결과와 별개다. 목록이나 CLI 응답을 기다리다 같은 작업의 카드로 이동하지 않는다.
    if (initial.batchOriginId) {
      pendingReturn.current = undefined;
      const search = searchRef.current;
      const dialog = search?.closest('.mission-fleet-page, [role="dialog"]');
      if (!dialog || dialog.scrollTop !== 0) return;
      const missionId = initial.batchOriginId;
      // 같은 작업을 다시 실행했거나 복구 결과가 실행 목록으로 바뀌면 이전 행에 초점을 보내지 않는다.
      const current = readBatchPosition.current?.(missionId);
      const saved = initial.batchPosition;
      if (!current || !saved || current.recordKey !== saved.recordKey || current.scope !== saved.scope) return;
      const target = Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-batch-mission]"))
        .find(button => button.dataset.batchMission === missionId);
      if (!target) return;
      if (initial.scrollTop) dialog.scrollTop = initial.scrollTop;
      if (initial.focusMissionId === missionId && document.activeElement === search) {
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      return;
    }
    // 전체 행이 준비된 뒤 한 번만 복원한다. 기다리는 동안 직접 스크롤했다면 그대로 둔다.
    if (count === null || firstBatch || waitingForCli) return;
    pendingReturn.current = undefined;
    const search = searchRef.current;
    const dialog = search?.closest('.mission-fleet-page, [role="dialog"]');
    if (!count || !dialog || dialog.scrollTop !== 0) return;
    const focusId = document.activeElement === search ? initial.focusMissionId : undefined;
    let target: HTMLButtonElement | undefined;
    if (focusId && (!fleet || returnCards)) {
      const buttons = dialog.querySelectorAll<HTMLButtonElement>(".mission-list-open");
      target = Array.from(buttons).find(button =>
        button.closest<HTMLElement>("[data-mission-id]")?.dataset.missionId === focusId &&
        !button.closest("[hidden]"));
      if (!target) {
        // 상세를 보는 사이 최근 변경순이 바뀐 경우에만 다른 관리 페이지를 찾는다.
        // 검색 결과에서 빠졌다면 이전 위치로 스크롤하지 않고 검색창에 머문다.
        const index = returnCards?.findIndex(mission => mission.id === focusId) ?? -1;
        const page = Math.floor(index / FLEET_PAGE_SIZE);
        if (index >= 0 && page !== visibleFleetPage) {
          pendingReturn.current = { ...initial, fleetPage: page };
          setFleetPage(page);
        }
        return;
      }
    }
    if (initial.scrollTop) dialog.scrollTop = initial.scrollTop;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [initial, fleetPage, query, filter, sort, count, firstBatch, waitingForCli, fleet, returnCards, visibleFleetPage]);
  // 검색·필터로 중간 묶음이 사라지면 다음 입력에서도 작은 묶음부터 다시 그린다.
  const resetBatch = staging && stage === "middle" && count !== null && count <= SCROLL_BATCH_SIZE;
  useLayoutEffect(() => {
    if (resetBatch) setStage("scroll");
  }, [resetBatch]);
  useEffect(() => {
    if (!firstBatch) return;
    const frame = requestAnimationFrame(() => startTransition(() => setStage(nextStage)));
    return () => cancelAnimationFrame(frame);
  }, [firstBatch, nextStage]);
  const displayRows = fleet || filter === "attention" || filter === "unresolved" || isFleetState(filter) ? [] : staging
    ? (filter === "all" ? ALL_GROUPS : [filter]).flatMap(group =>
        grouped[group].slice(0, previewSize).map(mission => ({ mission, group })),
      ).slice(0, previewSize)
    : sortedRows;

  // 자정을 넘긴 뒤 다시 그리면 같은 작업도 날짜 표기를 갱신한다.
  const dayStart = new Date().setHours(0, 0, 0, 0);
  // 대량 정렬 때 Chromium의 li 스타일 재계산을 줄이고 list/listitem 역할은 유지한다.
  const Row = largeList ? "div" : "li";
  // 요약·사용량·탭 열림 상태가 바뀐 행만 JSX를 다시 만든다.
  const rowCache = useMemo(() => new WeakMap<Mission, {
    state?: RowState; queued?: PageControl["action"]; entry?: WorkspaceUsageEntry; tabOpen: boolean; row: ListRow;
  }>(), [Row, cliByBinding, t, dayStart, openMission, controlRow, onRowErrorAction, workspace.refresh]);
  const rowGroups = useMemo(() => {
    const groups: Record<MissionListGroup, ListRow[]> = {
      decision: [], acceptance: [], active: [], finished: [], archived: [],
    };
    for (const { mission, group } of displayRows) {
      const state = rowStates.get(mission.id);
      const queued = batchAction && (queuedPositions?.get(mission.id) ?? -1) >= queueStart
        && !pageControl?.skipped?.has(mission.id) && canControl(mission, batchAction)
        ? batchAction : undefined;
      const entry = group === "finished" || group === "archived" ? usageById.get(mission.id) : undefined;
      const tabOpen = openIds.has(mission.id);
      const cached = rowCache.get(mission);
      if (cached && cached.state === state && cached.queued === queued && cached.entry === entry && cached.tabOpen === tabOpen) {
        groups[group].push(cached.row);
        continue;
      }
      const element = (
        <Row key={mission.id} role="listitem" className={`mission-list-row group-${group}`} data-testid="mission-list-row" data-mission-id={mission.id}
          onClick={(event: React.MouseEvent<HTMLElement>) => {
            // 행 여백만 처리하고 열기·상태 변경·정리 버튼은 각자 클릭을 처리한다.
            const target = event.target;
            if (target === event.currentTarget || (target instanceof Element && target.matches(".mission-list-row-main"))) {
              openMission(mission);
            }
          }}>
          <MissionListRow
            cliByBinding={cliByBinding}
            t={t}
            mission={mission}
            group={group}
            dayStart={dayStart}
            tabOpen={tabOpen}
            busy={!!queued || !!state?.busy || (group === "archived" ? !archivedReady : !activeReady)}
            queued={queued}
            error={state?.error?.(t) ?? null}
            onOpen={openMission}
            onControl={controlRow}
            rowAction={state?.action}
            retryGroup={state?.retryGroup}
            onErrorAction={onRowErrorAction}
            workspaceEntry={entry}
            onWorkspaceRefresh={workspace.refresh}
          />
        </Row>
      );
      const row = { mission, element };
      rowCache.set(mission, { state, queued, entry, tabOpen, row });
      groups[group].push(row);
    }
    return groups;
  }, [displayRows, Row, rowCache, t, dayStart, openIds, rowStates, queuedPositions, queueStart, batchAction, pageControl?.skipped, openMission,
    controlRow, onRowErrorAction, usageById, workspace.refresh, archivedReady, activeReady]);

  const showEmptyList = !pinScope && filter === "all" && !query.trim() && count === 0;
  const resultCount = showEmptyList ? null : count;
  const showReset = resultCount === 0 || (fleet && (!!needle || filter !== "all" || pinnedOnly));
  const focusedResult = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // 실시간 갱신이나 자동 재접속으로 초점이 있던 행·버튼·오류 안내가 사라지면 검색창으로 돌아간다.
    const previous = focusedResult.current;
    if (!previous) return;
    const disabledRetry = previous.isConnected && previous instanceof HTMLButtonElement && previous.disabled &&
      previous.matches("[data-fleet-retry], [data-fleet-retry-batch], .mission-list-dialog > .mission-error-notice button");
    if (!disabledRetry && previous.isConnected && !previous.closest("[hidden]")) return;
    focusedResult.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous) return;
    if (disabledRetry) {
      // 갱신 중에도 같은 실패의 상세를 읽을 수 있다. 일괄 재시도는 검색창으로 돌아간다.
      const detail = previous.closest(".fleet-control-error")?.querySelector<HTMLButtonElement>("[data-fleet-inspect-error]");
      (detail ?? searchRef.current)?.focus();
      return;
    }
    if (previous.hasAttribute("data-fleet-jump-kind")) {
      const jump = searchRef.current?.closest(".mission-list-dialog")?.querySelector<HTMLButtonElement>("[data-fleet-jump-errors]");
      (jump ?? searchRef.current)?.focus();
      return;
    }
    if (previous.classList.contains("fleet-retry-pins")) {
      (pinFilter.current ?? searchRef.current)?.focus();
      return;
    }
    if (previous.matches("[data-fleet-inspect-error], [data-fleet-retry], [data-fleet-next-kind]")) {
      const detail = nearbyErrorDetail(searchRef.current?.closest(".mission-list-dialog"), previous);
      if (detail) return detail.focus();
    }
    // 전체 갱신 시 SnapshotRetry 자체가 교체되므로 새 카드나 열린 상세에서 탐색을 이어간다.
    if (previous.hasAttribute("data-retry-snapshot")) {
      const dialog = searchRef.current?.closest(".mission-list-dialog");
      const id = previous.dataset.retryCard;
      const target = id ? managementCard(dialog, id) : dialog?.querySelector<HTMLElement>(".fleet-inspector");
      if (target) return target.focus({ preventScroll: !id });
    }
    // 결과 수가 같아도 상태 그룹이 바뀌면 같은 작업의 열기 버튼이 다시 만들어진다.
    const id = previous.closest<HTMLElement>(".mission-list-row")?.dataset.missionId;
    if (id) {
      const rows = searchRef.current?.closest(".mission-list-dialog")?.querySelectorAll<HTMLElement>(".mission-list-row");
      const row = Array.from(rows ?? []).find(row => row.dataset.missionId === id && !row.closest("[hidden]"));
      const open = row?.querySelector<HTMLButtonElement>(".mission-list-open");
      if (open) return open.focus();
    }
    searchRef.current?.focus();
  }, [resultCount, loadErrors, sortedRows, filteredRows, filter, rowStates, pinScope, showPinFilter, temporary, pinWarningId, cliWarningId,
    pageControl, status, loading.active, activeReady, waitingForCli, fleetRefreshKey]);
  const noArchiveResults = filter === "archived" && resultCount === 0;
  const noPins = !!pinScope && activePinCount === 0 && resultCount === 0;
  const retryPinsFirst = noPins && !!pinWarningId;
  const searchedEmptyList = !pinScope && filter === "all" && resultCount === 0 && !sortedRows.some(row => row.group !== "archived");
  // 현재 필터 안에 CLI 이름으로 찾을 수 있는 작업이 있을 때만 초기화보다 재시도를 먼저 안내한다.
  const incompleteSearch = searchByCli && !!cliWarningId && !retryingCli && resultCount === 0;
  const retryCliFirst = useMemo(() => incompleteSearch && sortedRows.some(row => canMatchCli(row, filter, pinScope)),
    [incompleteSearch, sortedRows, pinScope, filter]);
  // 전체에는 보관된 작업이 없으므로 검색어만 지우면 복구되는 경우 보관됨을 유지한다.
  const restoreArchived = noArchiveResults && sortedRows.some(row => row.group === "archived");
  const resetFilters = () => {
    // 초점 복귀 전에 검색어와 필터, 실패 안내를 함께 갱신한다.
    flushSync(() => {
      updateSearch("");
      setPinnedOnly(false);
      if (!restoreArchived) setFilter("all");
    });
  };
  const emptyArchive = noArchiveResults && !restoreArchived;
  const noMatchKey = retryPinsFirst ? "missions.fleet.pinsRetryHint"
    : retryCliFirst ? "missions.fleet.retryCliHint" : noPins ? "missions.fleet.noPins"
    : searchedEmptyList ? "missions.list.empty" : emptyArchive ? "missions.list.emptyArchive"
    : restoreArchived ? "missions.list.noArchivedMatch" : "missions.list.noMatch";
  let body: JSX.Element | JSX.Element[] | null;
  if (showEmptyList) {
    body = (
      <div className="mission-list-empty" data-testid="mission-list-empty">
        <p className="mission-list-empty-title" aria-hidden="true">
          {t(fleet && entry.enabled && !entry.hidden ? "missions.fleet.startHere" : "missions.list.empty")}
        </p>
        {(!fleet || !entry.enabled || entry.hidden) && <p className="muted" id={createHintId}>
          {reason ?? t(fleet ? "missions.fleet.firstMission" : "missions.newMission.hint")}
        </p>}
        {newMissionButton(createHintId)}
      </div>
    );
  } else if (fleetPage !== undefined) {
    body = resultCount && !inspected && showManagement ? <MissionFleet key={fleetRefreshKey} page={visibleFleetPage} onPage={setFleetPage}
      onOpen={openDashboardTask}
      cliByBinding={cliByBinding} showOutput={showFleetOutput && fleetMissions.length === 1}
      missions={fleetMissions} /> : null;
  } else if (resultCount === null && filter !== "archived") {
    body = null;
  } else {
    // 보관함을 처음 읽는 동안에도 큰 그룹은 숨긴 채 유지해 전체로 돌아올 때 행을 재사용한다.
    const sections = ALL_GROUPS.filter(group =>
      (filter === "all" ? grouped[group].length > 0 : group === filter) || rowGroups[group].length > RETAIN_ROWS_ABOVE,
    );
    if ((filter === "archived" && resultCount !== null) || rowGroups.archived.length > RETAIN_ROWS_ABOVE) {
      sections.push("archived");
    }
    body = sections.flatMap(group => {
      const rows = rowGroups[group];
      if (firstBatch && !rows.length) return [];
      const matches = firstBatch ? grouped[group].slice(0, rows.length) : grouped[group];
      const selected = filter === "all" ? group !== "archived" : group === filter;
      const headingId = `${groupId}-${group}`;
      return (
        <section key={group} hidden={!selected || !grouped[group].length} className={`mission-list-section group-${group}`} data-testid={`mission-list-group-${group}`}>
          <h3 id={headingId} className={filter === "all" ? undefined : "mission-list-result-count"}>
            {t(`missions.list.group.${group}`)} <span className="mission-list-count">{grouped[group].length}</span>
          </h3>
          {/* 렌더링 묶음과 관계없이 하나의 상태별 목록으로 읽는다. */}
          <div role="list" aria-labelledby={headingId}
            aria-busy={firstBatch || (!disconnected && loading[group === "archived" ? "archived" : "active"])}>
            <MissionRows rows={rows} visible={selected} matches={matches.length !== rows.length ? matches : null}
              largeList={largeList} />
          </div>
        </section>
      );
    });
    // 화면에 그린 줄만 읽는다. 첫 화면 밖과 다른 상태 필터의 작업은 그 줄이 보일 때 읽는다.
    body = <MissionRunStatus rows={firstBatch ? displayRows : filteredRows} filter={filter} listed={listedMissions} refreshKey={fleetRefreshKey} cliByBinding={cliByBinding}>{body}</MissionRunStatus>;
  }

  const listKind = filter === "archived" ? "archived" : "active";
  const translateError = loadErrors[listKind];
  const loadError = useMemo(() => {
    const error = translateError?.(t);
    // 목록 조회는 모델을 선택하지 않는다. 데몬이 AI 작업을 끈 경우에도 이 코드를 돌려준다.
    if (error?.code === "CAPABILITY_UNSUPPORTED" && !error.reasonCode) {
      return { ...error, message: reason ?? t("missions.sync.failed") };
    }
    return error;
  }, [translateError, t, reason]);
  const retryLoad = async () => {
    if (disconnected || listInFlight.current[listKind]) return;
    // 연결 준비 전에는 재시도 버튼이 남는다. 조회 시작이나 로그인 안내 교체로 사라질 때만 초점을 옮긴다.
    if (document.activeElement?.matches(".mission-error-actions button") &&
      (getMissionClient() || loadError?.action === "login")) (searchRef.current ?? missionsButton.current)?.focus();
    await load(listKind, fleet);
  };
  const showLoading = !disconnected && loading[listKind];
  // 목록 보기에는 화면이 직접 읽을 때의 안내가 따로 있다. 배경 읽기는 store가 알린다.
  const trackLoading = agentsOpen && showLoading;
  useEffect(() => trackLoading ? trackListRead() : undefined, [trackLoading, connectionKey]);
  const slowRead = useSlowListRead() && !disconnected && !loadErrors.active;
  const refreshDisabled = disconnected || showLoading;
  const fleetControlDisabled = !activeReady || !!controllingPage || showLoading || !!loadErrors.active;
  // 검색·필터 밖의 실패는 남겨 두되 현재 결과에서 잘못 재시도하지 않도록 한다.
  const scopeErrors = fleet && rowStates.size > 0 && (!!needle || filter !== "all" || !!pinScope);
  const matchingIds = useMemo(() => scopeErrors ? new Set(fleetMissions.map(m => m.id)) : null,
    [scopeErrors, fleetMissions]);
  // 일괄 제어의 다음 응답이 올 때마다 이전 실패를 전부 다시 번역하지 않는다.
  const fleetErrorCache = useMemo(() => new WeakMap<ErrorMessage, MissionUiError>(), [t]);
  const { errors, hiddenErrors, loginHelp, errorKinds } = useMemo(() => {
    const errors: {
      mission: Mission; action: PageControl["action"]; error: MissionUiError; retryGroup?: symbol;
      peers: number[]; position: number;
    }[] = [];
    const errorKinds = {
      retry: { indices: [] as number[], label: "missions.fleet.viewRetryableErrors" },
      login: { indices: [] as number[], label: "missions.fleet.viewLoginErrors" },
      review: { indices: [] as number[], label: "missions.fleet.viewOtherErrors" },
    };
    let hiddenErrors = 0;
    let loginHelp: string | undefined;
    if (!fleet) return { errors, hiddenErrors, loginHelp, errorKinds };
    for (const [id, { action, error, retryGroup }] of rowStates) {
      const mission = listedMissions.get(id);
      if (!mission || !error || action === "unarchive" || !canControl(mission, action)) continue;
      if (matchingIds && !matchingIds.has(id)) {
        hiddenErrors++;
        continue;
      }
      let translated = fleetErrorCache.get(error);
      if (!translated) {
        translated = error(t);
        fleetErrorCache.set(error, translated);
      }
      if (translated.action === "login") loginHelp ??= t("missions.error.loginHelp");
      // 현재 결과의 개별 오류만 집계한다. 최근 일괄 요청의 재전송 범위는 retryBatch에서 따로 정한다.
      const recovery = translated.action;
      const peers = errorKinds[recovery === "retry" || recovery === "login" ? recovery : "review"].indices;
      const position = peers.length;
      peers.push(errors.length);
      errors.push({ mission, action, error: translated, retryGroup, peers, position });
    }
    return { errors, hiddenErrors, loginHelp, errorKinds };
  }, [fleet, rowStates, listedMissions, matchingIds, t, fleetErrorCache]);
  const retryBatch = useMemo(() => {
    if (!pageControl || pageControl.pending || connectionChanged) return null;
    const { remainingFailedIds, deferredFailedIds, action, retryGroup } = pageControl;
    const retryable = errors.filter(item => item.retryGroup === retryGroup && item.action === action && item.error.action === "retry" &&
      (remainingFailedIds.has(item.mission.id) || deferredFailedIds?.has(item.mission.id)));
    if (retryable.length < 2) return null;
    const batch = getControlTargets(retryable.map(item => item.mission), action);
    const deferred = deferredFailedIds ? batch.targets.filter(m => deferredFailedIds.has(m.id)).length : 0;
    return { ...batch, deferred };
  }, [pageControl, connectionChanged, errors, getControlTargets]);
  const inspectedMissionId = inspected?.id;
  const controlNote = useMemo(() => {
    const request = pendingRows.find(row => row.id === inspectedMissionId);
    if (request) return {
      text: disconnected && request.action !== "unarchive"
        ? t("missions.control.resultUnconfirmed", { action: t(`missions.control.${request.action}`) })
        : t(`missions.control.${request.action}Pending`),
      failed: false,
    };
    const failure = errors.find(({ mission }) => mission.id === inspectedMissionId);
    return failure && { text: `${t(`missions.control.${failure.action}`)} · ${failure.error.message}`, failed: true };
  }, [pendingRows, errors, inspectedMissionId, disconnected, t]);
  const errorId = (index: number) => `${groupId}-control-error-${index}`;
  const errorHint = errors.length > 1 ? `${groupId}-error-keys` : undefined;
  const errorEntryKeys = errors.length ? "ArrowDown Home End" : undefined;
  const errorRowKeys = errors.length > 1 ? "ArrowUp ArrowDown Home End" : "ArrowUp";
  const canCycleKind = (indices: number[]) => indices.length > 1 && indices.length < errors.length;
  // 대시보드 아래의 오류로 이동할 때 재시도 가능 여부와 관계없이 상세 버튼에서 읽는다.
  const focusError = (index: number) => {
    document.getElementById(errorId(index))?.querySelector<HTMLButtonElement>("[data-fleet-inspect-error]")?.focus();
  };
  const controlSummary = fleet && <>
    {staleControlKey === connectionKey && <p role="status">{t("missions.error.stale")}</p>}
    <div ref={controlResult} tabIndex={-1} className="fleet-control-result" role="status" aria-atomic="true"
      aria-keyshortcuts={errorEntryKeys} aria-describedby={errorHint} data-testid="fleet-control-result">
      {pageControl && t(unconfirmed ? "missions.fleet.controlUnconfirmed" :
        !controllingPage ? "missions.fleet.controlResult" :
        processed ? "missions.fleet.controlProgress" : "missions.fleet.controlPending", {
        action: t(`missions.control.${pageControl.action}`), count: pageControl.pending?.targets.length ?? processed,
        processed, unconfirmed, succeeded: pageControl.succeeded, failed: pageControl.failed,
      })}
      {unsent > 0 && ` · ${t("missions.fleet.controlUnsent", { count: unsent })}`}
      {recovered > 0 && ` · ${t("missions.fleet.controlRecovered", { count: recovered })}`}
      {connectionChanged && ` · ${t("missions.fleet.controlConnectionChanged")}`}
      {waitingForList > 0 && <div>{t("missions.fleet.controlWaitingForList", { count: waitingForList })}</div>}
      {controllingPage && controllingPage.targets.length > 1 &&
        <div className="mission-fleet-progress" aria-hidden="true">
          <span style={{ width: `${100 * processed / controllingPage.targets.length}%` }} />
        </div>}
    </div>
    {errors.length > 0 && <div className="fleet-options">
      <button type="button" data-fleet-jump-errors aria-controls={errorId(0)} aria-describedby={errorHint}
        aria-keyshortcuts={errorEntryKeys} onClick={() => focusError(0)}>
        {t("missions.fleet.jumpControlErrors", { count: errors.length })}
      </button>
      {Object.entries(errorKinds).map(([kind, { indices, label }]) => indices.length > 0 && indices.length < errors.length &&
        <button key={kind} type="button" data-fleet-jump-kind={kind} aria-controls={errorId(indices[0])}
          aria-keyshortcuts="ArrowDown" onClick={() => focusError(indices[0])}
          onKeyDown={event => {
            if (event.key !== "ArrowDown" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            focusError(indices[0]);
          }}>{t(label, { count: indices.length })}</button>)}
      {errorHint && <small id={errorHint} className="muted">{t("missions.fleet.controlErrorKeys")}</small>}
      {Object.values(errorKinds).some(kind => canCycleKind(kind.indices)) &&
        <small id={groupId + "-kind-keys"} className="muted">{t("missions.fleet.controlKindKeys")}</small>}
    </div>}
    {hiddenErrors > 0 && matchingIds && <div className="fleet-options">
      <span id={`${groupId}-hidden-errors`} role="status" className="muted">
        {t("missions.fleet.hiddenControlErrors", { count: hiddenErrors })}
      </span>
      <button type="button" data-fleet-show-errors aria-describedby={`${groupId}-hidden-errors`}
        onClick={event => {
          const dialog = event.currentTarget.closest(".mission-list-dialog");
          // 초기화로 버튼이 사라질 때 검색창을 거치지 않고 새로 드러난 첫 실패로 이동한다.
          focusedResult.current = null;
          resetFilters();
          const details = dialog?.querySelectorAll<HTMLButtonElement>("[data-fleet-inspect-error]");
          for (const button of details ?? []) {
            const id = button.dataset.fleetInspectError;
            if (id && !matchingIds.has(id)) return button.focus();
          }
          searchRef.current?.focus();
        }}>{t("missions.fleet.showHiddenErrors")}</button>
    </div>}
    {pageControl && retryBatch && retryBatch.targets.length > 1 && <div className="fleet-options">
      <FleetControlButton action={pageControl.action} targets={retryBatch.targets} onTargetsChanged={onControlChanged}
        data-fleet-retry-batch disabled={fleetControlDisabled || waitingForCli}
        title={retryBatch.description} aria-description={retryBatch.description} onSend={targets => {
          const sent = controlPage(targets, pageControl.action, pageControl);
          if (sent) searchRef.current?.focus();
          return sent;
        }}>
        {t(retryBatch.deferred ? "missions.fleet.retryBatchWithDeferred" : "missions.fleet.retryBatch", {
          action: t(`missions.control.${pageControl.action}`), count: retryBatch.targets.length, deferred: retryBatch.deferred,
        })}
      </FleetControlButton>
    </div>}
  </>;
  // 검색 결과가 없어도 묶음에는 이전 목록의 초안이 남아 있을 수 있다.
  const staleHeadingId = loadError && (resultCount || batchDrafts.length) ? "mission-list-stale" : undefined;
  const checkingCli = waitingForCli && !disconnected && !cliWarningId && !showLoading;
  const showKeyboardHint = (count !== null && count > 0) || (showEmptyList && entry.enabled && !entry.hidden);
  const enterCards = fleet && view === "cards" && !inspected && (!showManagement || selectingCards);
  const enterSpaces = fleet && view === "spaces" && !inspected && !(compactFleet && manage);
  const searchDescription = showLoading || resultCount === 0 || ((checkingCli || showEmptyList) && !showKeyboardHint) ? statusId
    : (filter !== "all" || needle || pinScope) && showKeyboardHint ? `${statusId} ${keyboardHintId}`
    : showKeyboardHint ? keyboardHintId : undefined;
  // 연속 키 입력에서만 재사용하고 검색·필터 등으로 다시 렌더링하면 새로 조회한다.
  let navigationButtons: HTMLButtonElement[] | undefined;
  const sortControl = <label className="mission-list-sort" hidden={compactFleet && !moreFilters && sort === "updated"}>
    {t("missions.list.sort.label")}
    <select value={sort} onChange={event => { setSort(event.currentTarget.value as MissionSort); if (fleet) setFleetPage(0); }}>
      {SORT_OPTIONS.map(option => <option key={option} value={option}>{t(`missions.list.sort.${option}`)}</option>)}
    </select>
  </label>;

  const saveFleetPosition = () => {
    const dashboard = readDashboard.current?.draft();
    const picker = readBatchPicker.current?.();
    setBatchPosition(readBatchPosition.current?.());
    if (dashboard?.cards || dashboard?.groups || dashboard?.spaces || dashboard?.inspector || picker) setFleetDraft({ dashboard, picker });
  };
  const drafts = fleet && !entry.hidden && <FleetDrafts open={createFromFleet} disabled={!entry.enabled}
    savedTeam={initial?.savedTeam?.clientVersion === clientVersion ? initial.savedTeam : undefined} />;
  const offlineNotice = offlineId && (
    <div id={offlineId} role="alert" className="mission-list-decisions">{t("missions.fleet.disconnected")}</div>
  );
  const loadErrorNotice = (heading?: string, headingId?: string) => loadError && (
    <MissionErrorNotice
      key={listKind}
      headingId={headingId}
      heading={heading}
      error={loadError.action === "login" || loadError.action === "resync"
        ? loadError : { ...loadError, action: "retry" }}
      onRetry={retryLoad}
      retryDisabled={disconnected}
      showLoginRetry
      onAction={!disconnected && loadError.action === "resync" ? retryLoad : undefined}
    />
  );
  if (agentsOpen) {
    const attention = lists.active?.filter(m => fleetAttention(listedMissions.get(m.id) ?? m)).length;
    const attentionLabel = `${t("missions.fleet.attention")} ${attention}`;
    // 끊겼거나 목록을 읽지 못했으면 다시 읽을 때까지 이전 수를 현재 값으로 보이지 않는다.
    const listCurrent = activeReady && !activeUnread;
    return <div className="mission-list-dialog" data-fleet data-testid="mission-list">
      <header className="mission-list-header">
        <div className="mission-list-heading">
          <h2 id={fleetTab ? "mission-fleet-title" : "mission-list-title"}>{t("missions.fleet.title")}</h2>
          <span className={fleetTab ? "mission-sr-only" : "fleet-purpose"}>{t("missions.agents.hint")}</span>
        </div>
        <button ref={missionsButton} type="button" className="fleet-switch" data-testid="fleet-show-missions"
          onClick={() => setAgentsOpen(false)}>
          {t("missions.agents.missions")}
          {!!attention && <b>{listCurrent ? attentionLabel : t("missions.fleet.lastKnownState", { state: attentionLabel })}</b>} →
        </button>
        {newMissionButton()}
      </header>
      <small role="status" className="muted fleet-list-loading">{slowRead && t("missions.list.loading")}</small>
      {drafts}
      {/* AI 작업 기능이 꺼진 데몬은 읽기 실패가 아니다. */}
      {offlineNotice || (entry.enabled && loadErrorNotice(t(lists.active ? "missions.fleet.staleList" : "missions.sync.failed")))}
      <FleetAgents criteria={agentFilters} talkSession={talkSession} />
      {onClose && <div className="modal-actions">
        <button type="button" onClick={onClose}>{t("missions.common.close")}</button>
      </div>}
    </div>;
  }

  const searchControl = (
    <input
      ref={searchRef}
      type="search"
      className="palette-input mission-list-search"
      autoFocus
      value={query}
      placeholder={t(fleet ? "missions.fleet.search" : "missions.list.searchPlaceholder")}
      aria-label={t(fleet ? "missions.fleet.search" : "missions.list.search")}
      aria-describedby={[offlineId, staleHeadingId, cliWarningId, pinScope && pinWarningId, searchDescription].filter(Boolean).join(" ") || undefined}
      onPointerDown={cancelPendingReturn}
      onCompositionStart={cancelPendingReturn}
      onKeyDown={event => {
        // 커서 이동과 전체 선택은 검색어가 그대로여서 change가 발생하지 않는다.
        if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) ||
            ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a")) cancelPendingReturn();
      }}
      onChange={(event) => updateSearch(event.target.value)}
      data-testid="mission-list-search"
    />
  );
  const filtersControl = (
    (!fleet || !showEmptyList || moreFilters || manage) && <div className={fleet ? "mission-list-filters fleet-metrics" : "mission-list-filters"} role="group"
      data-simple={compactFleet && !moreFilters || undefined} aria-label={t("missions.list.filterAria")}>
      {(fleet ? FLEET_FILTERS : MISSION_LIST_FILTERS).map((candidate, index) => {
        if (compactFleet && !moreFilters && index >= 5 && candidate !== filter) return null;
        const count = pinScope && pinCountUnknown ? null : countFor(candidate);
        const label = t(filterLabelKey(candidate));
        const attention = (candidate === "attention" || candidate === "decision" || candidate === "failed" || (fleet && candidate === "acceptance")) && (count ?? 0) > 0;
        return (
          <button
            key={candidate}
            hidden={compactFleet && !moreFilters && index >= 3 && candidate !== filter}
            type="button"
            className={`mission-list-filter${filter === candidate ? " selected" : ""}${attention ? " attention" : ""}`}
            aria-label={label}
            aria-description={count === null ? undefined : t("missions.list.resultCount", { count })}
            aria-pressed={filter === candidate}
            onClick={() => {
              if (candidate === filter) return;
              setFilter(candidate);
              if (fleet) setFleetPage(0);
            }}
            data-testid={`mission-list-filter-${candidate}`}
            data-metric={fleet ? candidate : undefined}
          >
            {label}
            {count !== null ? <span className="mission-list-count">{count}</span> : null}
          </button>
        );
      })}
      {compactFleet && <button type="button" className="fleet-tools-toggle" data-testid="fleet-more-filters"
        aria-expanded={moreFilters} onClick={() => setMoreFilters(value => !value)}>
        {t(moreFilters ? "missions.fleet.lessFilters" : "missions.fleet.moreFilters")} {moreFilters ? "▴" : "▾"}
      </button>}
    </div>
  );

  return (
    <div
      className="mission-list-dialog"
      data-fleet={fleet || undefined}
      data-testid="mission-list"
      onChangeCapture={cancelPendingReturn}
      onClickCapture={event => {
        if (event.target instanceof Element && event.target.closest("button")) cancelPendingReturn();
      }}
      onFocusCapture={event => {
        const button = event.target;
        if (button.matches(".mission-list-search")) {
          // 처음 열릴 때의 autoFocus와 목록 안에서 검색창으로 직접 돌아온 경우를 구분한다.
          if (event.relatedTarget instanceof Element && event.currentTarget.contains(event.relatedTarget)) cancelPendingReturn();
        } else if (!inspected && (fleet || button.matches(".mission-list-open"))) {
          cancelPendingReturn();
        }
        focusedResult.current = (button as EventTarget) === pinFilter.current || button.matches(
          ".fleet-retry-pins, .fleet-retry-cli, .fleet-progress-notice button, .mission-list-reset, [data-map-id], " +
          ".mission-list-row .mission-list-open, .mission-list-row .mission-list-toggle, .mission-list-row .mission-list-unarchive, " +
          ".mission-list-row [data-action=retry], .mission-list-row [data-action=resync], .mission-list-row [data-action=login], " +
          "[data-fleet-retry], [data-fleet-retry-batch], [data-fleet-inspect-error], [data-fleet-next-kind], " +
          "[data-fleet-show-errors], [data-fleet-jump-errors], [data-fleet-jump-kind], .fleet-end-confirm *, " +
          ".mission-list-dialog > .mission-error-notice *",
        ) ? button : null;
        fleetFocus.current = null;
        const pageCard = button.matches(".mission-fleet-grid .mission-list-open");
        if (waitingForCli) setCliFocusId(pageCard ? button.dataset.missionId : undefined);
        if (!fleet || !(button instanceof HTMLButtonElement)) return;
        if (button.matches(".mission-fleet-pages button, [data-fleet-page-control]")) fleetFocus.current = { button, index: 0 };
        else if (pageCard) {
          fleetFocus.current = { button, index: Array.from(button.parentElement!.children).indexOf(button) };
        }
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
        if (event.key === "Escape") {
          event.preventDefault();
          // 검색을 지우거나 정리 확인창에서 돌아온 뒤 Esc를 계속 눌러도 목록은 유지한다.
          if (event.repeat) return;
          // 열린 정렬 메뉴에서 Esc가 목록까지 전달되면 메뉴만 닫고 선택란에 초점을 돌린다.
          if (event.target instanceof HTMLSelectElement && CSS.supports("selector(:open)") && event.target.matches(":open")) {
            event.target.blur();
            event.target.focus({ preventScroll: true });
            return;
          }
          if (!modified && event.target === searchRef.current && query) {
            // Esc로 검색어를 지울 때는 입력 변경 이벤트가 발생하지 않는다.
            cancelPendingReturn();
            updateSearch("");
          } else if (inspected) {
            if (view !== "spaces" || !cancelCardStep.current?.()) inspect(null);
          } else if (!cancelCardStep.current?.()) onClose?.();
          return;
        }
        const jump = event.key === "Home" || event.key === "End";
        if (!jump && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        if (modified) return;

        if (errors.length && event.target instanceof HTMLElement) {
          const fromResult = event.target === controlResult.current || event.target.hasAttribute("data-fleet-jump-errors");
          const row = event.target.closest<HTMLElement>("[data-fleet-error-index]");
          if (fromResult || row) {
            if (fromResult && event.key === "ArrowUp") return;
            if (row && errors.length === 1 && event.key !== "ArrowUp") return;
            const index = row ? Number(row.dataset.fleetErrorIndex) : -1;
            const next = event.key === "Home" ? 0 : event.key === "End" ? errors.length - 1
              : index + (event.key === "ArrowDown" ? 1 : -1);
            if (next >= errors.length) return;
            event.preventDefault();
            if (next < 0) event.currentTarget.querySelector<HTMLButtonElement>("[data-fleet-jump-errors]")?.focus();
            else focusError(next);
            return;
          }
        }
        const targets = retryPinsFirst ? ".fleet-retry-pins, .mission-list-reset"
          : retryCliFirst ? ".fleet-retry-cli, .mission-list-reset"
          : fleet && (resultCount === 0 || (disconnected && showReset && resultCount === null)) ? ".mission-list-reset"
          : ".mission-fleet-grid .mission-list-open, .mission-list-section:not([hidden]) .mission-list-rows:not([hidden]) .mission-list-row:not([hidden]) .mission-list-open, .mission-list-empty button:not([disabled])";
        if (event.target === searchRef.current) {
          if (event.key !== "ArrowDown") return;
          // 상세 탐색 중에는 보기를 바꿔도 첫 결과로 건너뛰지 않고 현재 작업으로 돌아간다.
          const first = event.currentTarget.querySelector<HTMLElement>(inspected ? ".fleet-inspector"
            : resultCount && enterSpaces ? "[data-space-id]"
            : resultCount && (!showManagement || enterCards)
              ? ".fleet-card, [data-map-id], [data-group-mission], [data-space-id]" : targets);
          if (first) {
            event.preventDefault();
            first.focus();
          }
          return;
        }
        if (!(event.target instanceof HTMLButtonElement)) return;
        if (event.target.matches(".mission-list-filter")) return;
        if (jump && !event.target.matches(".mission-list-open")) return;
        navigationButtons ??= Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(targets));
        const index = navigationButtons.indexOf(event.target);
        if (index < 0) return;
        event.preventDefault();
        // 이미 그린 행 사이를 이동할 때는 나머지 행을 동기적으로 붙이지 않는다.
        if (firstBatch && (event.key === "End" || (event.key === "ArrowDown" && index === navigationButtons.length - 1))) {
          flushSync(() => setStage(event.key === "End" ? "all" : nextStage));
          navigationButtons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(targets));
        }
        const buttons = navigationButtons;
        // 관제 카드는 현재 페이지만 렌더링한다. 전체 검색 결과에서 목적지를 먼저 계산한다.
        if (fleetPage !== undefined && resultCount) {
          const position = pageStart + index;
          const target = event.key === "Home" ? 0 : event.key === "End" ? resultCount - 1
            : position + (event.key === "ArrowDown" ? 1 : -1);
          if (target < 0) return searchRef.current?.focus();
          if (target >= resultCount) return;
          const nextPage = Math.floor(target / FLEET_PAGE_SIZE);
          if (nextPage !== visibleFleetPage) {
            flushSync(() => setFleetPage(nextPage));
            navigationButtons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(targets));
          }
          navigationButtons[target % FLEET_PAGE_SIZE]?.focus();
          return;
        }
        if (jump) {
          focusRow(buttons[event.key === "Home" ? 0 : buttons.length - 1]);
          return;
        }
        focusRow(event.key === "ArrowDown" ? buttons[index + 1] : buttons[index - 1] ?? searchRef.current);
      }}
    >
      <header className="mission-list-header">
        <div className="mission-list-heading">
          <h2 id={fleetTab ? "mission-fleet-title" : "mission-list-title"}>{t(fleet ? "missions.fleet.title" : "missions.list.title")}</h2>
          {fleet && !showEmptyList && <span className={fleetTab ? "mission-sr-only" : "fleet-purpose"}>{t("missions.fleet.purpose")}</span>}
          {!fleet && workspace.usage ? (
            <span className="mission-list-workspace-total muted" data-testid="mission-list-workspace-total">
              {t("missions.workspaceCleanup.total", { size: formatStorageSize(workspace.usage.total_bytes) })}
            </span>
          ) : null}
        </div>
        {fleetTab && searchControl}
        {fleet && <button type="button" className="fleet-switch" data-testid="fleet-show-agents"
          onClick={() => {
            saveFleetPosition();
            setAgentsOpen(true);
          }}>← {t("missions.agents.title")}</button>}
        {fleet && !showEmptyList && newMissionButton()}
        {!fleetTab && <button type="button" data-testid="toggle-fleet" onClick={() => {
          if (inDialog) {
            const { query, sort } = criteria.current;
            openFleetFromList({ query, sort, filter: filter === "archived" ? "all" : filter });
            return;
          }
          // 검색창에 초점을 돌리기 전에 새 필터의 결과 안내를 반영한다.
          flushSync(() => {
            if (fleet) saveFleetPosition();
            setFleetPage(fleet ? undefined : 0);
            if (filter === "archived" || filter === "attention" || filter === "unresolved" || isFleetState(filter)) setFilter("all");
            setTabLimit(false);
          });
          searchRef.current?.focus();
        }}>{t(fleet ? "missions.list.title" : "missions.fleet.title")}</button>}
        {fleet ? <button type="button" aria-disabled={refreshDisabled} aria-describedby={offlineId}
          data-reorder={fleetMissions !== liveFleetMissions || undefined}
          title={fleetMissions !== liveFleetMissions ? t("missions.fleet.keptOrder") : undefined} onClick={async () => {
          if (refreshDisabled || listInFlight.current.active) return;
          await load("active", true);
        }}>{t("missions.result.refresh")}</button> : showEmptyList ? null : newMissionButton()}
        {!compactFleet && sortControl}
        {fleetTab && filtersControl}
      </header>
      {slowRead && !showLoading && <small role="status" className="muted fleet-list-loading">{t("missions.list.loading")}</small>}
      {drafts}
      {offlineNotice}
      {!fleetTab && searchControl}
      {cliWarningId && <div className="fleet-options">
        <small id={cliWarningId} role="status" className={retryingCli ? "muted" : "mission-list-decisions"}>
          {t(retryingCli ? "missions.fleet.cliChecking" : cliByBinding ? "missions.fleet.cliStale" : "missions.fleet.cliUnavailable")}
        </small>
        <button type="button" className="fleet-retry-cli" aria-describedby={[cliWarningId, offlineId].filter(Boolean).join(" ")}
          aria-disabled={retryingCli || refreshDisabled} onClick={() => {
            if (!retryingCli && !refreshDisabled) setCliRetry(value => value + 1);
          }}>{t("missions.fleet.retryCli")}</button>
      </div>}
      {showKeyboardHint && (
        <small className={compactFleet && !moreFilters ? "mission-sr-only" : "muted"} id={keyboardHintId}>
          {showEmptyList ? t("missions.list.emptyKeyboardHint")
            : inspected ? `${t("missions.fleet.enterDetailHint")} ${t(fleetMissions.length > 1 ? "missions.fleet.switchHint" : "missions.fleet.closeHint")}`
            : enterCards ? t("missions.fleet.cardKeyboardHint")
            : enterSpaces ? t("missions.fleet.spaceKeys")
            : t("missions.list.keyboardHint")}
        </small>
      )}
      {!fleetTab && filtersControl}
      {fleet && (compactFleet || showPinFilter || pinWarningId || temporary || savingPins) && <div className="fleet-options"
        hidden={!moreFilters && !manage && sort === "updated" && filter !== "unresolved" && !showPinFilter && !pinWarningId && !temporary && !savingPins}
        onKeyDown={event => {
          // 고정 해제 후 필터로 초점이 옮겨져도 같은 Enter 입력으로 필터까지 바꾸지 않는다.
          if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
        }}>
        {showPinFilter && <button ref={pinFilter} type="button" data-testid="fleet-pinned-only"
          aria-label={t("missions.fleet.pinnedOnly")}
          aria-describedby={pinWarningId}
          aria-description={pinnedCount !== null ? t("missions.list.resultCount", { count: pinnedCount }) : undefined}
          aria-pressed={pinnedOnly} onClick={() => {
            if (!activePinCount) {
              // 버튼이 사라지면 검색창에서 복원된 목록의 안내를 읽도록 한다.
              flushSync(() => {
                setFleetPage(0);
                setPinnedOnly(false);
              });
              searchRef.current?.focus();
              return;
            }
            setFleetPage(0);
            setPinnedOnly(value => !value);
          }}>
          <span aria-hidden="true">★ </span>{t("missions.fleet.pinnedOnly")}
          {pinnedCount !== null && <span className="mission-list-count">{pinnedCount}</span>}
        </button>}
        {pinWarningId && <small id={pinWarningId} role="status" className="mission-list-decisions">
          {t("missions.fleet.pinsReadFailed")}
        </small>}
        {(temporary || savingPins) && <span role="status" className={temporary ? undefined : "mission-list-result-count"}>
          {t(savingPins ? "missions.fleet.savingPins" : "missions.fleet.temporary")}
        </span>}
        {(temporary || pinWarningId) && <button type="button" className="fleet-retry-pins" data-testid="fleet-retry-pins"
          aria-disabled={savingPins} aria-describedby={pinWarningId}
          onClick={event => {
            if (savingPins) return;
            event.currentTarget.focus({ preventScroll: true });
            retryPins();
          }}>{t(temporary ? "missions.fleet.retryPins" : "missions.fleet.reloadPins")}</button>}
        {compactFleet && <>
          {sortControl}
          <button type="button" hidden={!moreFilters && filter !== "unresolved"} aria-pressed={filter === "unresolved"} onClick={() => {
            setFleetPage(0);
            setFilter(filter === "unresolved" ? "all" : "unresolved");
          }}>{t("missions.fleet.unresolved")}</button>
          {!inspected && <button type="button" hidden={!moreFilters && !manage} data-testid="fleet-manage" aria-pressed={manage}
            onClick={() => {
              if (!manage) saveViewDraft.current?.();
              setManage(value => !value);
            }}>{t("missions.fleet.manage")}</button>}
          {moreFilters && lists.active && <FleetToday missions={allFleetMissions()} />}
        </>}
      </div>}
      {tabLimit ? (
        <div className="mission-list-limit" role="alert" data-testid="mission-list-tab-limit">
          {t("missions.list.tabLimit", { count: MAX_MISSION_TABS })}
        </div>
      ) : null}
      {loadErrorNotice(staleHeadingId && t("missions.fleet.staleList"), staleHeadingId)}
      <div className="mission-list-body" data-preview={firstBatch || undefined}>
        {fleet && <MissionBatch drafts={batchDrafts} listReady={activeReady} cliByBinding={cliByBinding}
          resultPosition={batchPosition} readResultPosition={readBatchPosition}
          listBlockId={offlineId ?? (loading.active ? statusId : staleHeadingId)}
          isListCurrent={activeListCurrent} targetsCurrent={targetsCurrent}
          pickerScope={`${connectionKey}:${projectId}`} readPicker={readBatchPicker} checkDrafts={checkBatchDrafts}
          savedPicker={fleetDraft?.picker ?? initial?.batchPicker}
          filteredMissions={needle || filter !== "all" ? fleetMissions : undefined}
          incompleteResultsId={searchByCli ? cliWarningId ?? (waitingForCli ? offlineId ?? statusId : undefined) : undefined}
          onOpen={mission => openMission(mission, true)} focusSearch={() => searchRef.current?.focus()} />}
        <p id={statusId} role="status" aria-atomic="true"
          className={showLoading || checkingCli ? "muted" : resultCount === 0 ? "muted mission-list-none" : "mission-list-result-count"}>
          {checkingCli && t("missions.fleet.cliChecking")}
          {showLoading && (lists[listKind] === null
            ? <InitialListLoading key={listKind} />
            : t("missions.list.loading"))}
          {(!showLoading || resultCount !== null) && (
            <span className={showLoading ? "mission-list-result-count" : undefined}>
              {(showLoading || (checkingCli && resultCount !== null)) && " · "}
              {/* 결과 수가 같아도 필터나 검색어가 바뀌면 상태 영역을 갱신한다. */}
              {resultCount !== null && pinScope && !noPins && <span>{t("missions.fleet.pinnedOnly")} · </span>}
              {resultCount !== null && (showLoading || filter !== "all") && (
                <span className="mission-list-result-count">{t(filterLabelKey(filter))} · </span>
              )}
              {resultCount !== null && needle && (
                <span className="mission-list-result-count">{query.trim()} · </span>
              )}
              {showEmptyList && t("missions.list.empty")}
              {showEmptyList && showKeyboardHint && ` · ${t("missions.list.emptyKeyboardHint")}`}
              {showEmptyList && reason && ` · ${reason}`}
              {resultCount === null ? null : resultCount === 0
                ? t(noMatchKey)
                : firstBatch
                  ? t("missions.list.loadingMore", { count: resultCount, shown: previewSize })
                  : t("missions.list.resultCount", { count: resultCount })}
              {fleet && resultCount === 0 && !noPins && !retryCliFirst && ` · ${t("missions.fleet.resetHint")}`}
            </span>
          )}
        </p>
        <div className={showPending ? "fleet-control-result" : "mission-list-result-count"} aria-live="polite">
          {pendingRows.map(({ id, title, action, location, retrying }) => {
            const visibleRetry = fleet && retrying && !disconnected;
            const message = disconnected || visibleRetry
              ? t(disconnected ? "missions.control.resultUnconfirmed" : "missions.fleet.controlRetryPending", {
                action: t(action === "unarchive" ? "missions.list.unarchive" : `missions.control.${action}`),
              }) : t(`missions.control.${action}Pending`);
            return <div key={id} aria-atomic="true" data-fleet-retrying={visibleRetry ? id : undefined}
              className={showPending && !disconnected && !retrying ? "mission-list-result-count" : undefined}>
              <bdi>{title}</bdi> · <bdi>{location}</bdi> · {message}
            </div>;
          })}
        </div>
        {showReset && (
          <button type="button" className="mission-list-reset" onClick={() => {
            resetFilters();
            searchRef.current?.focus();
          }}>{t(emptyArchive ? "missions.list.backToAll" : restoreArchived ? "missions.list.showArchived" : "missions.list.resetFilters")}</button>
        )}
        {!showManagement && controlSummary}
        {fleet && showEmptyList && body}
        {fleet && showEmptyList && <FleetCliLaunch empty />}
        {fleet && (
          <MissionDashboard missions={fleetMissions} listedMissions={listedMissions} cliByBinding={cliByBinding}
            countUnknown={count === null || (!!pinScope && pinCountUnknown)}
            continuation={inspected && !inspected.archived_at && isFinishedMissionState(inspected.state) &&
              activeReady && entry.enabled && !entry.hidden
              ? <FleetContinuation key={inspected.id} mission={inspected} create={createFromFleet} targetsCurrent={targetsCurrent} />
              : undefined}
            groups={groups} groupNames={groupNames} roomSearch={roomSearch} roomRosterOrder={roomRosterOrder} onOpen={openMission}
            onDecision={openDashboardDecision}
            onRepair={openDashboardTask}
            onModelChoice={openDashboardModel} onResult={openDashboardResult}
            view={view} onViewChange={changeView} detailId={detailId} inspectorOnly={compactFleet && manage}
            initialDraft={fleetDraft?.dashboard} readDashboard={readDashboard} pendingInspectionId={inspectedId}
            saveViewDraft={saveViewDraft} cancelCardStep={cancelCardStep}
            onSelectionModeChange={compactFleet ? undefined : setSelectingCards}
            pins={pins} onPinsChange={changePins} targetsCurrent={targetsCurrent}
            getControlTargets={getControlTargets} controlNote={controlNote} onControl={controlPage} onControlChanged={onControlChanged} disabled={fleetControlDisabled}
            selected={inspected} onSelect={inspect} onOffice={showOffice} refreshKey={fleetRefreshKey}
            filtered={filter !== "all" || !!needle || pinnedOnly} onCreate={entry.enabled && !entry.hidden ? createInGroup : undefined} />
        )}
        {fleet && !inspected && showManagement && pageMissions.length > 0 && <div className="mission-fleet-toolbar">
          <strong className="mission-group-details">{t("missions.groups.details")}</strong>
          {fleetMissions.length === 1 && <FleetOutputToggle />}
        </div>}
        {fleet && !inspected && showManagement && pageMissions.length > 0 && <div className="mission-list-filters">
          {(["pause", "resume"] as const).map(action => {
            const pending = controllingPage && pageControl?.action === action &&
              controllingPage.targets.every(target => pageMissions.some(m => m.id === target.id))
              ? controllingPage.targets : undefined;
            const { hasEligible, targets, description } = getControlTargets(pageMissions, action, pending);
            return hasEligible && (
              <FleetBatchButton key={action} targets={targets} onTargetsChanged={onControlChanged}
                data-fleet-page-control={action} data-testid={`fleet-${action}`}
                disabled={!targets.length || fleetControlDisabled}
                aria-description={description}
                // 응답이 빠르면 더블클릭의 둘째 누름 자리에 페이지 전체를 되돌리는 반대 조작이 있다.
                onClickCapture={ignoreSecondClick}
                onClick={event => {
                  const button = event.currentTarget;
                  if (!controlPage(targets, action)) return;
                  if (fleetPage !== visibleFleetPage) setFleetPage(visibleFleetPage);
                  if (document.activeElement === button) {
                    // 직접 요청한 경우에는 첫 카드 대신 처리 결과로 이동한다.
                    fleetFocus.current = null;
                    pageTrigger.current = button;
                  }
                }}>
                {t("missions.fleet.pageControl", { action: t(`missions.control.${action}`), count: targets.length })}
              </FleetBatchButton>
            );
          })}
        </div>}
        {showManagement && controlSummary}
        {loginHelp && <p id={`${groupId}-login-help`} className="mission-error-login">{loginHelp}</p>}
        {errors.map(({ mission, action, error, retryGroup, peers, position }, index) => {
          const { id } = mission;
          const rowId = errorId(index);
          const next = canCycleKind(peers) ? peers[(position + 1) % peers.length] : undefined;
          const keys = next === undefined ? errorRowKeys : `${errorRowKeys} ArrowLeft ArrowRight`;
          const description = `${rowId}-path ${rowId}-message` + (error.action === "login" ? ` ${groupId}-login-help` : "");
          const context = [mission.title || fallbackTitle, id, t(`missions.control.${action}`)].join(" · ");
          return <div key={id} id={rowId} data-fleet-error-index={index} role="alert" className="fleet-control-error"
            onKeyDown={next === undefined ? undefined : event => {
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              focusError(event.key === "ArrowLeft" ? peers[(position + peers.length - 1) % peers.length] : next);
            }}>
            <div>
              <strong id={rowId + "-title"}><bdi>{mission.title || fallbackTitle}</bdi> · {t(`missions.control.${action}`)}</strong>
              <small id={rowId + "-location"} className="muted"><bdi id={rowId + "-path"}>{mission.repository_path}</bdi> · <bdi>{id}</bdi></small>
              <span id={rowId + "-message"}>{error.message}</span>
            </div>
            {(error.action === "retry" || error.action === "login") && <FleetControlButton action={action} targets={[mission]}
              onTargetsChanged={onControlChanged} data-fleet-retry disabled={fleetControlDisabled}
              aria-keyshortcuts={keys}
              aria-describedby={description}
              aria-label={`${t("missions.error.action.retry")} · ${context}`}
              aria-description={error.action === "login" ? `${mission.repository_path} · ${loginHelp}` : mission.repository_path}
              onSend={(_, button) => {
                if (!checkControlTargets([mission])) return false;
                const dialog = button.closest(".mission-list-dialog");
                // 상세를 열면 페이지 관리 카드가 숨겨진다. 다른 작업의 상세로는 이동하지 않는다.
                const panel = inspected?.id === id ? dialog?.querySelector<HTMLElement>(".fleet-inspector") : null;
                (panel ?? managementCard(dialog, id) ?? dashboardButton(dialog, id) ?? searchRef.current)?.focus();
                void controlRow(mission, action, { retryGroup, individualRetry: true });
                return true;
              }}>{t("missions.error.action.retry")}</FleetControlButton>}
            <button type="button" data-fleet-inspect-error={id} aria-expanded={inspected?.id === id}
              aria-keyshortcuts={keys} aria-describedby={description}
              aria-controls={inspected?.id === id ? detailId : undefined}
              aria-label={`${t("missions.fleet.inspect")} · ${context}`} aria-description={mission.repository_path}
              onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
              onClick={event => inspect(id, event.currentTarget)}>{t("missions.fleet.inspect")}</button>
            {next !== undefined && <NextErrorOfKind sourceId={id} destination={errors[next].mission}
              targetId={errorId(next)} keys={keys} hintId={groupId + "-kind-keys"} onMove={() => focusError(next)} />}
          </div>;
        })}
        {(!fleet || !showEmptyList) && body}
        {firstBatch && (
          // 전체 행이 준비되기 전에도 휠 이동이 첫 화면 끝에서 잘리지 않도록 한다.
          // missionList.css의 기본 행 45px + 테두리 2px + 간격 4px.
          <div aria-hidden="true" style={{ height: (count - previewSize) * 51 }}>
            <span className="muted" style={{ position: "sticky", top: 0 }}>{t("missions.list.loading")}</span>
          </div>
        )}
      </div>
      {onClose && <div className="modal-actions">
        {/* 마지막 행이 빠져 목록이 짧아지면 이 단추가 그 자리로 올라온다. 더블클릭의 둘째 누름이 목록을 닫지 않게 한다. */}
        <button type="button" onClickCapture={ignoreSecondClick} onClick={onClose}>
          {t("missions.common.close")}
        </button>
      </div>}
    </div>
  );
}

const MissionRows = memo(function MissionRows({ rows, matches, largeList }: {
  rows: ListRow[]; visible: boolean; matches: Mission[] | null; largeList: boolean;
}): JSX.Element {
  const Block = largeList ? "div" : "ul";
  const partialLists = useRef(new WeakMap<HTMLElement, {
    rows: ListRow[]; hidden: Set<HTMLElement>; cachedRows?: Map<Mission, HTMLElement>;
  }>());
  const restoreRows = useCallback((list: HTMLElement | null) => {
    if (!list) return;
    const hidden = partialLists.current.get(list)?.hidden;
    if (!hidden) return;
    for (const item of hidden) item.hidden = false;
    partialLists.current.delete(list);
  }, []);
  // 큰 묶음의 역순 정렬에서 React가 행마다 다음 삽입 위치를 다시 찾지 않도록
  // 자식 키 순서는 유지하고, 실제 탐색 순서는 커밋 시 한 번에 맞춘다.
  const mounted = useRef<{ rows: ListRow[]; children: Map<string, JSX.Element> } | null>(null);
  useLayoutEffect(() => {
    if (!largeList || !rows.length) mounted.current = null;
  }, [largeList, rows]);
  // 검색어만 바뀌면 전체 표시·숨김 묶음은 그대로 쓰고 일부만 일치하는 묶음만 다시 그린다.
  const blocks = useMemo(() => {
    const result = [];
    const retain = rows.length > RETAIN_ROWS_ABOVE;
    // 대량 목록은 첫 묶음부터 같은 컨테이너를 유지해 정렬 시 키가 같은 행을 다시 만들지 않는다.
    const size = largeList ? Math.max(1, rows.length) : retain ? ROW_BLOCK_SIZE : RETAIN_ROWS_ABOVE;
    for (let i = 0; i < rows.length; i += size) {
      const block = rows.slice(i, i + size);
      const previous = largeList ? mounted.current : null;
      const stable = largeList && (rows.length > 1000 || previous) ? new Map(previous?.children) : null;
      if (stable) {
        const ids = new Set(block.map(row => row.mission.id));
        for (const id of stable.keys()) if (!ids.has(id)) stable.delete(id);
        for (const row of block) stable.set(row.mission.id, row.element);
      }
      const children = stable ? [...stable.values()] : block.map(row => row.element);
      const orderRows = (list: HTMLElement | null) => {
        if (!list || !stable || mounted.current?.rows === rows) return;
        mounted.current = { rows, children: stable };
        if (!previous || previous.rows.every((row, index) => row.mission.id === rows[index]?.mission.id)) return;
        const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
          ? document.activeElement : null;
        const dialog = focused?.closest<HTMLElement>('.mission-fleet-page, [role="dialog"]');
        const offset = dialog?.scrollTop;
        const nodes = new Map(Array.from(list.children, item => [item.getAttribute("data-mission-id"), item]));
        let next = list.firstElementChild;
        for (const { mission } of rows) {
          const item = nodes.get(mission.id)!;
          if (item === next) next = item.nextElementSibling;
          else list.insertBefore(item, next);
        }
        if (focused && document.activeElement === document.body) focused.focus({ preventScroll: true });
        if (dialog && offset !== undefined) dialog.scrollTop = offset;
      };
      const showAll = (list: HTMLElement | null) => {
        orderRows(list);
        restoreRows(list);
      };
      result.push({
        key: i,
        children,
        rows: block,
        orderRows,
        full: <Block role="presentation" key={i} ref={showAll} className="mission-list-rows">{children}</Block>,
        hidden: retain ? <Block role="presentation" key={i} ref={orderRows} className="mission-list-rows" hidden>{children}</Block> : null,
      });
    }
    return result;
  }, [rows, restoreRows, largeList, Block]);
  // 숨긴 그룹의 행은 검색할 때마다 표시 여부를 바꾸지 않는다.
  const selected = matches ? new Set(matches) : null;
  return <>{blocks.map(block => {
    if (!selected) return block.full;
    if (!selected.size) return block.hidden;
    // 전체 일치는 matches가 null이다. 한 묶음의 행을 유지하면 showMatches에서만 검사한다.
    if (!block.hidden || blocks.length > 1) {
      const visible = block.rows.filter(row => selected.has(row.mission));
      if (!visible.length) return block.hidden;
      if (visible.length === block.rows.length) return block.full;
      if (!block.hidden) return <Block role="presentation" key={block.key} ref={restoreRows} className="mission-list-rows partial">{visible.map(row => row.element)}</Block>;
    }
    // 부분 일치가 이어질 때는 표시 여부가 바뀐 행만 갱신한다.
    const showMatches = (list: HTMLElement | null) => {
      if (!list) return;
      block.orderRows(list);
      const previous = partialLists.current.get(list);
      // 작은 결과 안에서 검색어를 바꾸거나 지울 때도 처음 찾은 행만 갱신한다.
      const cachedRows = previous?.cachedRows;
      if (previous?.rows === block.rows && cachedRows && selected.size <= cachedRows.size && matches?.every(m => cachedRows.has(m))) {
        for (const [mission, item] of cachedRows) {
          const hide = !selected.has(mission);
          if (previous.hidden.has(item) === hide) continue;
          item.hidden = hide;
          if (hide) previous.hidden.add(item);
          else previous.hidden.delete(item);
        }
        return;
      }
      // 정렬로 위치가 바뀌어도 같은 DOM 행의 숨김 상태는 유지된다.
      const hidden = new Set<HTMLElement>();
      const visible = largeList && selected.size <= RETAIN_ROWS_ABOVE ? new Map<Mission, HTMLElement>() : undefined;
      block.rows.forEach((row, index) => {
        const item = list.children[index] as HTMLElement;
        const hide = !selected.has(row.mission);
        if (hide) hidden.add(item);
        else visible?.set(row.mission, item);
        if ((previous?.hidden.has(item) ?? false) !== hide) item.hidden = hide;
      });
      partialLists.current.set(list, { rows: block.rows, hidden, cachedRows: visible });
    };
    return <Block role="presentation" key={block.key} ref={showMatches} className="mission-list-rows partial">{block.children}</Block>;
  })}</>;
}, (prev, next) => prev.rows === next.rows && prev.largeList === next.largeList &&
  // 숨긴 그룹은 기존 검색 상태를 유지하고 다시 보일 때 최신 결과와 비교한다.
  (!next.visible || prev.matches === next.matches ||
    // 다른 그룹만 달라진 검색은 이 그룹의 DOM을 다시 순회하지 않는다.
    (prev.matches !== null && next.matches !== null && prev.matches.length === next.matches.length &&
      prev.matches.every((mission, index) => mission === next.matches![index]))));

const MissionListRow = memo(function MissionListRow(props: {
  t: ReturnType<typeof useI18n>["t"];
  mission: Mission;
  cliByBinding: ReadonlyMap<string, string> | null;
  group: MissionListGroup;
  dayStart: number;
  tabOpen: boolean;
  busy: boolean;
  queued?: PageControl["action"];
  error: MissionUiError | null;
  onOpen: (mission: Mission) => void;
  onControl: (mission: Mission, action: RowAction, options?: RowControlOptions) => void;
  rowAction: RowAction | undefined;
  retryGroup?: symbol;
  onErrorAction: (mission: Mission) => void;
  /** 이 작업의 작업 공간 사용량(모르면 null). */
  workspaceEntry?: WorkspaceUsageEntry | null;
  onWorkspaceRefresh?: () => void;
}): JSX.Element {
  const { mission, group, t } = props;
  const primaryClis = primaryCliNames(mission, props.cliByBinding);
  const finished = isFinishedMissionState(mission.state);
  const toggle = (["pause", "resume"] as const).find(action => canControl(mission, action));
  const toggleLabel = props.queued
    ? t(props.queued === "pause" ? "missions.control.pauseQueued" : "missions.control.resumeQueued")
    : t(toggle === "pause" ? "missions.control.pause" : "missions.control.resume");
  const openButton = useRef<HTMLButtonElement>(null);
  const retry = () => {
    if (props.rowAction) props.onControl(mission, props.rowAction,
      props.rowAction === "unarchive" ? undefined : { focusTarget: openButton.current, retryGroup: props.retryGroup, individualRetry: true });
  };
  return (
    <>
      <div className="mission-list-row-main">
        <button type="button" ref={props.error ? openButton : null} className="mission-list-open" onClick={() => props.onOpen(mission)}
          aria-description={mission.repository_path}
          onKeyDown={event => {
            // 상태 변경 후 이 버튼으로 초점이 돌아와도 같은 Enter로 작업까지 열지 않는다.
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}>
          {/* 긴 제목은 한 줄에서 "…"로 잘린다 — 저장소처럼 마우스를 올리면 전체를 보인다. */}
          <span className="mission-list-title" title={mission.title || undefined}>{mission.title || t("missions.tabTitle")}</span>
          <span className="mission-list-meta">
            <span className="mission-list-repo" title={mission.repository_path}>
              {repositoryName(mission.repository_path)}
            </span>
            {mission.policy.full_access && <span className="mission-full-access">{t("missions.create.fullAccess")}</span>}
            {primaryClis && !isRunningMissionState(mission.state) && <span>{t("missions.list.primaryCli", { names: primaryClis })}</span>}
            <span className="mission-list-status">
              {t(missionStateLabelKey(mission.state))} · {t(phaseLabelKey(mission.phase))}
            </span>
            {isRunningMissionState(mission.state) && <MissionRunSummary mission={mission} />}
            {!finished && mission.open_decision_count > 0 ? (
              <span className="mission-list-decisions">
                {t("missions.list.decisions", { count: mission.open_decision_count })}
              </span>
            ) : null}
            {props.tabOpen ? <span className="mission-list-tab-open">{t("missions.list.tabOpen")}</span> : null}
            <span className="mission-list-updated" title={mission.updated_at}>
              {t("missions.list.updated", { time: formatMissionUpdatedAt(mission.updated_at, new Date(props.dayStart)) })}
            </span>
          </span>
        </button>
        {group !== "archived" && toggle ? (
          <button
            type="button"
            className="mission-list-toggle"
            data-testid="mission-list-toggle"
            aria-description={mission.repository_path}
            disabled={props.busy}
            // 응답이 빠르면 더블클릭의 둘째 누름 자리에 반대 조작이나 정렬로 옮겨 온 다른 작업의 단추가 있다.
            onClickCapture={ignoreSecondClick}
            aria-label={`${toggleLabel} · ${mission.title || t("missions.tabTitle")} · ${repositoryName(mission.repository_path)}`}
            onClick={event => {
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".mission-list-open")?.focus({ preventScroll: true });
              props.onControl(mission, toggle, props.rowAction === toggle && props.error
                ? { retryGroup: props.retryGroup, individualRetry: true } : undefined);
            }}
          >
            {toggleLabel}
          </button>
        ) : null}
        {group === "archived" ? (
          <button
            type="button"
            className="mission-list-unarchive"
            aria-description={mission.repository_path}
            aria-label={t("missions.list.unarchiveFor", { title: mission.title || t("missions.tabTitle"), repository: repositoryName(mission.repository_path) })}
            disabled={props.busy}
            // 둘째 누름 자리에는 목록에서 빠진 행 대신 다음 작업의 단추가 올라와 있다.
            onClickCapture={ignoreSecondClick}
            onClick={() => props.onControl(mission, "unarchive")}
            data-testid="mission-list-unarchive"
          >
            {t("missions.list.unarchive")}
          </button>
        ) : null}
      </div>
      {group === "finished" || group === "archived" ? (
        <WorkspaceCleanup
          missionId={mission.id}
          missionLabel={`${mission.title || t("missions.tabTitle")} · ${repositoryName(mission.repository_path)}`}
          entry={props.workspaceEntry ?? null}
          variant="row"
          onRefresh={props.onWorkspaceRefresh}
        />
      ) : null}
      {props.error ? (
        <MissionErrorNotice
          error={props.error}
          actionContext={`${mission.title || t("missions.tabTitle")} · ${mission.repository_path}`}
          retryDisabled={props.busy}
          onRetry={retry}
          showLoginRetry
          onAction={!props.busy && props.error.action === "resync" ? () => props.onErrorAction(mission) : undefined}
        />
      ) : null}
    </>
  );
});
