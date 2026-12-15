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

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient } from "./clientAccess";
import { focusedRepositoryHint, openMissionCreate } from "./entry";
import { useMissionEntryState } from "./entryPoints";
import { MissionErrorNotice, missionError, type MissionErrorAction, type MissionUiError } from "./errors";
import { missionStateLabelKey, phaseLabelKey } from "./labels";
import {
  isFinishedMissionState,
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
import "./missionList.css";

export type MissionListFilter = "all" | MissionListGroup;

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
const RETAIN_ROWS_ABOVE = 100;
// 일부만 일치하던 묶음이 숨겨질 때 복원할 행 수를 제한한다.
const ROW_BLOCK_SIZE = 25;
type ListRow = { mission: Mission; element: JSX.Element };

type ListKind = "active" | "archived";
type RestoreState = { busy: true; error?: never } | { busy?: never; error: MissionUiError };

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
const fold = (text: string): string => text.normalize("NFC").toLowerCase();

type SearchableMission = Pick<Mission, "title" | "repository_path">;

function searchFields({ title, repository_path }: SearchableMission): string[] {
  return [fold(title), fold(repository_path), fold(repositoryName(repository_path))];
}

export function missionMatchesQuery(mission: SearchableMission, query: string): boolean {
  const needle = fold(query.trim());
  return !needle || searchFields(mission).some(field => field.includes(needle));
}

function filterLabelKey(filter: MissionListFilter): string {
  return filter === "all" ? "missions.list.filter.all" : `missions.list.group.${filter}`;
}

export function MissionList({ onClose }: { onClose: () => void }): JSX.Element {
  const { t } = useI18n();
  const storeMissions = useMissionStore((s) => s.missions);
  const openMissionIds = useWorkbenchStore((s) =>
    s.tabs.flatMap((tab) => (tab.kind === "mission" ? [tab.missionId] : [])).join("\n"),
  );
  const entry = useMissionEntryState();
  const [filter, setFilter] = useState<MissionListFilter>("all");
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [lists, setLists] = useState<Record<ListKind, Mission[] | null>>({ active: null, archived: null });
  const [loading, setLoading] = useState<Record<ListKind, boolean>>({ active: false, archived: false });
  const [loadErrors, setLoadErrors] = useState<Record<ListKind, MissionUiError | null>>({ active: null, archived: null });
  const [restores, setRestores] = useState(new Map<string, RestoreState>());
  const setRestore = useCallback((id: string, state: RestoreState | null) => {
    setRestores(current => {
      const next = new Map(current);
      if (state) next.set(id, state);
      else next.delete(id);
      return next;
    });
  }, []);
  const [tabLimit, setTabLimit] = useState(false);
  const mounted = useRef(true);
  const requestSeq = useRef<Record<ListKind, number>>({ active: 0, archived: 0 });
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
  // 언어가 바뀌어도 목록을 다시 읽지 않도록 load에서 최신 t를 ref로 읽는다.
  const tRef = useRef(t);
  tRef.current = t;

  const load = useCallback(
    async (which: ListKind): Promise<void> => {
      const t = tRef.current;
      const seq = ++requestSeq.current[which];
      const current = () => mounted.current && requestSeq.current[which] === seq;
      const setError = (error: MissionUiError | null) => setLoadErrors(previous => ({ ...previous, [which]: error }));
      const client = getMissionClient();
      if (!client) {
        if (current()) {
          setError({ code: null, reasonCode: null, message: t("missions.sync.noClient"), detail: null, action: null });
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
      } catch (cause) {
        if (current()) setError(missionError(tRef.current, cause));
      } finally {
        if (current()) setLoading((previous) => ({ ...previous, [which]: false }));
      }
    },
    [],
  );

  useEffect(() => {
    mounted.current = true;
    void load("active");
    return () => {
      mounted.current = false;
    };
    // 목록은 열릴 때 한 번 읽는다(load는 안정적이다 — 언어 전환으로 다시 읽지 않는다).
  }, [load]);

  // 보관됨은 고를 때만 읽는다(평소 목록을 가볍게).
  useEffect(() => {
    if (filter === "archived" && lists.archived === null && !loading.archived && !loadErrors.archived) {
      void load("archived");
    }
  }, [filter, lists.archived, loading.archived, loadErrors.archived, load]);

  const openIds = useMemo(() => new Set(openMissionIds ? openMissionIds.split("\n") : []), [openMissionIds]);

  // 검색어가 바뀌어도 작업 간 순서는 같으므로 목록과 요약이 바뀔 때만 병합·정렬한다.
  const fieldsByMission = useMemo(() => new WeakMap<Mission, string[]>(), []);
  const sortedRows = useMemo(() => {
    const byId = new Map<string, Mission>();
    for (const mission of [...(lists.active ?? []), ...(lists.archived ?? [])]) {
      byId.set(mission.id, storeMissions[mission.id] ?? mission);
    }
    // 요약이 교체된 작업만 검색용 문자열을 다시 정규화한다.
    return [...byId.values()].sort((a, b) =>
      a.updated_at !== b.updated_at ? (a.updated_at < b.updated_at ? 1 : -1) : a.id < b.id ? -1 : 1,
    ).map(mission => {
      let fields = fieldsByMission.get(mission);
      if (!fields) {
        fields = searchFields(mission);
        fieldsByMission.set(mission, fields);
      }
      return { mission, fields };
    });
  }, [lists, storeMissions, fieldsByMission]);

  const grouped = useMemo(() => {
    const groups: Record<MissionListGroup, Mission[]> = {
      decision: [],
      acceptance: [],
      active: [],
      finished: [],
      archived: [],
    };
    const needle = fold(query.trim());
    for (const { mission, fields } of sortedRows) {
      if (!needle || fields.some(field => field.includes(needle))) groups[missionListGroup(mission)].push(mission);
    }
    return groups;
  }, [sortedRows, query]);

  const openMission = useCallback((mission: Mission): void => {
    const tabId = openMissionTabAndSync(mission.id, mission.title);
    if (tabId === null) {
      // store가 띄운 상한 토스트 대신 이 대화상자 안에서 안내한다.
      const store = useWorkbenchStore.getState();
      if (store.toast === t("missions.tabLimit", { count: MAX_MISSION_TABS })) store.setToast(null);
      setTabLimit(true);
      return;
    }
    onClose();
  }, [onClose, t]);

  const unarchive = useCallback(async (mission: Mission): Promise<void> => {
    const client = getMissionClient();
    if (!client) {
      setRestore(mission.id, {
        error: { code: null, reasonCode: null, message: t("missions.sync.noClient"), detail: null, action: null },
      });
      return;
    }
    setRestore(mission.id, { busy: true });
    try {
      await mutateWithResync(mission.id, (latest) =>
        latest.archived_at === null
          ? null
          : client.missionControl({
              request_id: newRequestId(),
              mission_id: latest.id,
              expected_revision: latest.revision,
              action: "unarchive",
            }),
      );
      if (!mounted.current) return;
      await Promise.all([load("active"), load("archived")]);
      if (mounted.current) setRestore(mission.id, null);
    } catch (cause) {
      if (mounted.current) setRestore(mission.id, { error: missionError(t, cause) });
    }
  }, [load, setRestore, t]);

  const onRowErrorAction = useCallback((mission: Mission, action: MissionErrorAction): void => {
    if (action === "retry") {
      void unarchive(mission);
      return;
    }
    setRestore(mission.id, null);
    void Promise.all([load("active"), load("archived")]);
  }, [load, setRestore, unarchive]);

  const newMission = (): void => {
    // 새 대화상자가 이 목록을 대신한다(modal은 하나).
    openMissionCreate(focusedRepositoryHint(useWorkbenchStore.getState()));
  };

  const activeLoaded = lists.active !== null;
  const allCount = ALL_GROUPS.reduce((sum, group) => sum + grouped[group].length, 0);
  const showEmptyList = activeLoaded && filter === "all" && !query.trim() && allCount === 0;
  const reason = entry.reasonKey ? t(entry.reasonKey) : undefined;
  const newMissionButton = entry.hidden ? null : (
    <button
      type="button"
      className="primary"
      disabled={!entry.enabled}
      title={entry.enabled ? t("missions.newMission.hint") : reason}
      onClick={newMission}
      data-testid="mission-list-new"
    >
      {t("missions.newMission")}
    </button>
  );

  const countFor = (candidate: MissionListFilter): number | null => {
    if (candidate === "archived" ? lists.archived === null : !activeLoaded) return null;
    if (candidate === "all") return allCount;
    return grouped[candidate].length;
  };

  // 자정을 넘긴 뒤 다시 그리면 같은 작업도 날짜 표기를 갱신한다.
  const dayStart = new Date().setHours(0, 0, 0, 0);
  // 검색어가 바뀌어도 같은 작업의 React 요소는 재사용한다.
  const rowGroups = useMemo(() => {
    const groups: Record<MissionListGroup, ListRow[]> = {
      decision: [], acceptance: [], active: [], finished: [], archived: [],
    };
    for (const { mission } of sortedRows) {
      const element = (
        <MissionListRow
          key={mission.id}
          t={t}
          mission={mission}
          dayStart={dayStart}
          tabOpen={openIds.has(mission.id)}
          busy={restores.get(mission.id)?.busy ?? false}
          error={restores.get(mission.id)?.error ?? null}
          onOpen={openMission}
          onUnarchive={unarchive}
          onErrorAction={onRowErrorAction}
          workspaceEntry={usageById.get(mission.id)}
          onWorkspaceRefresh={workspace.refresh}
        />
      );
      groups[missionListGroup(mission)].push({ mission, element });
    }
    return groups;
  }, [sortedRows, t, dayStart, openIds, restores, openMission, unarchive, onRowErrorAction, usageById, workspace.refresh]);

  const resultCount = showEmptyList ? null : countFor(filter);
  let body: JSX.Element | JSX.Element[] | null;
  if (showEmptyList) {
    body = (
      <div className="mission-list-empty" data-testid="mission-list-empty">
        <p className="mission-list-empty-title">{t("missions.list.empty")}</p>
        <p className="muted">{t("missions.newMission.hint")}</p>
        {newMissionButton}
      </div>
    );
  } else if (resultCount === null) {
    body = null;
  } else {
    // 전체와 개별 필터에서 같은 그룹 키와 행 위치를 유지해 공통 행을 다시 만들지 않는다.
    const sections = filter === "all"
      ? ALL_GROUPS.filter(group => grouped[group].length || rowGroups[group].length > RETAIN_ROWS_ABOVE)
      : [filter];
    body = sections.map(group => (
      <section key={group} hidden={!grouped[group].length} className={`mission-list-section group-${group}`} data-testid={`mission-list-group-${group}`}>
        {filter === "all" && (
          <h3>
            {t(`missions.list.group.${group}`)} <span className="mission-list-count">{grouped[group].length}</span>
          </h3>
        )}
        <MissionRows rows={rowGroups[group]} matches={grouped[group]} />
      </section>
    ));
  }

  const listKind = filter === "archived" ? "archived" : "active";
  const loadError = loadErrors[listKind];
  const showLoading = loading[listKind] && lists[listKind] === null;

  return (
    <div
      className="mission-list-dialog"
      data-testid="mission-list"
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
        if (event.key === "Escape") {
          event.preventDefault();
          // 검색을 지우거나 정리 확인창에서 돌아온 뒤 Esc를 계속 눌러도 목록은 유지한다.
          if (event.repeat) return;
          if (!modified && event.target === searchRef.current && query) setQuery("");
          else onClose();
          return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        if (modified) return;

        const targets = ".mission-list-rows:not([hidden]) .mission-list-open, .mission-list-empty button:enabled";
        if (event.target === searchRef.current) {
          const first = event.currentTarget.querySelector<HTMLButtonElement>(targets);
          if (event.key === "ArrowDown" && first) {
            event.preventDefault();
            first.focus();
          }
          return;
        }
        if (!(event.target instanceof HTMLButtonElement)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(targets));
        const index = buttons.indexOf(event.target);
        if (index < 0) return;
        event.preventDefault();
        const next = event.key === "ArrowDown" ? buttons[index + 1] : buttons[index - 1] ?? searchRef.current;
        next?.focus();
      }}
    >
      <header className="mission-list-header">
        <div className="mission-list-heading">
          <h2 id="mission-list-title">{t("missions.list.title")}</h2>
          {workspace.usage ? (
            <span className="mission-list-workspace-total muted" data-testid="mission-list-workspace-total">
              {t("missions.workspaceCleanup.total", { size: formatStorageSize(workspace.usage.total_bytes) })}
            </span>
          ) : null}
        </div>
        {showEmptyList ? null : newMissionButton}
      </header>
      <input
        ref={searchRef}
        type="search"
        className="palette-input mission-list-search"
        autoFocus
        value={query}
        placeholder={t("missions.list.search")}
        aria-label={t("missions.list.search")}
        aria-describedby="mission-list-keyboard-hint"
        onChange={(event) => setQuery(event.target.value)}
        data-testid="mission-list-search"
      />
      <small className="muted" id="mission-list-keyboard-hint">
        {showEmptyList && entry.enabled && !entry.hidden ? t("missions.list.emptyKeyboardHint") : t("missions.list.keyboardHint")}
      </small>
      <div className="mission-list-filters" role="group" aria-label={t("missions.list.filterAria")}>
        {MISSION_LIST_FILTERS.map((candidate) => {
          const count = countFor(candidate);
          return (
            <button
              key={candidate}
              type="button"
              className={`mission-list-filter${filter === candidate ? " selected" : ""}${candidate === "decision" && (count ?? 0) > 0 ? " attention" : ""}`}
              aria-pressed={filter === candidate}
              onClick={() => setFilter(candidate)}
              data-testid={`mission-list-filter-${candidate}`}
            >
              {t(filterLabelKey(candidate))}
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
          error={loadError}
          onRetry={() => void load(listKind)}
          onAction={() => void load(listKind)}
        />
      ) : null}
      {showLoading ? (
        <p className="muted" role="status">
          {t("missions.list.loading")}
        </p>
      ) : null}
      <div className="mission-list-body">
        <p role="status" className={resultCount === 0 ? "muted mission-list-none" : "mission-list-result-count"}>
          {resultCount === null ? null : resultCount === 0
            ? t("missions.list.noMatch")
            : t("missions.list.resultCount", { count: resultCount })}
        </p>
        {body}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={onClose}>
          {t("missions.common.close")}
        </button>
      </div>
    </div>
  );
}

function MissionRows({ rows, matches }: { rows: ListRow[]; matches: Mission[] }): JSX.Element {
  // 검색어만 바뀌면 전체 표시·숨김 묶음은 그대로 쓰고 일부만 일치하는 묶음만 다시 그린다.
  const blocks = useMemo(() => {
    const result = [];
    const retain = rows.length > RETAIN_ROWS_ABOVE;
    const size = retain ? ROW_BLOCK_SIZE : RETAIN_ROWS_ABOVE;
    for (let i = 0; i < rows.length; i += size) {
      const block = rows.slice(i, i + size);
      const children = block.map(row => row.element);
      result.push({
        key: i,
        rows: block,
        full: <ul key={i} className="mission-list-rows">{children}</ul>,
        hidden: retain ? <ul key={i} className="mission-list-rows" hidden>{children}</ul> : null,
      });
    }
    return result;
  }, [rows]);
  const selected = matches.length === rows.length ? null : new Set(matches);
  return <>{blocks.map(block => {
    if (!selected) return block.full;
    const visible = block.rows.filter(row => selected.has(row.mission));
    if (!visible.length) return block.hidden;
    if (visible.length === block.rows.length) return block.full;
    return <ul key={block.key} className="mission-list-rows">{visible.map(row => row.element)}</ul>;
  })}</>;
}

const MissionListRow = memo(function MissionListRow(props: {
  t: ReturnType<typeof useI18n>["t"];
  mission: Mission;
  dayStart: number;
  tabOpen: boolean;
  busy: boolean;
  error: MissionUiError | null;
  onOpen: (mission: Mission) => void;
  onUnarchive: (mission: Mission) => void;
  onErrorAction: (mission: Mission, action: MissionErrorAction) => void;
  /** 이 작업의 작업 공간 사용량(모르면 null). */
  workspaceEntry?: WorkspaceUsageEntry | null;
  onWorkspaceRefresh?: () => void;
}): JSX.Element {
  const { mission, t } = props;
  const group = missionListGroup(mission);
  const finished = isFinishedMissionState(mission.state);
  return (
    <li className={`mission-list-row group-${group}`} data-testid="mission-list-row" data-mission-id={mission.id}>
      <div className="mission-list-row-main">
        <button type="button" className="mission-list-open" onClick={() => props.onOpen(mission)}>
          {/* 긴 제목은 한 줄에서 "…"로 잘린다 — 저장소처럼 마우스를 올리면 전체를 보인다. */}
          <span className="mission-list-title" title={mission.title || undefined}>{mission.title || t("missions.tabTitle")}</span>
          <span className="mission-list-meta">
            <span className="mission-list-repo" title={mission.repository_path}>
              {repositoryName(mission.repository_path)}
            </span>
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
        {group === "archived" ? (
          <button
            type="button"
            className="mission-list-unarchive"
            aria-label={t("missions.list.unarchiveFor", { title: mission.title || t("missions.tabTitle"), repository: repositoryName(mission.repository_path) })}
            disabled={props.busy}
            onClick={() => props.onUnarchive(mission)}
            data-testid="mission-list-unarchive"
          >
            {t("missions.list.unarchive")}
          </button>
        ) : null}
      </div>
      {group === "finished" || group === "archived" ? (
        <WorkspaceCleanup
          missionId={mission.id}
          entry={props.workspaceEntry ?? null}
          variant="row"
          onRefresh={props.onWorkspaceRefresh}
        />
      ) : null}
      {props.error ? (
        <MissionErrorNotice
          error={props.error}
          onRetry={() => props.onUnarchive(mission)}
          onAction={(action) => props.onErrorAction(mission, action)}
        />
      ) : null}
    </li>
  );
});
