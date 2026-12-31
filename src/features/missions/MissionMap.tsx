import { createContext, memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionStateLabelKey, missionTitleIds, phaseLabelKey, primaryCliNames } from "./labels";
import { ambiguousRepositoryNames, fleetAttention, isFinishedMissionState, isRunningMissionState, repositoryName } from "./missionStatus";
import { groupMissions, type GroupBoardDraft, MissionGroupBoard } from "./MissionGroups";
import type { MissionGroup } from "./groupStorage";
import { useMapSelection } from "./useMapSelection";

const lanes = ["action", "working", "waiting", "review", "ended"] as const;
type Lane = (typeof lanes)[number];
const symbols = { action: "!", working: "▶", waiting: "Ⅱ", review: "◇", ended: "✓" };

function lane(mission: Mission): Lane {
  const attention = fleetAttention(mission);
  if (attention === "acceptance") return "review";
  if (attention) return "action";
  if (isFinishedMissionState(mission.state)) return "ended";
  return isRunningMissionState(mission.state) ? "working" : "waiting";
}

export type MissionMapView = "cards" | "groups" | "spaces" | "status" | "repository";
// 3D 구역 머리말의 '편집'이 그 그룹의 편집기를 연다. 새 AI 작업이 꺼져 그룹 화면이 없으면 값도 없다.
export const GroupEditContext = createContext<((group: MissionGroup) => void) | undefined>(undefined);

function groupLanes(missions: Mission[], byRepo: boolean) {
  const groups = new Map<string, Mission[]>();
  const paths = new Set<string>();
  if (!byRepo) for (const key of lanes) groups.set(key, []);
  for (const mission of missions) {
    const key = byRepo ? mission.repository_path : lane(mission);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(mission);
    paths.add(mission.repository_path);
  }
  // 두 보기 모두 미리보기에서 같은 폴더 이름을 구분한다. 경로별로 한 번만 계산한다.
  const repositories = Array.from(paths, path => ({ path, repository: repositoryName(path) }));
  const duplicates = ambiguousRepositoryNames(repositories);
  const repoLabels = new Map(repositories.map(({ path, repository }) =>
    [path, duplicates.has(repository) ? path : repository] as const));
  const clusters = [...groups].filter(([, items]) => items.length).map(([key, items]) => {
    return { key, items, label: byRepo ? repoLabels.get(key)! : key };
  });
  return { clusters, ordered: clusters.flatMap(group => group.items), repoLabels };
}

export function roomZoneKey(mission: Mission, groupNames: ReadonlyMap<string, string>) {
  const group = groupNames.get(mission.id);
  return group ? "group:" + group : "repo:" + mission.repository_path;
}

export function roomIndex(missions: Mission[], groupNames: ReadonlyMap<string, string>) {
  const rows = new Map<string, { label: string; items: Mission[] }>();
  for (const m of missions) {
    const key = roomZoneKey(m, groupNames);
    if (!rows.has(key)) rows.set(key, { label: groupNames.get(m.id) || m.repository_path, items: [] });
    rows.get(key)!.items.push(m);
  }
  return rows;
}

export function groupRooms(missions: Mission[], groupNames: ReadonlyMap<string, string>) {
  return [...roomIndex(missions, groupNames)];
}

// 상세 이동과 화면에 같은 묶음 순서를 쓴다. 3D 공간은 아직 그리지 않은 방까지 탐색한다.
export function missionMapLayout(view: MissionMapView, missions: Mission[], groups: MissionGroup[],
  zones?: ReturnType<typeof roomIndex>): Pick<MapProps, "groupClusters" | "laneLayout"> & {
    ordered: Mission[];
    roomOrder?: ReadonlyMap<string, number>;
  } {
  if (view === "groups") {
    const groupClusters = groupMissions(missions, groups);
    return { groupClusters, ordered: groupClusters.flatMap(row => row.items.map(item => item.mission)) };
  }
  if (view === "status" || view === "repository") {
    const laneLayout = groupLanes(missions, view === "repository");
    return { laneLayout, ordered: laneLayout.ordered };
  }
  if (zones) {
    const ordered: Mission[] = [];
    const roomOrder = new Map<string, number>();
    for (const [key, row] of zones) {
      roomOrder.set(key, roomOrder.size);
      for (const mission of row.items) ordered.push(mission);
    }
    return { ordered, roomOrder };
  }
  return { ordered: missions };
}

// Use the filtered summaries across every page. Only the detailed cards subscribe to logs.
interface MapProps {
  groupClusters?: ReturnType<typeof groupMissions>;
  laneLayout?: ReturnType<typeof groupLanes>;
  view?: MissionMapView;
  onViewChange?: (view: MissionMapView) => void;
  inspectorOnly?: boolean;
  saveViewDraft?: Ref<() => void>;
  initialBoardDraft?: GroupBoardDraft | null;
  readBoardDraft?: Ref<() => GroupBoardDraft | null>;
  onLeaveCards?: () => void;
  onLeaveSpaces?: () => void;
  missions: Mission[];
  /** 결과를 아직 확인하지 못했다. 빈 배열을 0건으로 안내하지 않는다. */
  countUnknown?: boolean;
  pins?: ReadonlySet<string>;
  cliByBinding: ReadonlyMap<string, string> | null;
  onOpen: (mission: Mission) => void;
  onCreate?: (group?: string, repository?: string) => void;
  filtered?: boolean;
  cards?: ReactNode;
  spaces?: ReactNode;
  replyShortcuts?: ReactNode;
  inspector?: ReactNode;
  inspectedId?: string;
}

export const MissionMap = memo(function MissionMap(props: MapProps) {
  const { t } = useI18n();
  const [localView, setLocalView] = useState<MissionMapView>(props.cards ? "cards" : "groups");
  const view = props.view ?? localView;
  const mode = !props.onCreate && view === "groups" ? "status" : view;
  const map = useRef<HTMLElement>(null);
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    // 직접 전환할 때만 화면 아래에 가려진 방을 드러낸다. 복귀 중인 상세의 초점은 유지한다.
    if (mode === "spaces" && previousMode.current !== mode) map.current?.scrollIntoView?.({ block: "nearest" });
    previousMode.current = mode;
  }, [mode]);
  const readBoard = useRef<() => GroupBoardDraft | null>(null);
  const [boardDraft, setBoardDraft] = useState(props.initialBoardDraft ?? null);
  // 그룹 화면이 열려 있으면 저장·취소까지 반영한 현재 편집기를 우선한다.
  useImperativeHandle(props.readBoardDraft, () => () => readBoard.current ? readBoard.current() : boardDraft, [boardDraft]);
  const saveViewDraft = () => {
    if (mode === "cards") props.onLeaveCards?.();
    if (mode === "spaces") props.onLeaveSpaces?.();
  };
  useImperativeHandle(props.saveViewDraft, () => saveViewDraft);
  const setView = (next: MissionMapView) => {
    if (next !== mode) saveViewDraft();
    (props.onViewChange ?? setLocalView)(next);
  };
  const focusEditor = useRef(false);
  const editGroup = (group: MissionGroup) => {
    // 그룹 화면이 하던 대로 다른 그룹의 미저장 초안은 옆에 두고, 이 그룹에 남긴 초안이 있으면 이어 연다.
    const editors = new Map(boardDraft?.editors);
    const open = boardDraft?.editing;
    if (open?.state) editors.set(open.group?.id, open.state);
    const state = editors.get(group.id);
    editors.delete(group.id);
    setBoardDraft({ editing: { group, state }, editors });
    focusEditor.current = true;
    setView("groups");
  };
  useLayoutEffect(() => {
    // 누른 버튼은 3D 공간과 함께 사라지므로 열린 편집기의 이름 입력에서 이어간다.
    if (!focusEditor.current || mode !== "groups") return;
    focusEditor.current = false;
    map.current?.querySelector<HTMLInputElement>('.mission-group-editor input[type="text"]')?.focus();
  });
  useLayoutEffect(() => {
    // 복귀 후에는 편집기가 초안을 관리한다. 저장·취소한 내용은 다시 복원하지 않는다.
    if (!props.inspectorOnly && mode === "groups" && boardDraft) setBoardDraft(null);
  }, [mode, boardDraft, props.inspectorOnly]);
  // 페이지별 관리에서는 초안만 보관하고 카드·그룹·3D 화면은 마운트하지 않는다.
  if (props.inspectorOnly) return <>{props.inspector}</>;
  // 검색·필터로 결과가 비어도 보기 전환과 카드 선택 해제, 초점 복귀를 유지한다.
  if (!props.missions.length && !props.onCreate && !props.filtered) return null;
  const otherViews = (["groups", "status", "repository"] as const).map(key => key === "groups" && !props.onCreate ? null :
    <button key={key} type="button" aria-pressed={mode === key} onClick={() => setView(key)}>
      {t(`missions.map.${key}`)}
    </button>);
  return <section ref={map} className="mission-map" aria-label={t("missions.map.title")}>
    <header>
      <strong>{t("missions.map.title")} {(props.missions.length > 0 || !props.countUnknown) && <b>{props.missions.length}</b>}</strong>
      {props.cards && props.missions.length > 0 && <span className={mode === "spaces" ? "muted" : "mission-sr-only"}>
        {t(mode === "spaces" ? "missions.fleet.spaceHint" : !props.inspector ? "missions.fleet.inspectHint"
          : props.missions.length > 1 ? "missions.fleet.switchHint" : "missions.fleet.closeHint")}
      </span>}
      <div>
        {props.cards && <button type="button" aria-pressed={mode === "cards"} onClick={() => setView("cards")}>
          {t("missions.map.cards")}
        </button>}
        {props.spaces && <button type="button" aria-pressed={mode === "spaces"} onClick={() => setView("spaces")}>
          {t("missions.map.spaces")}
        </button>}
        {props.cards ? <details className="fleet-other-views">
          <summary>{mode === "cards" || mode === "spaces" ? t("missions.map.other") : t(`missions.map.${mode}`)}</summary>
          <div>{otherViews}</div>
        </details> : otherViews}
        {/* 이름 변경·삭제가 '다른 보기' 안에만 있으면 찾지 못한다. 같은 그룹 화면을 머리줄에서 바로 연다. */}
        {props.cards && props.onCreate && <button type="button" data-manage-groups aria-pressed={mode === "groups"}
          onClick={() => setView("groups")}>{t("missions.groups.manage")}</button>}
      </div>
    </header>
    {props.replyShortcuts}
    <div className="mission-map-layout" data-inspecting={!!props.inspector || undefined}>
      <div className="mission-map-content">
        {mode === "cards" ? props.cards : mode === "spaces"
          ? <GroupEditContext.Provider value={props.onCreate && editGroup}>{props.spaces}</GroupEditContext.Provider>
          : mode === "groups" && props.onCreate
          ? <MissionGroupBoard {...props} onCreate={props.onCreate} filtered={!!props.filtered}
              boardDraft={boardDraft} readBoard={readBoard} onLeaveBoard={setBoardDraft} />
          : <MissionLanes {...props} byRepo={mode === "repository"} />}
      </div>
      {props.inspector}
    </div>
  </section>;
});

function MissionLanes({ missions, pins, cliByBinding, onOpen, byRepo, inspectedId, laneLayout }: MapProps & { byRepo: boolean }) {
  const { t } = useI18n();
  const [selected, select] = useState<string | null>(null);
  const [hover, setHover] = useState<{ id: string; button: HTMLButtonElement } | null>(null);
  const [hasFocus, setHasFocus] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selectionRef = useMapSelection(inspectedId, selected);
  const focused = useRef<{ button: HTMLButtonElement; index: number } | null>(null);
  const { clusters, ordered, repoLabels } = useMemo(() => laneLayout ?? groupLanes(missions, byRepo), [laneLayout, missions, byRepo]);
  const fallbackTitle = t("missions.tabTitle");
  const titleIds = useMemo(() => missionTitleIds(ordered, fallbackTitle), [ordered, fallbackTitle]);
  const positions = useMemo(() => new Map(ordered.map((m, index) => [m.id, index])), [ordered]);
  const selectedIndex = selected ? positions.get(selected) : undefined;
  const inspectedIndex = inspectedId ? positions.get(inspectedId) : undefined;
  const currentIndex = selectedIndex ?? inspectedIndex ?? 0;
  const current = ordered[currentIndex];
  // Dense maps hide the titles. Leaving a hover must reveal the keyboard
  // target again, even when another mission is open in the inspector.
  const hoveredIndex = hover ? positions.get(hover.id) : undefined;
  const fallbackIndex = hasFocus ? currentIndex : inspectedIndex ?? currentIndex;
  const preview = ordered[hoveredIndex ?? fallbackIndex];
  useLayoutEffect(() => {
    // Removing a hovered button (including a lane change) need not fire mouseleave.
    if (hover && !hover.button.isConnected) setHover(null);
  }, [hover, clusters]);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous) return;
    if (previous.button.isConnected) {
      previous.index = currentIndex;
      return;
    }
    focused.current = null;
    if (document.activeElement !== document.body || !ordered.length) {
      setHasFocus(false);
      return;
    }
    // Follow a mission across lanes, or keep its position if it disappeared.
    const index = selectedIndex ?? Math.min(previous.index, ordered.length - 1);
    root.current?.querySelectorAll<HTMLButtonElement>("[data-map-id]")[index]?.focus();
  }, [ordered, currentIndex, selectedIndex]);
  const describe = useCallback((m: Mission) => [
    pins?.has(m.id) && t("missions.fleet.pinned"),
    t(missionStateLabelKey(m.state)), !isFinishedMissionState(m.state) && t(phaseLabelKey(m.phase)),
    !isFinishedMissionState(m.state) && m.open_decision_count > 0 && t("missions.team.decisionCount", { count: m.open_decision_count }),
    primaryCliNames(m, cliByBinding),
  ].filter(Boolean).join(" · "), [t, cliByBinding, pins]);
  // Pointer movement only updates the preview, even for a large history.
  const nodes = useMemo(() => clusters.map(({ key, items, label }, groupIndex) => {
    const heading = byRepo ? label : t(`missions.map.${key}`);
    return <div key={key} role="group" aria-label={heading} className="mission-map-group" data-lane={byRepo ? "repo" : key}>
      <div className="mission-map-label"><strong title={heading}>{heading}</strong><b>{items.length}</b></div>
      <div className="mission-map-nodes">
        {items.map((m, index) => {
          const state = lane(m);
          const name = m.title || fallbackTitle;
          // 이름과 툴팁은 제목·상태만. 경로·ID는 제목이 겹칠 때만 보조 설명으로 둔다(3D 방과 같다).
          const label = name + " · " + describe(m);
          return <button key={m.id} type="button" data-lane={state} data-map-id={m.id}
            ref={selectionRef(m.id, index, groupIndex)} aria-current={m.id === inspectedId || undefined}
            title={label} aria-label={label}
            aria-description={titleIds.has(m.id) ? `${m.repository_path} · ${m.id}` : undefined}
            tabIndex={current?.id === m.id ? 0 : -1}
            onMouseEnter={e => setHover({ id: m.id, button: e.currentTarget })} onMouseLeave={() => setHover(null)}
            onFocus={e => {
              focused.current = { button: e.currentTarget, index: positions.get(m.id)! };
              select(m.id);
              setHasFocus(true);
              setHover(null);
            }}
            onBlur={() => { focused.current = null; setHasFocus(false); setHover(null); }}
            onKeyDown={e => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
            onClick={() => onOpen(m)}>
            <i aria-hidden="true">{m.state === "cancelled" ? "×" : symbols[state]}</i>
            {pins?.has(m.id) && <b className="mission-map-pin" aria-hidden="true">★</b>}
            <span dir="auto">{name}</span>
          </button>;
        })}
      </div>
    </div>;
  }), [clusters, current, byRepo, t, fallbackTitle, describe, onOpen, inspectedId, positions, selectionRef, pins, titleIds]);
  if (!preview) return null;
  const titleId = titleIds.get(preview.id);
  const repoLabel = repoLabels.get(preview.repository_path)!;
  return <>
    <div className="mission-map-clusters" ref={root} data-dense={ordered.length > 18 || undefined}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const next = event.key === "Home" ? 0 : event.key === "End" ? ordered.length - 1
          : ["ArrowDown", "ArrowRight"].includes(event.key) ? currentIndex + 1
          : ["ArrowUp", "ArrowLeft"].includes(event.key) ? currentIndex - 1 : null;
        if (next === null) return;
        event.preventDefault();
        setHover(null);
        if (next < 0 && event.key === "ArrowUp") {
          event.currentTarget.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search")?.focus();
        } else event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-map-id]")[next]?.focus();
      }}>
      {nodes}
    </div>
    <div className="mission-map-preview">
      <strong dir="auto">{preview.title || fallbackTitle}</strong>
      <span title={preview.repository_path} className={titleId || repoLabel === preview.repository_path ? "mission-map-location" : undefined}>
        {titleId && <><bdi dir="ltr">{titleId}</bdi> · </>}
        <bdi>{repoLabel}</bdi> · {describe(preview)}
      </span>
    </div>
  </>;
}
