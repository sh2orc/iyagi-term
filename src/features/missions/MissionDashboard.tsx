import { type KeyboardEvent, type Ref, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Mission } from "../../generated/Mission";
import type { Decision } from "../../generated/Decision";
import { useI18n } from "../../i18n";
import { missionTitleIds, phaseLabelKey, primaryCliNames, repeatedMissionTitles, roleLabel } from "./labels";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { fleetCrew, fleetShell } from "./fleetShell";
import { InspectorExecutionCounts, type FleetInspectorPosition, type FleetInspectorReader } from "./MissionFleet";
import FleetSpaces, { type SpacesDraft, type SpacesPosition, type SpacesReader } from "./FleetSpaces";
import { arrangeRooms, pinnedFirst } from "./roomLayout";
import type { RoomRosterOrder, RoomSearch } from "./roomPlacementHistory";
import { retainRefinements } from "./roomSelectionHistory";
import { useRoomViewStore, type RoomView } from "./roomViewStorage";
import { createInstructionLog } from "./RoomInstructionReport";
import type { InstructionDrafts } from "./RoomInstructions";
import { roomIndex, roomZoneKey, MissionMap, missionMapLayout, type MissionMapView } from "./MissionMap";
import { useMapSelection } from "./useMapSelection";
import { GroupSelection, type GroupBoardDraft, type GroupSelectionDraft } from "./MissionGroups";
import { FleetBatchButton } from "./FleetBatchButton";
import { FleetControlButton, isEndAction, type FleetControlAction } from "./FleetControlButton";
import { FleetInspectorControls, type FleetControlNote } from "./FleetInspectorControls";
import { FleetReplyShortcuts } from "./FleetDecisionReview";
import { FleetOutputToggle } from "./FleetOutputToggle";
import { FleetTargetPreview } from "./FleetTargetPreview";
import type { MissionGroup } from "./groupStorage";
import { fleetAttention, isFinishedMissionState } from "./missionStatus";
import { useMissionUiStore } from "./uiStore";
import type { ModelChoiceTarget } from "./orchestrationLanes";
import { FleetProgressContext, useFleetProgressSource, useFleetWindow } from "./useFleetProgress";
import { FleetMeter, navigateProgress, progressKeys, ProgressNotice, subscribeFleetMinute, useFleetStatus } from "./FleetProgress";
import { formatElapsedTime } from "./viewUtils";
import "./missionDashboard.css";
import "./fleetRoomNarrow.css";

type Bindings = ReadonlyMap<string, string> | null;
interface Props {
  detailId: string;
  continuation?: JSX.Element;
  inspectorOnly?: boolean;
  saveViewDraft: Ref<() => void>;
  initialDraft?: DashboardDraft;
  readDashboard: Ref<DashboardReader>;
  cancelCardStep: Ref<() => boolean>;
  onSelectionModeChange?: (active: boolean) => void;
  view: MissionMapView;
  onViewChange: (view: MissionMapView) => void;
  missions: Mission[];
  countUnknown: boolean;
  listedMissions: ReadonlyMap<string, Mission>;
  cliByBinding: Bindings;
  groups: MissionGroup[];
  groupNames: ReadonlyMap<string, string>;
  roomSearch?: RoomSearch;
  roomRosterOrder?: RoomRosterOrder;
  filtered: boolean;
  onCreate?: (group?: string, repository?: string) => void;
  onOpen: (mission: Mission) => void;
  onDecision?: (mission: Mission, decisionId: string) => void;
  onRepair?: (mission: Mission, taskId: string) => void;
  onModelChoice?: (mission: Mission, target: ModelChoiceTarget) => void;
  onResult: (mission: Mission) => void;
  onOffice: (mission: Mission) => void;
  selected: Mission | null;
  pendingInspectionId?: string | null;
  onSelect: (id: string | null) => void;
  refreshKey: string;
  pins: ReadonlySet<string>;
  onPinsChange: (ids: string[], pinned: boolean) => void;
  targetsCurrent: (targets: readonly Mission[]) => boolean;
  disabled: boolean;
  getControlTargets: (missions: Mission[], action: FleetControlAction) => { hasEligible: boolean; targets: Mission[]; description?: string };
  controlNote?: FleetControlNote;
  onControl: (targets: Mission[], action: FleetControlAction) => boolean;
  onControlChanged: () => void;
}

const batchSize = 36;

export function FleetToday({ missions }: { missions: Mission[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const day = useSyncExternalStore(subscribeFleetMinute, () => new Date().toDateString());
  const counts = useMemo(() => {
    const result = { created: 0, updated: 0, accepted: 0 };
    if (!open) return result;
    for (const m of missions) {
      if (new Date(m.created_at).toDateString() === day) result.created++;
      if (new Date(m.updated_at).toDateString() === day) result.updated++;
      if (m.accepted_at && new Date(m.accepted_at).toDateString() === day) result.accepted++;
    }
    return result;
  }, [missions, day, open]);
  return <>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{t("missions.fleet.today")}</button>
    {open && <div className="fleet-report" role="status">{t("missions.fleet.report", counts)}</div>}
  </>;
}

type CardPosition = {
  limit: number;
  cursor?: string;
};

type CardDraft = CardPosition & {
  selection: { ids: Set<string>; removed: number; keptAfterControl?: boolean; saveBlocked?: boolean; visibleChanged?: boolean } | null;
  assignment?: GroupSelectionDraft;
  scroll?: { top: number; ids: string[] };
};

type CardReader = CardPosition & {
  draft(): CardDraft | null;
  checkList(items: readonly Mission[]): void;
};

type CardSelection = NonNullable<CardDraft["selection"]>;

function retainSelectedCards(selection: CardSelection, missions: readonly Mission[]): CardSelection {
  if (!selection.ids.size) return selection;
  const ids = new Set<string>();
  for (const mission of missions) {
    if (mission.archived_at === null && selection.ids.has(mission.id)) ids.add(mission.id);
    if (ids.size === selection.ids.size) return selection;
  }
  const removed = selection.removed + selection.ids.size - ids.size;
  return { ids, removed, saveBlocked: selection.saveBlocked };
}

// 카드를 다시 열 때는 그동안 목록에서 빠진 작업을 직접 다시 선택해야 한다.
export function retainCardSelection(draft: CardDraft, missions: readonly Mission[]): CardDraft {
  const selection = draft.selection && retainSelectedCards(draft.selection, missions);
  return selection === draft.selection ? draft : { ...draft, selection };
}

// A room that briefly disappeared while the floor was closed must be chosen again.
export function retainRoomSelection(draft: SpacesDraft, missions: readonly Mission[]): SpacesDraft {
  const placement = draft.placement;
  const choice = placement?.choice;
  if (!placement || !choice) return draft;
  const { preview } = placement;
  const missing = new Set(choice.refinements?.moves[0].before ?? choice.ids);
  let missingAnchor = preview?.anchorId;
  for (const m of missions) {
    if (m.archived_at != null) continue;
    missing.delete(m.id);
    if (m.id === missingAnchor) missingAnchor = undefined;
    if (!missing.size && !missingAnchor) break;
  }
  if (!missing.size && !missingAnchor) return draft;
  if (missing.size && (!choice.refinements || [...missing].some(id => choice.ids.has(id)))) {
    return { ...draft, placement: { ...placement, choice: undefined, preview: undefined, invalid: true } };
  }
  return { ...draft, placement: {
    ...placement,
    choice: missing.size ? { ...choice, refinements: retainRefinements(choice.refinements, id => !missing.has(id)) } : choice,
    preview: preview && missingAnchor ? { ...preview, anchorId: null, onlyBlock: false } : preview,
  } };
}

export type DashboardPosition = {
  cards?: CardPosition;
  spaces?: SpacesPosition;
  inspector?: FleetInspectorPosition;
};

export type DashboardDraft = {
  cards: CardDraft | null;
  groups: GroupBoardDraft | null;
  spaces?: SpacesDraft;
  inspector?: FleetInspectorPosition;
};

export type DashboardReader = {
  checkList(items: readonly Mission[]): void;
  rememberInspector(): void;
  position(): DashboardPosition | undefined;
  draft(): DashboardDraft;
};

// 목록 요약만 사용한다. 다른 카드의 출력과 작업별 스냅샷은 구독하지 않는다.
const MissionCards = memo(function MissionCards({ missions, cliByBinding, selected, onInspect, detailId, groupNames, canGroup,
  refreshKey, pins, onPinsChange, targetsCurrent, disabled, getControlTargets, onControl, onControlChanged, draft, readDraft, cancelCardStep, onSelectionModeChange }: {
  draft: CardDraft | null;
  readDraft: Ref<CardReader>;
  missions: Mission[]; cliByBinding: Bindings; selected: string | undefined;
  groupNames: ReadonlyMap<string, string>;
  canGroup: boolean;
  onInspect: (mission: Mission) => void; detailId: string;
} & Pick<Props, "refreshKey" | "disabled" | "getControlTargets" | "onControl" | "onControlChanged" | "pins" | "onPinsChange" | "targetsCurrent" | "cancelCardStep" | "onSelectionModeChange">) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(draft?.limit ?? batchSize);
  const [cursor, setCursor] = useState(selected ?? draft?.cursor);
  const [selection, setSelection] = useState<CardDraft["selection"]>(draft?.selection ?? null);
  // 오류에서 상세를 열면 카드 조작만 탐색으로 바꾸고 선택과 그룹 입력은 보존한다.
  const activeSelection = selected ? null : selection;
  // 카드와 페이지 관리가 함께 보일 때만 검색창의 방향키 목적지를 전환한다.
  const selecting = !!activeSelection;
  useLayoutEffect(() => {
    if (!selecting || !onSelectionModeChange) return;
    onSelectionModeChange(true);
    return () => onSelectionModeChange(false);
  }, [selecting, onSelectionModeChange]);
  const [grouping, setGrouping] = useState(!!draft?.assignment);
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewButton = useRef<HTMLButtonElement>(null);
  const previewId = useId();
  const readAssignment = useRef<() => GroupSelectionDraft>(null);
  const [groupResult, setGroupResult] = useState<{ name: string; count: number } | null>(null);
  const groupEditorId = useId();
  const groupButton = useRef<HTMLButtonElement>(null);
  const selectButton = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const selectionRef = useMapSelection(selected, cursor);
  const { visible, next } = useFleetWindow(missions, limit, cursor, selection?.ids, selected);
  // 한 번의 렌더 전에 여러 전체 목록을 받아도 빠진 작업은 직접 다시 선택해야 한다.
  const pendingSelection = useRef<CardSelection | null>(null);
  useLayoutEffect(() => { pendingSelection.current = null; }, [selection]);
  useImperativeHandle(readDraft, () => ({
    limit, cursor,
    checkList(items: readonly Mission[]) {
      const current = pendingSelection.current ?? selection;
      if (!current) return;
      const retained = retainSelectedCards(current, items);
      if (retained === current) return;
      pendingSelection.current = retained;
      setSelection(before => before === current ? retained : before && retainSelectedCards(before, items));
    },
    draft() {
      const top = grid.current?.scrollTop ?? 0;
      if (!selection && limit === batchSize && !cursor && !top) return null;
      return {
        selection: pendingSelection.current ?? selection, limit, cursor, assignment: readAssignment.current?.(),
        scroll: top > 0 ? { top, ids: visible.map(m => m.id) } : undefined,
      };
    },
  }), [selection, limit, cursor, visible]);
  useLayoutEffect(() => {
    // 검색·정렬로 카드 순서가 달라졌거나 상세를 열었으면 이전 위치로 이동하지 않는다.
    const scroll = draft?.scroll;
    if (!grid.current || selected || !scroll || scroll.ids.length !== visible.length) return;
    if (scroll.ids.every((id, index) => id === visible[index].id)) grid.current.scrollTop = scroll.top;
  }, [draft, selected, visible]);
  const { failed, retrying, recovered, retry, status } = useFleetStatus(t, visible, refreshKey, cliByBinding);
  const chosen = useMemo(() => selection && visible.filter(m => selection.ids.has(m.id)), [selection, visible]);
  const removed = selection && chosen ? selection.removed + selection.ids.size - chosen.length : 0;
  const notice = removed > 0 && chosen ? t("missions.fleet.selectionReduced", { removed, count: chosen.length })
    : selection?.keptAfterControl && chosen ? t("missions.fleet.selectionKept", { count: chosen.length }) : undefined;
  const noticeId = notice || selection?.saveBlocked || selection?.visibleChanged ? groupEditorId + "-reduced" : undefined;
  const selectionMessage = chosen ? [
    selection?.visibleChanged && t("missions.fleet.visibleChanged"),
    selection?.saveBlocked && t("missions.fleet.selectionNotSaved"),
    notice ?? t("missions.fleet.chosen", { count: chosen.length }),
  ].filter(Boolean).join(" · ") : undefined;
  const onSaveBlocked = () => setSelection(before => before && { ...before, saveBlocked: true });
  const checkSave = (targets: readonly Mission[]) => {
    const current = !pendingSelection.current && targetsCurrent(targets);
    if (selection && (!current || selection.saveBlocked)) setSelection(before => before && { ...before, saveBlocked: !current });
    return current;
  };
  const allChosen = !!chosen?.length && chosen.length === visible.length;
  const onVisibleChanged = () => setSelection(before => before && { ...before, visibleChanged: true });
  const controls = useMemo(() => !grouping && chosen && visible.length > 0
    ? (["pause", "resume", "cancel", "archive"] as const).map(action => ({ action, ...getControlTargets(chosen, action) }))
    : [], [chosen, grouping, visible.length, getControlTargets]);
  // 실행 중인 요청 등으로 제외된 카드는 강조하지 않도록 버튼과 같은 대상 목록을 쓴다.
  const controlById = useMemo(() => {
    const actions = new Map<string, "pause" | "resume">();
    for (const { action, targets } of controls) {
      if (isEndAction(action)) continue; // 대상은 확인창에서 이름으로 보여 준다.
      for (const target of targets) actions.set(target.id, action);
    }
    return actions;
  }, [controls]);
  // 검색창·필터에서 Esc를 누르면 초점을 옮기지 않고 현재 단계만 종료한다.
  const cancelStep = () => {
    if (!activeSelection) return false;
    if (previewOpen) {
      setPreviewOpen(false);
      return true;
    }
    if (grouping) setGrouping(false);
    if (!grouping || !visible.length) setSelection(null);
    return true;
  };
  useImperativeHandle(cancelCardStep, () => cancelStep);
  const cancelGrouping = () => {
    cancelStep();
    if (!visible.length) {
      grid.current?.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search")?.focus();
      return;
    }
    (canGroup && chosen?.length ? groupButton.current : selectButton.current)?.focus();
  };
  // 이미 고정된 작업까지 저장 대기열에 넣으면 다른 창에서 해제한 고정이 되살아난다.
  const unpinned = useMemo(() => chosen?.filter(m => !pins.has(m.id)) ?? [], [chosen, pins]);
  const allPinned = !!chosen?.length && !unpinned.length;
  const pinTargets = allPinned && chosen ? chosen : unpinned;
  const toggle = (id: string) => setSelection(before => {
    if (selection?.ids.has(id) && !before?.ids.has(id)) return before;
    const next = new Set(before?.ids);
    if (!next.delete(id)) next.add(id);
    return { ids: next, removed: 0 };
  });
  useLayoutEffect(() => {
    if (selected || !canGroup) setGroupResult(null);
    if (previewOpen && (selected || grouping || !chosen?.length)) setPreviewOpen(false);
    // 검색 결과가 잠시 비어도 선택 모드는 유지한다. 제외된 카드는 직접 다시 고를 때만 포함한다.
    if (selection && chosen && chosen.length !== selection.ids.size) {
      setSelection({ ids: new Set(chosen.map(m => m.id)), removed, saveBlocked: selection.saveBlocked });
    }
  }, [selected, canGroup, grouping, previewOpen, selection, chosen, removed]);
  const fallbackTitle = t("missions.tabTitle");
  const pinDescription = useMemo(() => {
    if (grouping || !chosen || !unpinned.length || unpinned.length === chosen.length) return;
    return unpinned.map(m => [m.title || fallbackTitle, m.repository_path, m.id].join(" · ")).join(", ");
  }, [grouping, chosen, unpinned, fallbackTitle]);
  const pinDescriptionId = groupEditorId + "-pin-targets";
  const titleIds = useMemo(() => missionTitleIds(visible, fallbackTitle), [visible, fallbackTitle]);
  // 방향키 이동과 선택 변경은 버튼 상태만 바꾼다. 작업 정보와 진행률은 표시 데이터가 바뀔 때 갱신한다.
  const crewPrefix = useId() + "-crew-";
  const cards = useMemo(() => visible.map(m => {
    const { attention, state, awaitingOnly, row, check, note, nextStep, auto, fraction, cli, activity, path, repoLabel } = status(m);
    const title = m.title || fallbackTitle;
    const titleId = titleIds.get(m.id);
    const showFullId = titleId === m.id && m.id.length > 6;
    const group = groupNames.get(m.id);
    const pinned = pins.has(m.id);
    const phase = !awaitingOnly && !isFinishedMissionState(m.state) && m.state !== "draft" && attention !== "acceptance"
      ? t(phaseLabelKey(m.phase)) : "";
    const roles = m.role_bindings.length ? t("missions.fleet.roleAssignments", {
      roles: m.role_bindings.map(binding => roleLabel(t, binding.role)).join(" / "),
    }) : "";
    const crew = roles && <span className="fleet-card-crew" aria-hidden="true" title={roles}>
      {fleetCrew(m.role_bindings).map(binding =>
        <span key={binding.role} style={fleetShell(binding.primary_binding_id)}>
          <DeskFigure prefix={crewPrefix} role={binding.role} compact />
        </span>)}
    </span>;
    const hint = [pinned && t("missions.fleet.pinned"), title, group, path, state, phase, roles,
      cli, activity?.label, nextStep?.label, fraction, note, m.id].filter(Boolean).join(" · ");
    const content = <>
      <strong dir="auto">{pinned && "★ "}{title}</strong>
      {showFullId && <small className="muted" dir="ltr">{m.id}</small>}
      {activity?.content}
      {nextStep?.content}
      {note && <span className="fleet-note" data-auto={auto || undefined}>{note}</span>}
      <FleetMeter row={row} />
      <span className="fleet-card-meta"><span dir="auto" className={group || repoLabel === path ? "fleet-location" : undefined}>
        {titleId && !showFullId && <><bdi dir="ltr">{titleId}</bdi> · </>}
        {group && group !== repoLabel && <><bdi>{group}</bdi> · </>}<bdi>{repoLabel}</bdi></span>
        {cli && <span>{cli}</span>}
      </span>
    </>;
    return { m, attention, state, phase, check, hint, content, crew };
  }), [visible, fallbackTitle, titleIds, groupNames, pins, status, t, crewPrefix]);
  const current = visible.some(m => m.id === cursor) ? cursor : visible[0]?.id;
  useLayoutEffect(() => {
    if (!groupResult) return;
    // 그룹명으로 검색했다면 이동 직후 그 카드가 검색 범위에서 사라질 수 있다.
    (selectButton.current ?? grid.current?.closest(".mission-list-dialog")
      ?.querySelector<HTMLInputElement>(".mission-list-search"))?.focus();
  }, [groupResult]);
  const focused = useRef<Element | null>(null);
  const focusMore = useRef(false);
  const moreOrigin = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (!focusMore.current) return;
    focusMore.current = false;
    moreOrigin.current = null;
    grid.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
  }, [limit]);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || (previous.isConnected && !previous.matches(":disabled"))) return;
    focused.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous) return;
    const root = grid.current;
    // 더 보기가 사라져도 위 방향키로 돌아갈 카드가 남아 있으면 그곳에서 이어간다.
    if (previous.classList.contains("fleet-more")) {
      const origin = moreOrigin.current;
      moreOrigin.current = null;
      if (origin?.isConnected) return origin.focus();
    }
    // When a result disappears, keep its display position. More follows the last card.
    if (root && previous.matches("[data-card-index], .fleet-more")) {
      const buttons = root.getElementsByTagName("button");
      const index = Number(previous.getAttribute("data-card-index") ?? buttons.length);
      const nextCard = buttons[Math.min(index, buttons.length - 1)];
      if (nextCard) return nextCard.focus();
    }
    // 비활성화된 저장 버튼에서는 편집을 이어가고, 일괄 조작에서는 선택한 카드를 확인한다.
    const editor = previous.isConnected ? previous.closest(".mission-group-assignment") : null;
    (editor?.querySelector<HTMLInputElement>("input") ?? editor?.querySelector<HTMLSelectElement>("select")
      ?? root?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
      ?? root?.querySelector<HTMLButtonElement>('button[tabindex="0"]')
      ?? root?.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search"))?.focus();
  });

  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (failed && event.target instanceof HTMLButtonElement && event.target.dataset.cardId) {
      navigateProgress(event, event.target.dataset.cardId);
    }
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (activeSelection && event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      if (grouping) return cancelGrouping();
      cancelStep();
      return;
    }
    if (event.key === "Enter" && event.repeat) event.preventDefault();
    if (!["Home", "End", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const root = grid.current;
    if (!root || !(event.target instanceof HTMLButtonElement)) return;
    const buttons = root.getElementsByTagName("button");
    if (event.target === more.current) {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        const origin = moreOrigin.current;
        (origin?.isConnected ? origin : buttons[buttons.length - 1])?.focus();
      }
      return;
    }
    const index = Number(event.target.dataset.cardIndex);
    if (buttons[index] !== event.target) return;
    event.preventDefault();
    if (event.key === "Home") return buttons[0].focus();
    if (event.key === "End") return buttons[buttons.length - 1].focus();
    if (event.key === "ArrowRight") return buttons[index + 1]?.focus();
    if (event.key === "ArrowLeft") return buttons[index - 1]?.focus();
    const columns = (getComputedStyle(root).gridTemplateColumns || "").trim().split(/\s+/).length;
    if (event.key === "ArrowDown") {
      const nextRow = index - index % columns + columns;
      if (nextRow < buttons.length) buttons[Math.min(index + columns, buttons.length - 1)].focus();
      else more.current?.focus();
    } else if (index < columns) {
      root.closest(".mission-list-dialog")?.querySelector<HTMLInputElement>(".mission-list-search")?.focus();
    } else buttons[index - columns].focus();
  };

  return <>
    {(selection || (!selected && (visible.length > 1 || groupResult))) && <div className="fleet-selection" hidden={!!selected}
      onFocus={event => { focused.current = event.target; }}
      onBlur={event => { if (event.relatedTarget) focused.current = null; }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
        if (selection && event.key === "Escape") {
          event.preventDefault();
          if (event.repeat) return;
          if (previewOpen) {
            if (event.target instanceof HTMLElement && event.target.closest(".fleet-preview")) previewButton.current?.focus();
            cancelStep();
            return;
          }
          if (grouping) return cancelGrouping();
          setSelection(null);
          selectButton.current?.focus();
        }
      }}>
      {(visible.length > 1 || selection) && <button ref={selectButton} type="button" aria-pressed={!!selection}
        aria-keyshortcuts={activeSelection && !grouping && !previewOpen ? "Escape" : undefined}
        onClick={() => {
          setGroupResult(null);
          setGrouping(false);
          setSelection(selection ? null : { ids: new Set(), removed: 0 });
        }}>
        {t(selection ? "missions.fleet.cancelSelect" : "missions.fleet.select")}
      </button>}
      {groupResult && <span className="fleet-group-result" role="status">{t("missions.groups.assigned", groupResult)}</span>}
      {chosen && <>
        {visible.length > 0 && <FleetBatchButton data-select-shown targets={visible} actionKey={allChosen ? "clear" : "select"}
          aria-describedby={noticeId}
          onTargetsChanged={onVisibleChanged}
          onClick={() => {
            if (pendingSelection.current) return onVisibleChanged();
            setSelection({ ids: allChosen ? new Set() : new Set(visible.map(m => m.id)), removed: 0 });
          }}>
          {t(allChosen ? "missions.groups.unselectShown" : "missions.fleet.selectVisible", { count: visible.length })}
        </FleetBatchButton>}
        <span role="status" id={noticeId} aria-atomic="true" className={noticeId ? "fleet-selection-change" : undefined}>
          {selectionMessage}
        </span>
        {canGroup && (grouping || visible.length > 0) && <button type="button" ref={groupButton} data-group-selection disabled={!grouping && !chosen.length}
          aria-keyshortcuts={activeSelection && grouping ? "Escape" : undefined}
          aria-describedby={noticeId}
          aria-expanded={grouping} aria-controls={grouping ? groupEditorId : undefined}
          onClick={() => grouping ? cancelGrouping() : setGrouping(true)}>{t("missions.groups.assign")}</button>}
        {/* 새 작업 생성이 중단돼도 열어 둔 그룹 초안은 유지하고 저장만 막는다. */}
        {grouping && <GroupSelection id={groupEditorId} canGroup={canGroup} chosen={chosen} hasCards={visible.length > 0}
          selectionNoticeId={noticeId} previousSaveBlocked={selection?.saveBlocked}
          draft={draft?.assignment} readDraft={readAssignment} checkSave={checkSave} onSaveBlocked={onSaveBlocked}
          onCancel={cancelGrouping} onSaved={(name, count) => {
            setGroupResult({ name, count });
            setGrouping(false);
            setSelection(null);
          }} />}
        {/* 다른 창에서 고정을 바꿔도 반대 동작의 버튼이 기존 초점을 이어받지 않게 한다. */}
        {pinDescription && <span hidden id={pinDescriptionId}>{pinDescription}</span>}
        {!grouping && visible.length > 0 && <FleetBatchButton key={allPinned ? "unpin" : "pin"}
          targets={pinTargets} onTargetsChanged={onSaveBlocked}
          data-pin-selection title={pinDescription}
          aria-describedby={pinDescription ? [noticeId, pinDescriptionId].filter(Boolean).join(" ") : noticeId}
          disabled={!chosen.length} onClick={() => {
            if (!checkSave(pinTargets)) return;
            selectButton.current?.focus();
            setSelection(null);
            onPinsChange(pinTargets.map(m => m.id), !allPinned);
          }}>
          {allPinned ? t("missions.fleet.unpinSelected") : unpinned.length < chosen.length
            ? t("missions.fleet.pinRemaining", { count: unpinned.length }) : t("missions.fleet.pinSelected")}
        </FleetBatchButton>}
        {controls.map(({ action, targets, description }) => {
          return <FleetControlButton key={action} action={action} targets={targets} onTargetsChanged={onControlChanged}
            data-selected-action={action} disabled={disabled || !targets.length}
            title={description} aria-description={noticeId && description ? `${selectionMessage} · ${description}` : description} onSend={targets => {
              if (pendingSelection.current) {
                onControlChanged();
                return false;
              }
              if (!onControl(targets, action)) return false;
              selectButton.current?.focus();
              // 요청 당시의 대상만 선택에서 뺀다. 응답을 기다리는 동안 바꾼 선택은 건드리지 않는다.
              if (targets.length === chosen.length) setSelection(null);
              else {
                const remaining = new Set(chosen.map(m => m.id));
                for (const target of targets) remaining.delete(target.id);
                setSelection({ ids: remaining, removed: 0, keptAfterControl: true });
              }
              return true;
            }}>{t("missions.control." + action)} · {targets.length}</FleetControlButton>;
        })}
        {!grouping && visible.length > 0 && <button type="button" ref={previewButton} id={previewId + "-toggle"}
          data-preview-targets disabled={!chosen.length} aria-expanded={previewOpen}
          aria-controls={previewOpen ? previewId : undefined} aria-describedby={noticeId}
          aria-keyshortcuts={previewOpen ? "Escape" : undefined} onClick={() => setPreviewOpen(open => !open)}>
          {t("missions.fleet.previewTargets")} <span aria-hidden="true">{previewOpen ? "▴" : "▾"}</span>
        </button>}
        {previewOpen && !!chosen.length && !grouping && !selected && <FleetTargetPreview id={previewId}
          chosen={chosen} controlById={controlById} disabled={disabled} pinTargets={pinTargets} allPinned={allPinned} />}
      </>}
    </div>}
    <ProgressNotice failed={failed} retrying={retrying} recovered={recovered} retry={retry} cursor={cursor} />
    {cards.some(card => card.crew) && <DeskSymbols prefix={crewPrefix} />}
    <div className="fleet-cards" ref={grid} onKeyDown={onCardKeyDown}>
      {cards.map(({ m, attention, state, phase, check, hint, content, crew }, index) => {
        const checked = activeSelection?.ids.has(m.id);
        return <button type="button" className="fleet-card" key={m.id} data-card-id={m.id}
          ref={selectionRef(m.id, index)} data-card-index={index}
          data-progress-unavailable={check === "unavailable" || undefined}
          aria-keyshortcuts={failed ? progressKeys : undefined}
          data-state={attention ?? m.state} title={hint} aria-label={hint} tabIndex={m.id === current ? 0 : -1}
          aria-expanded={activeSelection ? undefined : selected === m.id} aria-controls={selected === m.id ? detailId : undefined}
          aria-pressed={checked}
          data-control-target={checked && !disabled ? controlById.get(m.id) : undefined}
          data-pin-target={checked && !grouping && (allPinned || !pins.has(m.id)) || undefined}
          onFocus={e => { focused.current = e.currentTarget; setCursor(m.id); }}
          onBlur={e => { if (e.relatedTarget) focused.current = null; }}
          onClick={() => activeSelection ? toggle(m.id) : onInspect(m)}>
          <span className="fleet-card-top">{crew}<b>{state}</b><span>{phase}</span>
            {activeSelection && <span className="fleet-card-check" aria-hidden="true">{checked ? "☑" : "☐"}</span>}
          </span>
          {content}
        </button>;
      })}
    </div>
    {next && <button type="button" className="fleet-more" ref={more} onKeyDown={onCardKeyDown}
      onFocus={event => {
        focused.current = event.currentTarget;
        const from = event.relatedTarget;
        moreOrigin.current = from instanceof HTMLButtonElement && from.parentElement === grid.current ? from : null;
      }}
      onBlur={event => {
        if (event.relatedTarget) {
          moreOrigin.current = null;
          focused.current = null;
        }
      }}
      onClick={() => {
        focusMore.current = true;
        setLimit(missions.indexOf(next, limit) + batchSize);
        setCursor(next.id);
      }}>{t("missions.fleet.showMore", { count: missions.length - visible.length })}</button>}
  </>;
});

export const MissionDashboard = memo(function MissionDashboard({
  missions, countUnknown, listedMissions, selected, onSelect, cliByBinding, onOpen, onDecision, onRepair, onModelChoice, onResult, onOffice, onCreate, filtered, refreshKey, groups, groupNames, roomSearch, roomRosterOrder,
  pins, onPinsChange, targetsCurrent, disabled, getControlTargets, controlNote, onControl, onControlChanged, view, onViewChange, detailId, inspectorOnly, saveViewDraft, cancelCardStep,
  onSelectionModeChange, initialDraft, readDashboard, pendingInspectionId, continuation,
}: Props) {
  const { t } = useI18n();
  const showOutput = useMissionUiStore(state => state.showFleetOutput);
  const progressSource = useFleetProgressSource(refreshKey);
  useEffect(() => {
    progressSource.reconcileSummaries(listedMissions);
  }, [progressSource, listedMissions]);
  const panel = useRef<HTMLElement>(null);
  const [pinChanged, setPinChanged] = useState(false);
  const [destinationChanged, setDestinationChanged] = useState(false);
  const focusedNavigation = useRef<HTMLDivElement | null>(null);
  const selectedId = selected?.id;
  const pinned = selectedId !== undefined && pins.has(selectedId);
  // 상세 버튼은 초점을 유지하므로 누른 사이 대상이나 고정 상태가 바뀌면 반대 동작을 실행하지 않는다.
  const pinAction = useMemo(() => ({ selectedId, pinned }), [selectedId, pinned]);
  const pinPointer = useRef<typeof pinAction | null>(null);
  const pinSpace = useRef<typeof pinAction | null>(null);
  const mode = inspectorOnly ? "cards" : view === "groups" && !onCreate ? "status" : view;
  const prioritized = useMemo(() => {
    const rows = mode === "spaces" ? arrangeRooms(missions, groups) : missions;
    return inspectorOnly ? rows : pinnedFirst(rows, pins);
  }, [missions, groups, mode, pins, inspectorOnly]);
  // 카드 화면과 진행률 구독은 해제하고, 다른 보기에서는 탐색 위치와 편집 중인 값만 보관한다.
  const readCards = useRef<CardReader>(null);
  const [cardDraft, setCardDraft] = useState(initialDraft?.cards ?? null);
  const pendingCardDraft = useRef<CardDraft | null>(null);
  useLayoutEffect(() => { pendingCardDraft.current = null; }, [cardDraft]);
  const readGroups = useRef<() => GroupBoardDraft | null>(null);
  const readSpaces = useRef<SpacesReader>(null);
  const [spacesDraft, setSpacesDraft] = useState(initialDraft?.spaces);
  useLayoutEffect(() => {
    if (!spacesDraft) return;
    const { placement, viewEditor, viewSearch, pinHistory } = spacesDraft;
    if (mode === "spaces") {
      if ((placement || viewEditor || viewSearch || pinHistory) && readSpaces.current) {
        setSpacesDraft({ ...spacesDraft, placement: undefined, viewEditor: undefined, viewSearch: undefined, pinHistory: undefined });
      }
      return;
    }
    const retained = retainRoomSelection(spacesDraft, missions);
    if (retained !== spacesDraft) setSpacesDraft(retained);
  }, [spacesDraft, mode, missions]);
  const [zone, setZone] = useState(initialDraft?.spaces?.zone);
  const viewStore = useRoomViewStore();
  const [roomViewId, setRoomViewId] = useState(initialDraft?.spaces?.roomViewId);
  const saved = mode === "spaces" ? viewStore.views?.find(v => v.id === roomViewId) : undefined;
  // A room opened from a different tab must remain reachable when returning to the floor.
  const activeView = saved && (!selectedId || saved.rooms.includes(selectedId)) ? saved : undefined;
  const viewIds = useMemo(() => activeView && new Set(activeView.rooms), [activeView]);
  const scoped = useMemo(() => viewIds ? prioritized.filter(m => viewIds.has(m.id)) : prioritized, [prioritized, viewIds]);
  const scopedSearch = useMemo(() => {
    if (!viewIds || !roomSearch) return roomSearch;
    return { ...roomSearch, canReveal: (id: string) => viewIds.has(id) && roomSearch.canReveal(id) };
  }, [viewIds, roomSearch]);
  useLayoutEffect(() => {
    if (mode === "spaces" && roomViewId && !activeView && viewStore.views) {
      setRoomViewId(undefined);
      setZone(undefined);
    }
  }, [mode, roomViewId, activeView, viewStore.views]);
  const chooseRoomView = useCallback((next?: RoomView, nextZone?: string) => {
    if (selected && ((next && !next.rooms.includes(selected.id)) ||
        (nextZone && nextZone !== roomZoneKey(selected, groupNames)))) onSelect(null);
    setRoomViewId(next?.id);
    setZone(nextZone);
  }, [selected, groupNames, onSelect]);
  const [instructionLog] = useState(createInstructionLog);
  const [instructionDrafts] = useState<InstructionDrafts>(() => new Map());
  // Build the directory from summaries only. Pagination and live reads start inside the chosen zone.
  const zones = useMemo(() => mode === "spaces" ? roomIndex(scoped, groupNames) : undefined,
    [mode, scoped, groupNames]);
  const requested = zone && zones ? zones.get(zone) : undefined;
  const focusedZone = requested && (!selected || requested.items.includes(selected)) ? requested : undefined;
  const mapMissions = focusedZone?.items ?? scoped;
  useLayoutEffect(() => {
    if (zone && zones?.size && !focusedZone) setZone(undefined);
  }, [zone, zones, focusedZone]);
  const chooseZone = useCallback((key?: string) => {
    if (selected && key && !zones?.get(key)?.items.includes(selected)) onSelect(null);
    setZone(key);
  }, [selected, zones, onSelect]);
  const readInspector = useRef<FleetInspectorReader>(null);
  const [resume, setResume] = useState<(FleetInspectorPosition & { focusRequest?: boolean; reply?: Decision }) | undefined>(initialDraft?.inspector);
  // 같은 관제에서 작업을 오갈 때만 위치를 보관한다. 실행·메모 본문이나 구독은 보관하지 않는다.
  const positions = useRef(new Map<string, FleetInspectorPosition>());
  useLayoutEffect(() => { positions.current.clear(); }, [refreshKey]);
  useLayoutEffect(() => {
    if (positions.current.size) {
      const visible = new Set(missions.map(m => m.id));
      for (const id of positions.current.keys()) if (!visible.has(id)) positions.current.delete(id);
    }
  }, [missions]);
  const rememberInspector = useCallback(() => {
    const previous = readInspector.current?.();
    if (!selectedId) return;
    const cache = positions.current;
    cache.delete(selectedId);
    if (previous?.missionId === selectedId) {
      cache.set(selectedId, previous);
      if (cache.size > 12) cache.delete(cache.keys().next().value!);
    }
  }, [selectedId]);
  const inspect = useCallback((m: Mission, request?: "first" | Decision) => {
    if (m.id !== selectedId) {
      const saved = positions.current.get(m.id);
      positions.current.delete(m.id);
      rememberInspector();
      setResume(request ? { ...saved, missionId: m.id,
        ...(request === "first" ? { focusRequest: true } : { reply: request }) } : saved);
    }
    onSelect(m.id);
  }, [selectedId, onSelect, rememberInspector]);
  useLayoutEffect(() => {
    // 상세가 마운트될 때 한 번만 전달하고 이후의 수동 탐색과 분리한다.
    if (resume && (selectedId || resume.missionId !== pendingInspectionId)) setResume(undefined);
  }, [resume, selectedId, pendingInspectionId]);
  useImperativeHandle(readDashboard, () => ({
    rememberInspector,
    checkList(items: readonly Mission[]) {
      progressSource.checkList(items);
      if (readCards.current) return readCards.current.checkList(items);
      // 다른 보기에서 바로 작업 목록으로 전환해도 중간에 제외된 카드를 복원하지 않는다.
      const current = pendingCardDraft.current ?? cardDraft;
      if (!current) return;
      const retained = retainCardSelection(current, items);
      if (retained === current) return;
      pendingCardDraft.current = retained;
      setCardDraft(retained);
    },
    // 탭·오피스 이동에서는 스크롤 대조용 ID 목록과 편집 초안을 만들거나 보관하지 않는다.
    position() {
      const current = readCards.current ?? cardDraft;
      const cards = current && (current.limit !== batchSize || current.cursor)
        ? { limit: current.limit, cursor: current.cursor } : undefined;
      const spaces = readSpaces.current ?? spacesDraft;
      const inspector = readInspector.current?.();
      if (!cards && !spaces && !inspector) return;
      return {
        cards,
        inspector,
        spaces: spaces && { limit: spaces.limit, cursor: spaces.cursor, side: spaces.side, zoom: spaces.zoom,
          zone: spaces.zone, roomViewId: spaces.roomViewId, attentionReturn: spaces.attentionReturn,
          attentionMarks: spaces.attentionMarks, unreviewedOnly: spaces.unreviewedOnly || undefined },
      };
    },
    draft() {
      return {
        cards: readCards.current ? readCards.current.draft() : pendingCardDraft.current ?? cardDraft,
        groups: readGroups.current?.() ?? null,
        spaces: readSpaces.current?.draft() ?? spacesDraft,
        inspector: readInspector.current?.(),
      };
    },
  }), [cardDraft, spacesDraft, progressSource, rememberInspector]);
  useLayoutEffect(() => {
    if (!cardDraft) return;
    if (!inspectorOnly && mode === "cards" && readCards.current) {
      // 목록을 기다리는 동안 카드가 아직 마운트되지 않았다면 복귀 위치를 유지한다.
      setCardDraft(null);
      return;
    }
    // 다른 보기에서 검색을 지워도 그 전에 제외된 작업은 다시 선택하지 않는다.
    const retained = retainCardSelection(cardDraft, missions);
    if (retained !== cardDraft) setCardDraft(retained);
  }, [cardDraft, mode, missions, inspectorOnly]);
  // A focused zone is already ordered. Keep previous/next and reply shortcuts in the same scope.
  const navigationZones = selected && !focusedZone ? zones : undefined;
  const { ordered, laneLayout, groupClusters, roomOrder } = useMemo(
    () => missionMapLayout(mode, mapMissions, groups, navigationZones), [mode, mapMissions, groups, navigationZones]);
  const fallbackTitle = t("missions.tabTitle");
  // 상세에서는 아직 화면에 그리지 않은 카드까지 이동할 수 있다.
  const destinations = selected ? ordered : null;
  const duplicates = useMemo(() => destinations && repeatedMissionTitles(destinations, fallbackTitle),
    [destinations, fallbackTitle]);
  const context = (m: Mission) => duplicates?.has(m.title || fallbackTitle)
    ? `${m.repository_path} · ${m.id}` : m.repository_path;
  // 누른 동안 순서나 상세 작업이 바뀌어도 다른 작업으로 이동하지 않는다. 같은 ID의 요약 갱신은 허용한다.
  const guardDestination = (destination?: Mission) => ({
    actionKey: selectedId,
    targets: destination ? [destination] : [],
    onTargetsChanged: () => setDestinationChanged(true),
  });
  const destinationProps = (m?: Mission) => {
    const title = m?.title || fallbackTitle;
    const description = !m ? undefined : duplicates?.has(title) ? `${title} · ${context(m)}` : title;
    return {
      ...guardDestination(m), title: description, "aria-description": description, "aria-disabled": !m,
      onClick: () => { if (m) inspect(m); },
    };
  };
  const position = selected ? ordered.indexOf(selected) : -1;
  const previousMission = ordered[position - 1];
  const nextMission = position >= 0 ? ordered[position + 1] : undefined;
  const { nextAttention, nextRequestTeam } = useMemo(() => {
    let nextAttention: Mission | undefined;
    let nextRequestTeam: Mission | undefined;
    for (let step = 1; position >= 0 && step < ordered.length; step++) {
      const other = ordered[(position + step) % ordered.length];
      const reason = fleetAttention(other);
      if (reason) nextAttention ??= other;
      if (reason === "decision" && other.state !== "stopping") {
        nextRequestTeam = other;
        break;
      }
    }
    return { nextAttention, nextRequestTeam };
  }, [position, ordered]);
  useLayoutEffect(() => {
    setPinChanged(false);
    setDestinationChanged(false);
    const node = panel.current;
    if (!selectedId || !node) {
      pinPointer.current = pinSpace.current = null;
      return;
    }
    node.scrollTop = 0;
    if (!node.contains(document.activeElement)) node.focus();
  }, [selectedId]);
  useLayoutEffect(() => {
    // 실시간 갱신으로 탐색 버튼이 사라져도 현재 상세에서 키보드 조작을 이어간다.
    if (!focusedNavigation.current || focusedNavigation.current.isConnected) return;
    focusedNavigation.current = null;
    if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true });
  }, [selectedId, ordered.length]);
  // 확정을 기다리거나 확정한 작업은 결과를 보려고 연다. 팀 관제를 거치지 않고 바로 간다.
  const hasResult = selected && (fleetAttention(selected) === "acceptance" || selected.state === "completed");
  const inspector = selected && (
    <aside ref={panel} id={detailId} className="fleet-inspector" tabIndex={-1}
      aria-label={selected.title || fallbackTitle} aria-describedby={detailId + "-context"}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" && event.repeat && event.target instanceof HTMLButtonElement) {
          event.preventDefault();
          return;
        }
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || ordered.length < 2) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        if (event.target !== event.currentTarget &&
          !(event.target instanceof HTMLButtonElement && event.target.closest(".fleet-navigate"))) return;
        event.preventDefault();
        const destination = event.key === "ArrowLeft" ? previousMission : nextMission;
        if (destination && !event.repeat) inspect(destination);
      }}>
      <div className="mission-fleet-toolbar">
        <strong>{t("missions.fleet.inspect")}</strong>
        <button type="button" data-pin aria-pressed={pinned}
          aria-describedby={pinChanged ? detailId + "-pin-changed" : undefined}
          onPointerDown={event => { if (event.button === 0) pinPointer.current = pinAction; }}
          onPointerCancel={() => { pinPointer.current = null; }}
          onKeyDown={event => {
            if (event.key === " " && !event.repeat) pinSpace.current = pinAction;
          }}
          onBlur={() => { pinSpace.current = null; }}
          onClick={event => {
            const press = event.detail > 0 ? pinPointer : pinSpace;
            const start = press.current;
            press.current = null;
            if (start && start !== pinAction) return;
            const current = targetsCurrent([selected]);
            setPinChanged(!current);
            if (current) onPinsChange([selected.id], !pinned);
          }}>{t(pinned ? "missions.fleet.unpin" : "missions.fleet.pin")}</button>
        <button type="button" onClick={() => onSelect(null)}>{t("missions.common.close")}</button>
      </div>
      {pinChanged && <p id={detailId + "-pin-changed"} role="status">{t("missions.fleet.selectionNotSaved")}</p>}
      {ordered.length > 1 && <div className="fleet-navigate" role="group" aria-label={t("missions.fleet.inspect")}
        onFocus={event => { focusedNavigation.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedNavigation.current = null; }}>
        <FleetBatchButton aria-label={t("missions.fleet.previousMission")}
          aria-keyshortcuts="ArrowLeft" {...destinationProps(previousMission)}>←</FleetBatchButton>
        <span>{position + 1} / {ordered.length}</span>
        <FleetBatchButton aria-label={t("missions.fleet.nextMission")}
          aria-keyshortcuts="ArrowRight" {...destinationProps(nextMission)}>→</FleetBatchButton>
        <FleetBatchButton data-next-attention {...destinationProps(nextAttention)}>
          {t("missions.fleet.nextAttention")}
          {nextAttention && <bdi aria-hidden="true">{nextAttention.title || fallbackTitle}</bdi>}
        </FleetBatchButton>
      </div>}
      {destinationChanged && <p role="status">{t("missions.fleet.destinationChanged")}</p>}
      <div aria-live="polite" aria-atomic="true">
        <h3 dir="auto">{selected.title || fallbackTitle}</h3>
        <span className="muted" id={detailId + "-context"} dir="auto">{context(selected)}</span>
      </div>
      <div className="fleet-inspector-actions">
        {hasResult && <FleetBatchButton className="primary" data-open-result {...guardDestination(selected)} onClick={() => onResult(selected)}>
          {t("missions.fleet.openResult")} →
        </FleetBatchButton>}
        <FleetBatchButton className={hasResult ? undefined : "primary"} title={t("missions.fleet.boardHint")} aria-describedby={detailId + "-board"} {...guardDestination(selected)} onClick={() => onOpen(selected)}>
          {t("missions.workspace.board")} →
        </FleetBatchButton>
        <FleetBatchButton title={t("missions.fleet.officeHint")} aria-describedby={detailId + "-office"} {...guardDestination(selected)} onClick={() => onOffice(selected)}>
          {t("missions.office.title")}
        </FleetBatchButton>
        <small hidden id={detailId + "-board"}>{t("missions.fleet.boardHint")}</small>
        <small hidden id={detailId + "-office"}>{t("missions.fleet.officeHint")}</small>
      </div>
      <FleetInspectorControls mission={selected} disabled={disabled} note={controlNote} getControlTargets={getControlTargets}
        onControl={onControl} onControlChanged={onControlChanged} focusPanel={() => panel.current?.focus({ preventScroll: true })} />
      <div className="mission-fleet-toolbar fleet-inspector-options">
        <span>{t("missions.fleet.duration")} · {formatElapsedTime(selected.active_time_ms)}</span>
        <FleetOutputToggle />
      </div>
      <InspectorExecutionCounts key={selected.id} mission={selected} refreshKey={refreshKey}
        continuation={continuation}
        initialPosition={resume} readPosition={readInspector}
        initialReview={resume?.missionId === selected.id ? resume.reply : undefined}
        focusRequest={resume?.missionId === selected.id && resume.focusRequest}
        afterRequests={nextRequestTeam && <FleetBatchButton data-next-request-team={nextRequestTeam.id}
          {...destinationProps(nextRequestTeam)} onClick={() => {
            if (targetsCurrent([nextRequestTeam])) inspect(nextRequestTeam, "first");
            else setDestinationChanged(true);
          }}>
          {t("missions.fleet.nextRequestTeam")} · <bdi>{nextRequestTeam.title || fallbackTitle}</bdi> →
        </FleetBatchButton>}
        canReview={() => {
          if (targetsCurrent([selected])) return true;
          setDestinationChanged(true);
          return false;
        }}
        onModelChoice={onModelChoice && (target => {
          if (targetsCurrent([selected]) && target.mission_id === selected.id) onModelChoice(selected, target);
          else setDestinationChanged(true);
        })}
        onRepair={onRepair && (taskId => {
          if (targetsCurrent([selected])) onRepair(selected, taskId);
          else setDestinationChanged(true);
        })}
        onDecision={onDecision && (id => {
          if (targetsCurrent([selected])) onDecision(selected, id);
          else setDestinationChanged(true);
        })}
        primaryClis={primaryCliNames(selected, cliByBinding)} showOutput={showOutput} />
    </aside>
  );
  const map = <MissionMap missions={prioritized} countUnknown={countUnknown} pins={pins} cliByBinding={cliByBinding} filtered={filtered} inspectedId={selectedId}
    laneLayout={laneLayout} groupClusters={groupClusters}
    view={view} onViewChange={onViewChange} onCreate={onCreate} onOpen={inspect}
    replyShortcuts={onDecision && <FleetReplyShortcuts missions={mapMissions} selectedId={selectedId} resume={(mission, reply) => {
      inspect(mission, targetsCurrent([mission]) ? reply : undefined);
    }} />}
    initialBoardDraft={initialDraft?.groups} readBoardDraft={readGroups}
    inspectorOnly={inspectorOnly} saveViewDraft={saveViewDraft} onLeaveCards={() => setCardDraft(readCards.current?.draft() ?? null)}
    onLeaveSpaces={() => { if (readSpaces.current) setSpacesDraft(readSpaces.current.draft()); }}
    spaces={<FleetSpaces missions={mapMissions} pins={pins} cliByBinding={cliByBinding} groupNames={groupNames} selected={selectedId}
      zones={zones} zone={focusedZone ? zone : undefined} chooseZone={chooseZone} roomSearch={scopedSearch} roomRosterOrder={roomRosterOrder}
      viewScope={{ store: viewStore, active: activeView, candidates: prioritized, count: scoped.length, choose: chooseRoomView }}
      instructionDrafts={instructionDrafts} instructionLog={instructionLog} cancelStep={cancelCardStep}
      onCreate={onCreate} targetsCurrent={targetsCurrent} disabled={disabled}
      refreshKey={refreshKey} onOpen={inspect} onOffice={onOffice} detailId={detailId}
      roomOrder={roomOrder} draft={spacesDraft} readDraft={readSpaces} />}
    cards={<MissionCards missions={prioritized} cliByBinding={cliByBinding} selected={selectedId} groupNames={groupNames}
      draft={cardDraft} readDraft={readCards} cancelCardStep={cancelCardStep} onSelectionModeChange={onSelectionModeChange}
      pins={pins} onPinsChange={onPinsChange} targetsCurrent={targetsCurrent} refreshKey={refreshKey} disabled={disabled}
      getControlTargets={getControlTargets} onControl={onControl} onControlChanged={onControlChanged}
      canGroup={!!onCreate} onInspect={inspect} detailId={detailId} />}
    inspector={inspector} />;
  return <FleetProgressContext.Provider value={progressSource}>{map}</FleetProgressContext.Provider>;
});
