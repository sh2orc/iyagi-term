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
import type { Mission } from "../../generated/Mission";
import { t as translateCurrent, useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { useMissionConnection } from "./missionConnection";
import { focusedRepositoryHint, openMissionCreate } from "./entry";
import { missionListReturn, rememberMissionList, useMissionEntryState } from "./entryPoints";
import { MissionErrorNotice, missionError, type MissionTranslate, type MissionUiError } from "./errors";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames, runtimeNames } from "./labels";
import {
  isFinishedMissionState,
  fleetAttention,
  missionListGroup,
  repositoryName,
  type MissionListGroup,
} from "./missionStatus";
import { mutateWithResync } from "./mutation";
import { listAllMissions, openMissionTabAndSync, upsertMissionSummaries, useMissionStore } from "./store";
import { formatClock, newRequestId } from "./viewUtils";
import type { WorkspaceUsageEntry } from "../../generated/WorkspaceUsageEntry";
import { WorkspaceCleanup, useWorkspaceUsage } from "./WorkspaceCleanup";
import { formatStorageSize } from "./workspaceUsage";
import { FLEET_PAGE_SIZE, MissionFleet } from "./MissionFleet";
import { MissionMap } from "./MissionMap";
import { MissionBatch } from "./MissionBatch";
import { useMissionUiStore } from "./uiStore";
import "./missionList.css";

const SORT_OPTIONS = ["updated", "newest", "oldest", "title"] as const;
export type MissionSort = typeof SORT_OPTIONS[number];

const FLEET_STATES = ["running", "paused", "failed"] as const;
type FleetState = typeof FLEET_STATES[number];
export type MissionListFilter = "all" | MissionListGroup | FleetState | "attention";

function isFleetState(value: string): value is FleetState {
  return (FLEET_STATES as readonly string[]).includes(value);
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

type ListKind = "active" | "archived";
type RowAction = "unarchive" | "pause" | "resume";
function canToggle(mission: Mission, action: "pause" | "resume"): boolean {
  return mission.archived_at === null && mission.state === (action === "pause" ? "running" : "paused");
}

type RowState = { action: RowAction } & ({ busy: true; error?: never } | { busy?: never; error: MissionUiError });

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
// macOS가 만든 한글 폴더 이름은 자모가 풀린 NFD로 오기도 한다 — 입력기 검색어(NFC)와 같은 글자인데 찾지 못했다.
// 부분 검색어 끝의 Σ는 ς로, 제목 중간의 Σ는 σ로 소문자화되므로 같은 문자로 비교한다.
// 제목과 저장소 이름에서 화면에 한 칸으로 표시되는 공백은 검색어에서도 한 칸으로 비교한다.
const fold = (text: string): string =>
  text.normalize("NFC").toLowerCase().replace(/ς/g, "σ").replace(/[ \t\r\n]+/g, " ");

type SearchableMission = Pick<Mission, "title" | "repository_path"> & { id?: string };

function searchFields({ title, repository_path }: SearchableMission, fallbackTitle: string): string[] {
  // 저장소 이름은 전체 경로에 포함되므로 별도로 분리해 검색할 필요가 없다.
  return [fold(title || fallbackTitle), fold(repository_path)];
}

export function missionMatchesQuery(mission: SearchableMission, query: string): boolean {
  const needle = fold(query.trim());
  return !needle || mission.id?.toLowerCase() === needle ||
    searchFields(mission, translateCurrent("missions.tabTitle")).some(field => field.includes(needle));
}

function filterLabelKey(filter: MissionListFilter): string {
  if (filter === "attention") return "missions.fleet.attention";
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

export function MissionList({ onClose }: { onClose: () => void }): JSX.Element {
  const { t, language } = useI18n();
  const groupId = useId();
  const openMissionIds = useWorkbenchStore((s) =>
    s.tabs.flatMap((tab) => (tab.kind === "mission" ? [tab.missionId] : [])).join("\n"),
  );
  const entry = useMissionEntryState();
  const [initial] = useState(() => missionListReturn(useWorkbenchStore.getState()));
  const [projectId] = useState(loadedProjectId);
  const [filters] = useState(() => initial ?? readReloadFilters(projectId));
  const [fleetPage, setFleetPage] = useState(initial?.fleetPage);
  const fleet = fleetPage !== undefined;
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState<MissionListFilter>(filters?.filter ?? "all");
  const [sort, setSort] = useState<MissionSort>(filters?.sort ?? "updated");
  const [query, setQuery] = useState(filters?.query ?? "");
  const updateSearch = (value: string) => {
    setQuery(value);
    if (fleet) setFleetPage(0);
  };
  // Page changes only replace the six live cards. Keep the all-pages map stable.
  const currentPage = useRef(fleetPage);
  useLayoutEffect(() => { currentPage.current = fleetPage; }, [fleetPage]);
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
  const [lists, setLists] = useState<Record<ListKind, Mission[] | null>>({ active: null, archived: null });
  // 첫 목록을 받기 전에는 요약 저장만으로 로딩 화면을 다시 그리지 않는다.
  const storeMissions = useMissionStore(s => lists.active || lists.archived ? s.missions : null);
  const [loading, setLoading] = useState<Record<ListKind, boolean>>({ active: false, archived: false });
  type LoadError = (translate: MissionTranslate) => MissionUiError;
  const [loadErrors, setLoadErrors] = useState<Record<ListKind, LoadError | null>>({ active: null, archived: null });
  const [rowStates, setRowStates] = useState(new Map<string, RowState>());
  const setRowState = useCallback((id: string, state: RowState | null) => {
    setRowStates(current => {
      const next = new Map(current);
      if (state) next.set(id, state);
      else next.delete(id);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    for (const [id, state] of rowStates) {
      const mission = storeMissions?.[id];
      if (!state.error || !mission) continue;
      if (state.action === "unarchive" ? mission.archived_at === null : !canToggle(mission, state.action)) {
        setRowState(id, null);
      }
    }
  }, [rowStates, storeMissions, setRowState]);
  const [tabLimit, setTabLimit] = useState(false);
  const mounted = useRef(true);
  const requestSeq = useRef<Record<ListKind, number>>({ active: 0, archived: 0 });
  const missionClient = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const listInFlight = useRef<Record<ListKind, typeof missionClient>>({ active: null, archived: null });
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
      const seq = ++requestSeq.current[which];
      const client = getMissionClient();
      const current = () => mounted.current && requestSeq.current[which] === seq && getMissionClient() === client;
      const setError = (error: LoadError | null) => setLoadErrors(previous => ({ ...previous, [which]: error }));
      // 재접속으로 이전 요청을 대체하면 최신 조회만 재시도를 막는다.
      listInFlight.current[which] = client;
      if (!client) {
        if (current()) {
          setError(t => ({ code: null, reasonCode: null, message: t("missions.sync.noClient"), detail: null, action: null }));
          setLoading((previous) => ({ ...previous, [which]: false }));
        }
        return;
      }
      setLoading((previous) => ({ ...previous, [which]: true }));
      setError(null);
      try {
        const items = await listAllMissions(client, which === "archived");
        if (!current()) return;
        upsertMissionSummaries(items);
        setLists((previous) => ({ ...previous, [which]: items }));
        // 목록 갱신에 실패하면 기존 관제 카드의 실행 집계와 출력 위치를 유지한다.
        if (refreshFleet) setRefresh(value => value + 1);
      } catch (cause) {
        if (current()) setError(t => missionError(t, cause));
      } finally {
        if (current()) {
          listInFlight.current[which] = null;
          setLoading((previous) => ({ ...previous, [which]: false }));
        }
      }
    },
    [],
  );

  const { status, reconnects } = useMissionConnection();
  const loadedConnection = useRef<number | null>(null);
  useEffect(() => {
    mounted.current = true;
    // 같은 연결에서 이미 시작한 재시도와 StrictMode의 중복 조회만 합친다.
    const reload = (which: ListKind) => {
      if (loadedConnection.current !== reconnects || !missionClient || listInFlight.current[which] !== missionClient) {
        void load(which);
      }
    };
    reload("active");
    if (requestSeq.current.archived > 0) reload("archived");
    loadedConnection.current = reconnects;
    return () => {
      mounted.current = false;
    };
  }, [load, reconnects, missionClient]);

  // 보관됨은 고를 때만 읽는다(평소 목록을 가볍게).
  useEffect(() => {
    if (filter === "archived" && lists.archived === null && !loading.archived && !loadErrors.archived) {
      void load("archived");
    }
  }, [filter, lists.archived, loading.archived, loadErrors.archived, load]);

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
  // 목록을 연 뒤 시작한 새 작업은 기존 행에 요약을 덮어쓰는 것만으로는 나타나지 않는다.
  // 알림이 합쳐져 실행 중 상태를 건너뛸 수 있다. 새 상태가 보이면 서버 목록으로 확인한다.
  const previousMissions = useRef(useMissionStore.getState().missions);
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

  // 목록에는 연결 ID만 있다. 행마다 스냅샷을 읽지 않고 기본 연결 이름을 함께 조회한다.
  const batchDrafts = useMemo(() => fleet ? sortedRows
    .filter(row => row.group !== "archived" && row.mission.state === "draft")
    .map(row => row.mission) : [], [fleet, sortedRows]);
  const needsBindings = useMemo(() => sortedRows.some(({ mission }) => mission.role_bindings.length > 0), [sortedRows]);
  const [cliByBinding, setCliByBinding] = useState<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    const client = getMissionClient();
    setCliByBinding(null);
    if (!needsBindings || !client) return;
    let current = true;
    void client.bindingList().then(({ bindings }) => {
      if (current) setCliByBinding(new Map(bindings.map(b => [b.id, runtimeNames[b.runtime]])));
    }).catch(() => { /* 연결 조회 실패로 목록 탐색을 막지 않는다. */ });
    return () => { current = false; };
  }, [needsBindings, reconnects, refresh]);

  const needle = fold(query.trim());
  // 전체 ID 일치는 제목·경로의 부분 검색과 달리 직전 결과를 좁히거나 넓힐 수 없다.
  const exactMission = listedMissions.get(needle);
  type SearchResult = { needle: string; matches: SearchRow[] };
  const lastSearch = useRef<(SearchResult & { source: SearchRow[]; prior?: SearchResult }) | null>(null);
  const filteredRows = useMemo(() => {
    if (!needle) return sortedRows;
    if (exactMission) return [rowsByMission.get(exactMission)!];
    // 같은 목록에서 새 검색어가 이전 검색어를 포함하면 직전 결과만 검사한다.
    const previous = lastSearch.current?.source === sortedRows ? lastSearch.current : null;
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
      if (row.lastNeedle === needle) return row.matched;
      const fields = row.fields ??= searchFields(row.mission, fallbackTitle);
      row.matched = fields.some(field => field.includes(needle));
      row.lastNeedle = needle;
      return row.matched;
    });
    if (found.length === candidates.length) return candidates;
    if (retained && found.length === retained.length) return retained;
    return found;
  }, [sortedRows, needle, fallbackTitle, exactMission, rowsByMission]);
  useLayoutEffect(() => {
    if (lastSearch.current?.source !== sortedRows) lastSearch.current = null;
    const previous = lastSearch.current;
    if (!needle || exactMission || previous?.needle === needle) return;
    // 오타를 지우면 바로 전 결과로 돌아간다. 이전 이력은 연결하지 않고 두 결과만 보관한다.
    lastSearch.current = {
      source: sortedRows, needle, matches: filteredRows,
      prior: previous ? { needle: previous.needle, matches: previous.matches } : undefined,
    };
  }, [sortedRows, needle, filteredRows, exactMission]);

  const grouped = useMemo(() => {
    const groups: Record<Exclude<MissionListFilter, "all">, Mission[]> = {
      attention: [],
      decision: [],
      acceptance: [],
      active: [],
      finished: [],
      archived: [],
      running: [],
      paused: [],
      failed: [],
    };
    for (const row of filteredRows) {
      groups[row.group].push(row.mission);
      if (fleet && fleetAttention(row.mission, row.group)) groups.attention.push(row.mission);
      // 결정·확정 대기와 실행 상태는 겹칠 수 있어 상태별 집계는 전체 건수에 더하지 않는다.
      if (fleet && row.group !== "archived" && isFleetState(row.mission.state)) {
        groups[row.mission.state].push(row.mission);
      }
    }
    return groups;
  }, [filteredRows, fleet]);
  // 전체로 돌아올 때도 다른 상태 필터처럼 같은 결과 배열을 재사용한다.
  const allFleetMissions = useMemo(() => {
    let rows: Mission[] | undefined;
    return () => rows ??= ALL_GROUPS.flatMap(group => grouped[group]);
  }, [grouped]);
  const fleetMissions = !fleet ? [] : filter === "all" ? allFleetMissions() : grouped[filter];

  // 실시간 갱신으로 카드가 사라지면 같은 위치에서, 페이지 버튼을 잃으면 첫 카드에서 이어 간다.
  const fleetFocus = useRef<{ button: HTMLButtonElement; index: number } | null>(null);
  useLayoutEffect(() => {
    const previous = fleetFocus.current;
    if (!previous || !fleet) return;
    const dialog = searchRef.current?.closest(".mission-list-dialog");
    if (!dialog) return;
    const cards = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open"));
    const { button } = previous;
    if (document.activeElement === button && !button.disabled) {
      previous.index = Math.max(0, cards.indexOf(button));
      return;
    }
    fleetFocus.current = null;
    if (button.isConnected && !button.disabled) return;
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    const target = cards.find(card => card.dataset.missionId === button.dataset.missionId)
      ?? cards[Math.min(previous.index, cards.length - 1)]
      ?? dialog.querySelector<HTMLButtonElement>('.mission-list-filter[aria-pressed="true"]');
    target?.focus();
  }, [grouped, fleet, refresh, reconnects]);

  const openMission = useCallback((mission: Mission): void => {
    const fleetPage = currentPage.current;
    const source = useWorkbenchStore.getState().activeTabId;
    const scrollTop = searchRef.current?.closest('[role="dialog"]')?.scrollTop;
    const tabId = openMissionTabAndSync(mission.id, mission.title);
    if (tabId === null) {
      // store가 띄운 상한 토스트 대신 이 대화상자 안에서 안내한다.
      const store = useWorkbenchStore.getState();
      if (store.toast === t("missions.tabLimit", { count: MAX_MISSION_TABS })) store.setToast(null);
      setTabLimit(true);
      return;
    }
    if (fleetPage !== undefined) {
      // 확정 대기 미션도 첫 진입 시 결과 화면으로 전환되지 않게 명시적인 선택을 기록한다.
      useMissionUiStore.getState().patchUi(mission.id, {
        rightPane: "board", sheetOpen: false, observedPhase: mission.phase,
      });
    }
    const { query, filter, sort } = criteria.current;
    const workbench = useWorkbenchStore.getState();
    if (workbench.missionCreate) workbench.closeMissionCreate();
    rememberMissionList(tabId, source, query, filter, fleetPage, sort, scrollTop);
    onClose();
  }, [onClose, t]);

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

  const inFlight = useRef(new Set<string>());
  const controlRow = useCallback(async (mission: Mission, action: RowAction, retryTarget?: HTMLButtonElement | null, batch = false): Promise<boolean> => {
    if (inFlight.current.has(mission.id)) return false;
    const client = getMissionClient();
    if (!client) {
      setRowState(mission.id, {
        action, error: { code: null, reasonCode: null, message: t("missions.sync.noClient"), detail: null, action: null },
      });
      return false;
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
    inFlight.current.add(mission.id);
    setRowState(mission.id, { action, busy: true });
    try {
      await mutateWithResync(mission.id, (latest) =>
        (action === "unarchive"
          ? latest.archived_at !== null
          : canToggle(latest, action))
          ? client.missionControl({
              request_id: newRequestId(),
              mission_id: latest.id,
              expected_revision: latest.revision,
              action,
            })
          : null,
      );
      if (!mounted.current) return true;
      if (action === "unarchive") await Promise.all([load("active"), load("archived")]);
      else if (!batch) await load("active");
      if (mounted.current) setRowState(mission.id, null);
      return true;
    } catch (cause) {
      if (mounted.current) setRowState(mission.id, { action, error: missionError(t, cause) });
      return false;
    } finally {
      inFlight.current.delete(mission.id);
    }
  }, [load, setRowState, t, archivedRows]);

  const [controllingPage, setControllingPage] = useState<{ action: "pause" | "resume"; targets: Mission[] } | null>(null);
  const [pageResult, setPageResult] = useState<{ action: "pause" | "resume"; succeeded: number; failed: number } | null>(null);
  const pageStart = (fleetPage ?? 0) * FLEET_PAGE_SIZE;
  const pageMissions = fleetMissions.slice(pageStart, pageStart + FLEET_PAGE_SIZE);
  const controlPage = async (targets: Mission[], action: "pause" | "resume") => {
    setControllingPage({ action, targets });
    setPageResult(null);
    try {
      // 클릭 시점의 카드만 제어하고, 일부 실패해도 전체 목록은 한 번만 다시 읽는다.
      const results = await Promise.all(targets.map(mission => controlRow(mission, action, null, true)));
      if (!mounted.current) return;
      const succeeded = results.filter(Boolean).length;
      setPageResult({ action, succeeded, failed: results.length - succeeded });
      await load("active");
    } finally {
      if (mounted.current) setControllingPage(null);
    }
  };

  const onRowErrorAction = useCallback((mission: Mission): void => {
    setRowState(mission.id, null);
    void Promise.all([load("active"), load("archived")]);
  }, [load, setRowState]);

  const createInGroup = useCallback((groupId?: string, path?: string) => {
    openMissionCreate(path ?? focusedRepositoryHint(useWorkbenchStore.getState()), { groupId: groupId ?? "" });
  }, []);

  const newMission = (): void => {
    // 새 대화상자가 이 목록을 대신한다(modal은 하나).
    openMissionCreate(focusedRepositoryHint(useWorkbenchStore.getState()));
  };

  const allCount = ALL_GROUPS.reduce((sum, group) => sum + grouped[group].length, 0);
  const reason = entry.availability === "preview" ? t("missions.list.daemonUnavailable")
    : entry.reasonKey ? t(entry.reasonKey) : undefined;
  // 빈 목록으로 전환되면 같은 동작의 버튼이 헤더에서 본문으로 옮겨진다.
  const createButton = useRef<HTMLButtonElement | null>(null);
  const restoreCreateFocus = useRef(false);
  const trackCreateButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) restoreCreateFocus.current = document.activeElement === createButton.current;
    createButton.current = button;
  }, []);
  useLayoutEffect(() => {
    if (restoreCreateFocus.current && document.activeElement === document.body) createButton.current?.focus();
    restoreCreateFocus.current = false;
  });
  const newMissionButton = (descriptionId?: string) => entry.hidden ? null : (
    <button
      ref={trackCreateButton}
      type="button"
      className="primary"
      disabled={!entry.enabled}
      aria-describedby={descriptionId}
      title={entry.enabled ? t("missions.newMission.hint") : reason}
      onClick={newMission}
      data-testid="mission-list-new"
    >
      {t("missions.newMission")}
    </button>
  );

  const countFor = (candidate: MissionListFilter): number | null => {
    const kind = candidate === "archived" ? "archived" : "active";
    if (lists[kind] === null) return null;
    const count = candidate === "all" ? allCount : grouped[candidate].length;
    // 갱신 중이거나 실패하면 기존 행은 유지하되 이전의 0건을 현재 결과로 안내하지 않는다.
    return count === 0 && (loading[kind] || loadErrors[kind]) ? null : count;
  };

  // 수천 행을 한꺼번에 준비하는 동안에도 첫 스크롤에 실제 행이 보이도록 한다.
  const [stage, setStage] = useState<"initial" | "scroll" | "middle" | "all">("initial");
  const count = countFor(filter);
  // 마지막 페이지가 사라지면 화면에 보이는 페이지를 복귀 위치로도 유지한다.
  useLayoutEffect(() => {
    if (fleetPage === undefined || count === null) return;
    const lastPage = Math.max(0, Math.ceil(count / FLEET_PAGE_SIZE) - 1);
    if (fleetPage > lastPage) setFleetPage(lastPage);
  }, [count, fleetPage]);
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
  const pendingScroll = useRef(initial?.scrollTop);
  useLayoutEffect(() => {
    if (!initial || !pendingScroll.current) return;
    if (fleetPage !== initial.fleetPage || query !== initial.query || filter !== initial.filter || sort !== initial.sort) {
      pendingScroll.current = undefined;
      return;
    }
    // 전체 행이 준비된 뒤 한 번만 복원한다. 기다리는 동안 직접 스크롤했다면 그대로 둔다.
    if (count === null || firstBatch) return;
    const dialog = searchRef.current?.closest('[role="dialog"]');
    if (count && dialog?.scrollTop === 0) dialog.scrollTop = pendingScroll.current;
    pendingScroll.current = undefined;
  }, [initial, fleetPage, query, filter, sort, count, firstBatch]);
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
  const displayRows = fleet || filter === "attention" || isFleetState(filter) ? [] : staging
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
    state?: RowState; entry?: WorkspaceUsageEntry; tabOpen: boolean; row: ListRow;
  }>(), [Row, cliByBinding, t, dayStart, openMission, controlRow, onRowErrorAction, workspace.refresh]);
  const rowGroups = useMemo(() => {
    const groups: Record<MissionListGroup, ListRow[]> = {
      decision: [], acceptance: [], active: [], finished: [], archived: [],
    };
    for (const { mission, group } of displayRows) {
      const state = rowStates.get(mission.id);
      const entry = group === "finished" || group === "archived" ? usageById.get(mission.id) : undefined;
      const tabOpen = openIds.has(mission.id);
      const cached = rowCache.get(mission);
      if (cached && cached.state === state && cached.entry === entry && cached.tabOpen === tabOpen) {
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
            busy={state?.busy ?? false}
            error={state?.error ?? null}
            onOpen={openMission}
            onControl={controlRow}
            rowAction={state?.action}
            onErrorAction={onRowErrorAction}
            workspaceEntry={entry}
            onWorkspaceRefresh={workspace.refresh}
          />
        </Row>
      );
      const row = { mission, element };
      rowCache.set(mission, { state, entry, tabOpen, row });
      groups[group].push(row);
    }
    return groups;
  }, [displayRows, Row, rowCache, t, dayStart, openIds, rowStates, openMission, controlRow, onRowErrorAction, usageById, workspace.refresh]);

  const showEmptyList = filter === "all" && !query.trim() && count === 0;
  const resultCount = showEmptyList ? null : count;
  const focusedResult = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // 실시간 갱신이나 자동 재접속으로 초점이 있던 행·버튼·오류 안내가 사라지면 검색창으로 돌아간다.
    const previous = focusedResult.current;
    if (!previous || (previous.isConnected && !previous.closest("[hidden]"))) return;
    focusedResult.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous) return;
    // 결과 수가 같아도 상태 그룹이 바뀌면 같은 작업의 열기 버튼이 다시 만들어진다.
    const id = previous.closest<HTMLElement>(".mission-list-row")?.dataset.missionId;
    if (id) {
      const rows = searchRef.current?.closest(".mission-list-dialog")?.querySelectorAll<HTMLElement>(".mission-list-row");
      const row = Array.from(rows ?? []).find(row => row.dataset.missionId === id && !row.closest("[hidden]"));
      const open = row?.querySelector<HTMLButtonElement>(".mission-list-open");
      if (open) return open.focus();
    }
    searchRef.current?.focus();
  }, [resultCount, loadErrors, sortedRows]);
  const noArchiveResults = filter === "archived" && resultCount === 0;
  const searchedEmptyList = filter === "all" && resultCount === 0 && !sortedRows.some(row => row.group !== "archived");
  // 전체에는 보관된 작업이 없으므로 검색어만 지우면 복구되는 경우 보관됨을 유지한다.
  const restoreArchived = noArchiveResults && sortedRows.some(row => row.group === "archived");
  const emptyArchive = noArchiveResults && !restoreArchived;
  let body: JSX.Element | JSX.Element[] | null;
  if (showEmptyList) {
    body = (
      <div className="mission-list-empty" data-testid="mission-list-empty">
        <p className="mission-list-empty-title" aria-hidden="true">{t("missions.list.empty")}</p>
        <p className="muted" id="mission-list-create-hint">
          {reason ?? (fleet ? <>{t("missions.start.create")}<br />{t("missions.start.manage")}</> : t("missions.newMission.hint"))}
        </p>
        {newMissionButton("mission-list-create-hint")}
      </div>
    );
  } else if (fleetPage !== undefined) {
    body = resultCount ? <MissionFleet key={`${refresh}-${reconnects}`} page={fleetPage} onPage={setFleetPage} onOpen={openMission}
      cliByBinding={cliByBinding}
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
            aria-busy={firstBatch || loading[group === "archived" ? "archived" : "active"]}>
            <MissionRows rows={rows} visible={selected} matches={matches.length !== rows.length ? matches : null}
              largeList={largeList} />
          </div>
        </section>
      );
    });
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
    if (listInFlight.current[listKind]) return;
    // 연결 준비 전에는 재시도 버튼이 남는다. 조회 시작이나 로그인 안내 교체로 사라질 때만 초점을 옮긴다.
    if (document.activeElement?.matches(".mission-error-actions button") &&
      (getMissionClient() || loadError?.action === "login")) searchRef.current?.focus();
    await load(listKind, fleet);
  };
  const showLoading = loading[listKind];
  const fleetControlDisabled = !!controllingPage || showLoading || !!loadErrors.active || status === "disconnected";
  const staleHeadingId = loadError && resultCount ? "mission-list-stale" : undefined;
  const showKeyboardHint = (count !== null && count > 0) || (showEmptyList && entry.enabled && !entry.hidden);
  const searchDescription = showLoading || resultCount === 0 || (showEmptyList && !showKeyboardHint) ? "mission-list-status"
    : (filter !== "all" || needle) && showKeyboardHint ? "mission-list-status mission-list-keyboard-hint"
    : showKeyboardHint ? "mission-list-keyboard-hint" : undefined;
  // 연속 키 입력에서만 재사용하고 검색·필터 등으로 다시 렌더링하면 새로 조회한다.
  let navigationButtons: HTMLButtonElement[] | undefined;

  return (
    <div
      className="mission-list-dialog"
      data-fleet={fleet || undefined}
      data-testid="mission-list"
      onFocusCapture={event => {
        const button = event.target;
        focusedResult.current = button.matches(
          ".mission-list-reset, .mission-list-row .mission-list-open, .mission-list-row .mission-list-toggle, .mission-list-dialog > .mission-error-actions button, .mission-list-dialog > .mission-error-notice *",
        ) ? button : null;
        fleetFocus.current = null;
        if (!fleet || !(button instanceof HTMLButtonElement)) return;
        if (button.matches(".mission-fleet-pages button")) fleetFocus.current = { button, index: 0 };
        else if (button.matches(".mission-fleet-grid .mission-list-open")) {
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
          if (!modified && event.target === searchRef.current && query) updateSearch("");
          else onClose();
          return;
        }
        const jump = event.key === "Home" || event.key === "End";
        if (!jump && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        if (modified) return;

        const targets = fleet && resultCount === 0 ? ".mission-list-reset"
          : ".mission-fleet-grid .mission-list-open, .mission-list-section:not([hidden]) .mission-list-rows:not([hidden]) .mission-list-row:not([hidden]) .mission-list-open, .mission-list-empty button:not([disabled])";
        if (event.target === searchRef.current) {
          if (jump) return;
          const first = event.currentTarget.querySelector<HTMLButtonElement>(targets);
          if (event.key === "ArrowDown" && first) {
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
          const page = Math.min(fleetPage, Math.ceil(resultCount / FLEET_PAGE_SIZE) - 1);
          const position = page * FLEET_PAGE_SIZE + index;
          const target = event.key === "Home" ? 0 : event.key === "End" ? resultCount - 1
            : position + (event.key === "ArrowDown" ? 1 : -1);
          if (target < 0) return searchRef.current?.focus();
          if (target >= resultCount) return;
          const nextPage = Math.floor(target / FLEET_PAGE_SIZE);
          if (nextPage !== page) {
            flushSync(() => setFleetPage(nextPage));
            navigationButtons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(targets));
          }
          navigationButtons[target % FLEET_PAGE_SIZE]?.focus();
          return;
        }
        if (jump) {
          buttons[event.key === "Home" ? 0 : buttons.length - 1].focus();
          return;
        }
        const next = event.key === "ArrowDown" ? buttons[index + 1] : buttons[index - 1] ?? searchRef.current;
        next?.focus();
      }}
    >
      <header className="mission-list-header">
        <div className="mission-list-heading">
          <h2 id="mission-list-title">{t(fleet ? "missions.fleet.title" : "missions.list.title")}</h2>
          {!fleet && workspace.usage ? (
            <span className="mission-list-workspace-total muted" data-testid="mission-list-workspace-total">
              {t("missions.workspaceCleanup.total", { size: formatStorageSize(workspace.usage.total_bytes) })}
            </span>
          ) : null}
        </div>
        <button type="button" data-testid="toggle-fleet" onClick={() => {
          // 검색창에 초점을 돌리기 전에 새 필터의 결과 안내를 반영한다.
          flushSync(() => {
            setFleetPage(fleet ? undefined : 0);
            if (filter === "archived" || filter === "attention" || isFleetState(filter)) setFilter("all");
            setTabLimit(false);
          });
          searchRef.current?.focus();
        }}>{t(fleet ? "missions.list.title" : "missions.fleet.title")}</button>
        {fleet ? <button type="button" aria-disabled={showLoading} onClick={async () => {
          if (showLoading || listInFlight.current.active) return;
          await load("active", true);
        }}>{t("missions.result.refresh")}</button> : showEmptyList ? null : newMissionButton()}
        <label className="mission-list-sort">
          {t("missions.list.sort.label")}
          <select value={sort} onChange={event => { setSort(event.currentTarget.value as MissionSort); if (fleet) setFleetPage(0); }}>
            {SORT_OPTIONS.map(option => (
              <option key={option} value={option}>{t(`missions.list.sort.${option}`)}</option>
            ))}
          </select>
        </label>
      </header>
      {fleet && status === "disconnected" && (
        <div role="alert" className="mission-list-decisions">{t("missions.fleet.disconnected")}</div>
      )}
      <input
        ref={searchRef}
        type="search"
        className="palette-input mission-list-search"
        autoFocus
        value={query}
        placeholder={t("missions.list.searchPlaceholder")}
        aria-label={t("missions.list.search")}
        aria-describedby={[staleHeadingId, searchDescription].filter(Boolean).join(" ") || undefined}
        onChange={(event) => updateSearch(event.target.value)}
        data-testid="mission-list-search"
      />
      {showKeyboardHint && (
        <small className="muted" id="mission-list-keyboard-hint">
          {showEmptyList ? t("missions.list.emptyKeyboardHint") : t("missions.list.keyboardHint")}
        </small>
      )}
      <div className="mission-list-filters" role="group" aria-label={t("missions.list.filterAria")}>
        {(fleet ? FLEET_FILTERS : MISSION_LIST_FILTERS).map((candidate) => {
          const count = countFor(candidate);
          const label = t(filterLabelKey(candidate));
          const attention = (candidate === "attention" || candidate === "decision" || candidate === "failed" || (fleet && candidate === "acceptance")) && (count ?? 0) > 0;
          return (
            <button
              key={candidate}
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
            >
              {label}
              {count !== null ? <span className="mission-list-count">{count}</span> : null}
            </button>
          );
        })}
      </div>
      {tabLimit ? (
        <div className="mission-list-limit" role="alert" data-testid="mission-list-tab-limit">
          {t("missions.list.tabLimit", { count: MAX_MISSION_TABS })}
        </div>
      ) : null}
      {loadError ? (
        <MissionErrorNotice
          key={listKind}
          headingId={staleHeadingId}
          heading={staleHeadingId ? t("missions.fleet.staleList") : undefined}
          error={loadError.action === "login" || loadError.action === "resync"
            ? loadError : { ...loadError, action: "retry" }}
          onRetry={retryLoad}
          onAction={loadError.action === "resync" ? retryLoad : undefined}
        />
      ) : null}
      {loadError?.action === "login" ? (
        <div className="mission-error-actions">
          <button type="button" data-action="retry" onClick={retryLoad}>
            {t("missions.error.action.retry")}
          </button>
        </div>
      ) : null}
      <div className="mission-list-body" data-preview={firstBatch || undefined}>
        {fleet && <MissionBatch drafts={batchDrafts} cliByBinding={cliByBinding}
          onOpen={openMission} focusSearch={() => searchRef.current?.focus()} />}
        <p id="mission-list-status" role="status" aria-atomic="true"
          className={showLoading ? "muted" : resultCount === 0 ? "muted mission-list-none" : "mission-list-result-count"}>
          {showLoading && (lists[listKind] === null
            ? <InitialListLoading key={listKind} />
            : t("missions.list.loading"))}
          {(!showLoading || resultCount !== null) && (
            <span className={showLoading ? "mission-list-result-count" : undefined}>
              {showLoading && " · "}
              {/* 결과 수가 같아도 필터나 검색어가 바뀌면 상태 영역을 갱신한다. */}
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
                ? t(searchedEmptyList ? "missions.list.empty" : emptyArchive ? "missions.list.emptyArchive"
                  : restoreArchived ? "missions.list.noArchivedMatch" : "missions.list.noMatch")
                : firstBatch
                  ? t("missions.list.loadingMore", { count: resultCount, shown: previewSize })
                  : t("missions.list.resultCount", { count: resultCount })}
              {fleet && resultCount === 0 && ` · ${t("missions.fleet.resetHint")}`}
            </span>
          )}
        </p>
        <div className="mission-list-result-count" aria-live="polite">
          {Array.from(rowStates, ([id, state]) => {
            const mission = state.busy && listedMissions.get(id);
            if (!mission) return null;
            const pending = state.action === "pause" ? t("missions.control.pausePending")
              : state.action === "resume" ? t("missions.control.resumePending") : t("missions.control.unarchivePending");
            const title = mission.title || fallbackTitle;
            const repo = repositoryName(mission.repository_path);
            // 진행 공지에는 버튼의 저장소 경로 설명이 함께 읽히지 않는다.
            const ambiguous = sortedRows.some(({ mission: other }) =>
              other.repository_path !== mission.repository_path && (other.title || fallbackTitle) === title
              && repositoryName(other.repository_path) === repo);
            return <div key={id}>{title} · {ambiguous ? mission.repository_path : repo} · {pending}</div>;
          })}
        </div>
        {resultCount === 0 && (
          <button type="button" className="mission-list-reset" onClick={() => {
            // 초점 복귀 시 이전 검색어와 결과 없음 안내가 읽히지 않도록 먼저 반영한다.
            flushSync(() => {
              updateSearch("");
              if (!restoreArchived) setFilter("all");
            });
            searchRef.current?.focus();
          }}>{t(emptyArchive ? "missions.list.backToAll" : restoreArchived ? "missions.list.showArchived" : "missions.list.resetFilters")}</button>
        )}
        {fleet && (
          <MissionMap missions={fleetMissions} cliByBinding={cliByBinding} onOpen={openMission}
            filtered={filter !== "all" || !!needle} onCreate={entry.enabled && !entry.hidden ? createInGroup : undefined} />
        )}
        {fleet && pageMissions.length > 0 && <strong className="mission-group-details">{t("missions.groups.details")}</strong>}
        {fleet && pageMissions.length > 0 && <div className="mission-list-filters">
          {(["pause", "resume"] as const).map(action => {
            const eligible = pageMissions.filter(m => canToggle(m, action));
            const targets = !pageResult && controllingPage?.action === action &&
              controllingPage.targets.every(target => pageMissions.some(m => m.id === target.id))
              ? controllingPage.targets : eligible.filter(m => !rowStates.get(m.id)?.busy);
            return eligible.length > 0 && (
              <button key={action} type="button" data-testid={`fleet-${action}`}
                disabled={!targets.length || fleetControlDisabled}
                aria-description={targets.map(m => [m.title || fallbackTitle, m.repository_path, m.id].join(" · ")).join(", ") || undefined}
                onClick={() => void controlPage(targets, action)}>
                {t("missions.fleet.pageControl", { action: t(`missions.control.${action}`), count: targets.length })}
              </button>
            );
          })}
        </div>}
        {fleet && <div role="status" data-testid="fleet-control-result">
          {!pageResult && controllingPage && t("missions.fleet.controlPending", {
            action: t(`missions.control.${controllingPage.action}`), count: controllingPage.targets.length,
          })}
          {pageResult && t("missions.fleet.controlResult", { ...pageResult, action: t(`missions.control.${pageResult.action}`) })}
        </div>}
        {fleet && Array.from(rowStates, ([id, state]) => {
          const mission = listedMissions.get(id);
          const { action } = state;
          if (!mission || !state.error || action === "unarchive" || !canToggle(mission, action)) return null;
          const context = [mission.title || fallbackTitle, id, t(`missions.control.${action}`)].join(" · ");
          return <div key={id} role="alert">
            {context} · {state.error.message}
            {state.error.action === "retry" && <button type="button" disabled={fleetControlDisabled}
              aria-label={`${t("missions.error.action.retry")} · ${context}`}
              onClick={event => {
                const cards = event.currentTarget.closest(".mission-list-dialog")?.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open");
                (Array.from(cards ?? []).find(card => card.dataset.missionId === id) ?? searchRef.current)?.focus();
                setPageResult(null);
                void controlRow(mission, action);
              }}>{t("missions.error.action.retry")}</button>}
          </div>;
        })}
        {body}
        {firstBatch && (
          // 전체 행이 준비되기 전에도 휠 이동이 첫 화면 끝에서 잘리지 않도록 한다.
          // missionList.css의 기본 행 45px + 테두리 2px + 간격 4px.
          <div aria-hidden="true" style={{ height: (count - previewSize) * 51 }}>
            <span className="muted" style={{ position: "sticky", top: 0 }}>{t("missions.list.loading")}</span>
          </div>
        )}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={onClose}>
          {t("missions.common.close")}
        </button>
      </div>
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
        const dialog = focused?.closest<HTMLElement>('[role="dialog"]');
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
  error: MissionUiError | null;
  onOpen: (mission: Mission) => void;
  onControl: (mission: Mission, action: RowAction, retryTarget?: HTMLButtonElement | null) => void;
  rowAction: RowAction | undefined;
  onErrorAction: (mission: Mission) => void;
  /** 이 작업의 작업 공간 사용량(모르면 null). */
  workspaceEntry?: WorkspaceUsageEntry | null;
  onWorkspaceRefresh?: () => void;
}): JSX.Element {
  const { mission, group, t } = props;
  const primaryClis = primaryCliNames(mission, props.cliByBinding);
  const finished = isFinishedMissionState(mission.state);
  const toggle = mission.state === "running" ? "pause" : mission.state === "paused" ? "resume" : null;
  const toggleLabel = t(toggle === "pause" ? "missions.control.pause" : "missions.control.resume");
  const openButton = useRef<HTMLButtonElement>(null);
  const retry = () => {
    if (props.rowAction) props.onControl(mission, props.rowAction, props.rowAction === "unarchive" ? undefined : openButton.current);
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
            {primaryClis && <span>{t("missions.list.primaryCli", { names: primaryClis })}</span>}
            <span className="mission-list-status">
              {t(missionStateLabelKey(mission.state))} · {t(phaseLabelKey(mission.phase))}
            </span>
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
            aria-label={`${toggleLabel} · ${mission.title || t("missions.tabTitle")} · ${repositoryName(mission.repository_path)}`}
            onClick={event => {
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".mission-list-open")?.focus({ preventScroll: true });
              props.onControl(mission, toggle);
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
          onRetry={retry}
          onAction={(action) => action === "retry" ? retry() : props.onErrorAction(mission)}
        />
      ) : null}
    </>
  );
});
