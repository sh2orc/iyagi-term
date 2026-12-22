import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref, type RefObject } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { missionTitleIds, type LabelTranslate } from "./labels";
import type { compareRoomLayouts, RoomSlot } from "./roomPlacementHistory";
import { filterPositions, positionDifference, positionFilters, type PlacementPosition, type PositionFilter } from "./roomPlacementPlan";
import { changeKind, filterLayoutRows, indexLayoutRoutes, restoreFilters, type RestoreFilter } from "./roomLayoutFilter";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";
import { historyPage, historyPageSize, useHistoryList } from "./useHistoryList";
import { compareSelection } from "./roomSelectionHistory";
import { OrderReferencePanel, focusEditedNeighbour, type ReferenceOrders, type ReferenceOrder } from "./OrderReferencePanel";
import { usePlacementList, type FindPlacementRoom } from "./usePlacementList";

export type { FindPlacementRoom };
export type PlacementRoom = { mission: Mission; key: string; label: string; position?: number };
type LayoutRow = {
  room: PlacementRoom;
  from?: RoomSlot;
  to?: RoomSlot;
  floor?: PlacementPosition;
  floorOnly?: number;
};
type Impact = ReturnType<typeof compareRoomLayouts>;

function slotLabel(t: LabelTranslate, slot?: RoomSlot) {
  if (!slot) return t("missions.space.historyRepository");
  return slot.position === undefined ? t("missions.space.historyAuto", { name: slot.group.name })
    : t("missions.space.historyPosition", { name: slot.group.name, position: slot.position });
}

function destinationLabel(t: LabelTranslate, floor: PlacementPosition, name: string, savedOrder: boolean) {
  if (!savedOrder) return t("missions.space.floorSlot", { saved: floor.saved, name });
  if (floor.position === undefined) return name;
  return t("missions.space.savedSlot", { position: floor.position, name });
}

export function useLayoutChanges(rooms: ReadonlyMap<string, PlacementRoom>, ids: readonly string[], impact?: Impact,
  { destinationOrder, shifted }: { destinationOrder?: readonly string[]; shifted?: ReadonlyMap<string, number> } = {}) {
  const { rows, hidden } = useMemo(() => {
    const rows: LayoutRow[] = [];
    const hidden: string[] = [];
    if (impact) {
      const unchanged = new Set(ids);
      for (const { id, from, to } of impact.changes) {
        unchanged.delete(id);
        const room = rooms.get(id);
        if (room) rows.push({ room, from, to });
        else hidden.push(id);
      }
      if (shifted) for (const [id, floorOnly] of shifted) {
        unchanged.delete(id);
        const room = rooms.get(id);
        if (room) rows.push({ room, floorOnly });
      }
      // Keep referenced rooms reachable even if their own position does not change.
      for (const id of unchanged) {
        const room = rooms.get(id);
        if (room) rows.push({ room });
      }
    } else {
      for (const id of ids) {
        const room = rooms.get(id);
        if (room) rows.push({ room });
        else hidden.push(id);
      }
    }
    if (!destinationOrder) return { rows, hidden };
    // Interleave unchanged anchors and selected rooms at their proposed positions.
    // Changes in the source groups follow the destination in their original order.
    const remaining = new Map(rows.map(row => [row.room.mission.id, row]));
    const ordered: typeof rows = [];
    for (const id of destinationOrder) {
      const row = remaining.get(id);
      if (!row) continue;
      ordered.push(row);
      remaining.delete(id);
    }
    return { rows: ordered.concat([...remaining.values()]), hidden };
  }, [impact, ids, rooms, destinationOrder, shifted]);
  return { rows, hidden, impact };
}

// This list has its own search, page and return target. It never receives the
// placement editor or reference controls from the surrounding preview.
function ReorderChanges({ current, target, rooms, find, review }: {
  review: ReferenceOrders["review"];
  current: ReadonlySet<string>;
  target: ReadonlySet<string>;
  rooms: ReadonlyMap<string, PlacementRoom>;
  find: FindPlacementRoom;
}) {
  const { ids, order, before, difference } = useMemo(() => compareSelection(current, target), [current, target]);
  const changes = useLayoutChanges(rooms, ids);
  return <RoomLayoutChanges changes={changes} choiceOrder={order} choiceCurrent={before}
    moving={difference} narrowed find={find} revision={target} readSearch={review.readSearch}
    initial={review.open && review.search(review.open)} />;
}

type Place = { id: string; index: number };
type Places = { latest: Place; byScope: ReadonlyMap<string, Place> };
export type PlacementOrder = "changes" | "saved" | "floor";
export type ComparisonOrigin = { order: ReferenceOrder; referenceId: string };
export type ReturnToPreview = (id: string, origin?: ComparisonOrigin) => void;
export type SelectionEditor = {
  edit: (id: string, referenceId?: string, order?: ReferenceOrder) => void;
  clearReference: (eligible?: ReadonlySet<string>) => void;
};
type PreviewList = PlacementOrder | "selection";
type ListSearch = {
  query: string;
  useCurrentNumber?: boolean;
  useSelectionNumber?: boolean;
  comparison?: PositionFilter;
  restoreFilter?: RestoreFilter;
  route?: string;
  all?: Places;
  results?: Places;
};

const hasNumber = (query: string) => /(?:^| )#\d+(?: |$)/.test(query);
export type LayoutSearch = Partial<Record<PreviewList, ListSearch>> & {
  paused?: { view: PreviewList; route: string; narrowed: boolean; includeNeighbours: boolean };
  expandedRoute?: string;
  orderReferenceId?: string;
  compareReference?: boolean;
};

export function RoomLayoutChanges({ changes, find, moving, anchorId, revision, narrowed, initial, readSearch,
  view, destination, switchOrder, leaving, choiceOrder, choiceCurrent, step, zone, restoration, currentSlots, projectedPositions, pins,
  placementRoutes, selectionOrder, referenceOrders, incomingOnly, orderEditor, focusSelection }: {
  changes: ReturnType<typeof useLayoutChanges>;
  find: FindPlacementRoom;
  moving?: ReadonlySet<string>;
  leaving?: ReadonlySet<string>;
  selectionOrder?: ReadonlyMap<string, number>;
  referenceOrders?: ReferenceOrders;
  incomingOnly?: boolean;
  orderEditor?: RefObject<SelectionEditor | null>;
  focusSelection?: Ref<ReturnToPreview>;
  choiceOrder?: ReadonlyMap<string, number>;
  choiceCurrent?: ReadonlyMap<string, number>;
  currentSlots?: ReadonlyMap<string, RoomSlot>;
  projectedPositions?: ReadonlyMap<string, number>;
  placementRoutes?: { index: ReturnType<typeof indexLayoutRoutes>; selected: string; choose: (value: string) => void };
  pins?: ReadonlySet<string>;
  restoration?: {
    direct: ReadonlySet<string>;
    readFocus: Ref<() => string | undefined>;
  };
  step?: number;
  zone?: string;
  anchorId?: string;
  revision: unknown;
  narrowed?: boolean;
  view?: PreviewList;
  switchOrder?: (order: PlacementOrder) => void;
  destination?: string;
  initial?: LayoutSearch;
  readSearch?: Ref<LayoutSearch>;
}) {
  const { t } = useI18n();
  const { rows, hidden, impact } = changes;
  const fallback = t("missions.tabTitle");
  // Keep duplicate labels stable when a search or the moving-room toggle hides one of them.
  const suffixes = useMemo(() => missionTitleIds(rows.map(item => item.room.mission), fallback), [rows, fallback]);
  // A number in saved order and the same number on the floor can identify different rooms.
  const [searches, setSearches] = useState<LayoutSearch>(initial ?? {});
  // The selection reference can be on another page or route. It is independent of
  // the destination group's insertion anchor, which is never part of the moving set.
  const selectionRooms = referenceOrders?.selection;
  const canReference = !!selectionRooms && selectionRooms.length > 2 && (!incomingOnly || (moving?.size ?? 0) > 1);
  const referencePanel = useRef<HTMLDivElement>(null);
  function eligiblePosition(id: string) {
    return canReference && (!incomingOnly || moving?.has(id)) ? selectionOrder?.get(id) : undefined;
  }
  const referenceId = searches.orderReferenceId;
  const referencePosition = referenceId ? eligiblePosition(referenceId) : undefined;
  const reference = useMemo(() => {
    if (!referencePosition || !selectionRooms) return;
    const room = selectionRooms[referencePosition - 1];
    if (!room || room.id !== referenceId) return;
    const suffix = missionTitleIds(selectionRooms, fallback).get(room.id);
    const name = (room.title || fallback) + (suffix ? " · " + suffix : "");
    return { id: room.id, position: referencePosition, label: t("missions.space.orderReferenceName", { position: referencePosition, name }) };
  }, [selectionRooms, referenceId, referencePosition, fallback, t]);
  const resetReview = referenceOrders?.review.reset;
  const setReference = useCallback((id?: string) => {
    resetReview?.();
    orderEditor?.current?.clearReference();
    setSearches(state => ({ ...state, orderReferenceId: id, compareReference: id ? state.compareReference : false }));
  }, [orderEditor, resetReview]);
  useLayoutEffect(() => {
    if (referenceId && !reference) setReference();
    // The reference can still be moving while the edited neighbour no longer is.
    else if (reference && incomingOnly) orderEditor?.current?.clearReference(moving);
  }, [referenceId, reference, setReference, incomingOnly, moving, orderEditor]);
  const listKey = view ?? "changes";
  const searchState = searches[listKey];
  const pendingRoom = useRef<{ view: PreviewList; id: string } | null>(null);
  const pause = searches.paused;
  const paused = !!pause && pause.view === listKey && pause.route === (placementRoutes?.selected ?? "") && pause.narrowed === !!narrowed;
  const includeNeighbours = paused && pause.includeNeighbours;
  const onlyMoving = narrowed && !includeNeighbours;
  const query = paused ? "" : searchState?.query ?? "";
  const savedOrder = view === "saved";
  const numbered = savedOrder || view === "floor";
  const comparison = numbered && !paused ? searchState?.comparison ?? "all" : "all";
  const comparing = comparison !== "all";
  const direct = restoration?.direct;
  const restoreFilter = direct ? searchState?.restoreFilter ?? "all" : "all";
  const needle = foldMissionSearch(query.trim());
  const numberQuery = hasNumber(needle);
  const basis = !numberQuery ? undefined
    : selectionOrder && (view === "selection" || searchState?.useSelectionNumber) ? "selection"
    : projectedPositions || choiceCurrent ? (searchState?.useCurrentNumber ? "current" : "projected") : undefined;
  const useCurrentNumber = basis === "current";
  const useSelectionNumber = basis === "selection";
  const scoped = useMemo(() => {
    if (!zone && !onlyMoving) return rows;
    return rows.filter(({ room }) => (!zone || room.key === zone) &&
      (!onlyMoving || room.mission.id === anchorId || moving?.has(room.mission.id)));
  }, [rows, zone, onlyMoving, anchorId, moving]);
  // Only index visible rooms. Hidden IDs belong to the apply guard, never the search.
  const searching = !!needle;
  const texts = useMemo(() => searching ? scoped.map(({ room: { mission, label }, from, to }) => {
    // Pair a group and #number from the same side of a move. Text-only searches
    // can still find a room by either group.
    const groups = basis === "current" ? label : basis === "projected" ? to?.group.name ?? label
      : [label, from?.group.name, to?.group.name, destination].join(" ");
    return foldMissionSearch([mission.title || fallback, mission.id, mission.repository_path, groups].join(" "));
  }) : undefined, [scoped, fallback, searching, destination, basis]);
  const results = useMemo(() => {
    if (!texts) return scoped;
    if (choiceOrder || selectionOrder || numbered || projectedPositions || currentSlots) {
      const match = fleetSearchFilter(needle);
      return scoped.filter(({ room, floor }, i) => {
        const id = room.mission.id;
        // Only group cards carry a floor number. Repository rows also have a
        // roster index, but it is not a searchable floor position.
        const slot = useSelectionNumber ? selectionOrder?.get(id)
          : choiceOrder ? (useCurrentNumber ? choiceCurrent : choiceOrder)?.get(id)
          : useCurrentNumber || currentSlots ? (room.key.startsWith("group:") ? room.position : undefined)
          : projectedPositions ? projectedPositions.get(id)
          : savedOrder ? floor?.saved : floor?.position;
        return match({ slot: slot?.toString(), searchText: texts[i] });
      });
    }
    const words = needle.split(" ");
    return scoped.filter((_, i) => words.every(word => texts[i].includes(word)));
  }, [scoped, texts, needle, choiceOrder, choiceCurrent, numbered, savedOrder, projectedPositions, currentSlots,
    useCurrentNumber, selectionOrder, useSelectionNumber]);
  // Placement routes cover all three orders. History has its own routes for each step.
  const historyRoutes = useMemo(() => direct ? indexLayoutRoutes(rows) : undefined, [direct, rows]);
  const routeIndex = placementRoutes?.index ?? historyRoutes;
  const route = placementRoutes?.selected ?? (historyRoutes ? searchState?.route ?? "" : "");
  const positions = useMemo(() => numbered ? filterPositions(results, comparison, routeIndex && {
    selected: route, keyOf: row => routeIndex.byRoom.get(row.room.mission.id)!,
  }) : undefined, [numbered, results, comparison, routeIndex, route]);
  const effects = useMemo(() => !numbered && routeIndex && (direct || route || routeIndex.routes.size > 1)
    ? filterLayoutRows(results, routeIndex, route, restoreFilter, direct, leaving) : undefined,
    [numbered, results, routeIndex, route, restoreFilter, direct, leaving]);
  const routeResults = positions ?? effects;
  const filtered = routeResults?.matches ?? results;
  const totals = routeIndex?.routes.get(route);
  const routeTotal = listKey === "selection" ? 0 : totals?.[listKey] ?? 0;
  const filterScope = JSON.stringify([step, zone, !!onlyMoving, listKey, paused, comparison, restoreFilter, basis, route]);
  // Stay inside this order's visible roster. The saved layout also contains hidden IDs.
  const canExpand = !zone && !paused && routeTotal > filtered.length;
  const expanded = canExpand && searches.expandedRoute === filterScope;
  const matches = useMemo(() => expanded && routeIndex
    ? rows.filter(({ room }) => routeIndex.byRoom.get(room.mission.id) === route)
    : filtered, [expanded, routeIndex, rows, route, filtered]);
  const last = historyPage(matches.length - 1);
  // Temporary visits have a separate bookmark from both the search and the unfiltered list.
  const scope = expanded ? JSON.stringify(["route", step, listKey, route]) : filterScope;
  const placeKey = searching && !expanded ? "results" : "all";
  const places = searchState?.[placeKey];
  const saved = places?.byScope.get(scope);
  // Follow a room into an unvisited comparison only if it is still visible there.
  const place = saved ?? (choiceOrder ? places?.latest : undefined);
  const activeIndex = useMemo(() => {
    if (!place) return -1;
    if (matches[place.index]?.room.mission.id === place.id) return place.index;
    return matches.findIndex(({ room }) => room.mission.id === place.id);
  }, [matches, place]);
  const activeRow = matches[activeIndex];
  const active = activeRow?.room.mission.id;
  // Never follow a stale bookmark, an unchanged reference, or a room leaving the overview.
  const focusId = active && changeKind(activeRow, direct) && !leaving?.has(active) ? active : undefined;
  useImperativeHandle(restoration?.readFocus, () => () => focusId, [focusId]);
  const fallbackIndex = view ? 0 : (saved?.index ?? 0);
  const positionToShow = activeIndex >= 0 ? activeIndex : fallbackIndex;
  const index = Math.min(historyPage(positionToShow), last);
  function remember(position: number) {
    const id = matches[position]?.room.mission.id;
    if (!id) return;
    const key = placeKey;
    setSearches(state => {
      const entry: ListSearch = state[listKey] ?? { query: "" };
      const previous = entry[key];
      const current = previous?.byScope.get(scope);
      if (current && current === previous?.latest && current.id === id && current.index === position) return state;
      const latest = { id, index: position };
      const places = { latest, byScope: new Map(previous?.byScope).set(scope, latest) };
      return { ...state, [listKey]: { ...entry, [key]: places } };
    });
  }
  const targets = direct ?? moving;
  const firstMoving = useMemo(() => last > 0 && targets
    ? matches.findIndex(({ room }) => targets.has(room.mission.id)) : -1, [last, targets, matches]);
  const comparisonLabel = (value: PositionFilter) => t(`missions.space.numberComparison.${value}`);
  const pausedFilter = paused ? searchState?.comparison : undefined;
  const pausedConditions = [
    includeNeighbours && t(anchorId ? "missions.space.onlyBlock" : "missions.space.onlyMoving"),
    pausedFilter && pausedFilter !== "all" && comparisonLabel(pausedFilter),
  ].filter(Boolean);
  const counts = { count: matches.length, total: scoped.length };
  let summary: string | undefined;
  if (expanded) {
    summary = t("missions.space.wholeRouteSummary", { count: routeTotal });
  } else if (includeNeighbours) {
    summary = t("missions.space.showingNeighbours", { count: matches.length });
  } else if (route && placementRoutes) {
    if (totals && view && view !== "selection" && totals[view] === 0) {
      summary = t(!totals.saved ? "missions.space.routeChangesOnly"
        : view === "floor" ? "missions.space.routeOutsideFloor" : "missions.space.routeNoChanges");
    } else {
      summary = t(matches.length ? "missions.space.placementRouteMatches" : "missions.space.noPlacementRouteMatches", counts);
    }
  } else if (restoreFilter !== "all" || route) {
    summary = t(matches.length ? "missions.space.restoreMatches" : "missions.space.noRestoreMatches", counts);
  } else if (comparing) {
    summary = t(matches.length ? "missions.space.numberMatches" : "missions.space.noNumberMatches", counts);
  } else if (searching) {
    summary = t(choiceOrder ? "missions.space.choicePreviewMatches" : "missions.space.layoutMatches", counts);
  }
  if (summary && !expanded && (basis || currentSlots) && numberQuery) {
    const basisLabel = t(choiceCurrent ? (useCurrentNumber ? "missions.space.currentChoiceBasis" : "missions.space.comparedChoiceBasis")
      : useSelectionNumber ? "missions.space.selectionNumberBasis"
      : useCurrentNumber || currentSlots ? "missions.space.currentNumberBasis"
      : restoration ? "missions.space.restoredNumberBasis" : "missions.space.plannedNumberBasis");
    summary = basisLabel + " · " + summary;
  }
  const numberMenu = positions && (rows.length > 0 || comparing) && <select
    className="fleet-position-filter" aria-label={t("missions.space.compareNumbers")}
    data-filtered={(!expanded && comparing) || undefined} value={comparison}
    onChange={event => compare(event.target.value as PositionFilter)}>
    {positionFilters.map(value => (value !== "outside" || savedOrder) && <option key={value} value={value}>
      {comparisonLabel(value)} · {positions.counts[value]}
    </option>)}
  </select>;
  // Row focus changes the bookmark frequently. Reuse the options until counts change.
  const routeOptions = useMemo(() => {
    if (!routeIndex || !routeResults || (routeIndex.routes.size < 2 && !route)) return;
    const home = t("missions.space.historyRepository");
    return Array.from(routeIndex.routes, ([key, { from, to }]) => {
      const name = from === to ? t("missions.space.withinGroup", { name: from ?? home })
        : (from ?? home) + " → " + (to ?? home);
      return <option key={key} value={key}>{name} · {routeResults.routeCounts.get(key) ?? 0}</option>;
    });
  }, [routeIndex, routeResults, route, t]);
  const missingRoute = !!route && !routeIndex?.routes.has(route);
  const routeMenu = routeOptions && routeResults && <select className="fleet-layout-route"
    aria-label={t("missions.space.layoutRoute")} data-filtered={!!route || undefined}
    value={missingRoute ? "missing" : route} onChange={event => chooseRoute(event.target.value)}>
    <option value="">{t("missions.space.allLayoutRoutes")} · {routeResults.total}</option>
    {missingRoute && <option value="missing">{t("missions.space.routeUnavailable")} · 0</option>}
    {routeOptions}
  </select>;
  const restoreMenu = direct && effects && (rows.length > 0 || restoreFilter !== "all") && <select className="fleet-restore-filter"
    aria-label={t("missions.space.restoreFilter")} data-filtered={(!expanded && restoreFilter !== "all") || undefined}
    value={restoreFilter} onChange={event => filterRestoration(event.target.value as RestoreFilter)}>
    {restoreFilters.map(value => <option key={value} value={value}>
      {t(`missions.space.restoreFilter.${value}`)} · {effects.counts[value]}
    </option>)}
  </select>;
  const filter = routeMenu || restoreMenu || numberMenu ? {
    control: <>{routeMenu}{restoreMenu}{numberMenu}</>,
    clear: comparing ? () => compare("all") : route ? () => chooseRoute("")
      : restoreFilter !== "all" ? () => filterRestoration("all") : undefined,
  } : undefined;
  const { start, list, navigate, controls, goTo } = useHistoryList({
    count: matches.length, page: index, scope, revision: view ? revision : undefined, move: remember,
    query, search, filter, searchable: rows.length > 6 || !!choiceOrder || !!selectionOrder || numbered || !!filter ||
      (!!(currentSlots || projectedPositions) && rows.length > 0),
    label: t(choiceOrder ? "missions.space.choicePreviewSearch"
      : useSelectionNumber || view === "selection" ? "missions.space.selectionNumberSearch"
      : currentSlots || useCurrentNumber ? "missions.space.currentFloorSearch" : restoration ? "missions.space.restoreFloorSearch"
      : savedOrder ? "missions.space.savedSearch" : numbered || projectedPositions ? "missions.space.floorSearch" : "missions.space.layoutSearch"),
    summary,
    expand: canExpand && !expanded ? {
      label: t("missions.space.showWholeRoute", { count: routeTotal }),
      show: () => setSearches(state => ({ ...state, expandedRoute: filterScope })),
    } : undefined,
    selectionBasis: selectionOrder && numberQuery && view !== "selection" && !expanded ? {
      pressed: useSelectionNumber,
      toggle: () => setSearches(state => ({ ...state, [listKey]: {
        ...state[listKey], query, useSelectionNumber: !useSelectionNumber,
      } })),
    } : undefined,
    switchBasis: basis && !useSelectionNumber && !expanded ? {
      label: t(!useCurrentNumber ? "missions.space.searchCurrentNumber"
        : choiceCurrent ? "missions.space.searchComparedChoice"
        : restoration ? "missions.space.searchRestoredNumber" : "missions.space.searchPlannedNumber"),
      toggle: () => setSearches(state => ({ ...state, [listKey]: {
        ...state[listKey], query, useCurrentNumber: !useCurrentNumber,
      } })),
    } : undefined,
    jump: firstMoving >= 0 ? { position: firstMoving,
      label: t(direct ? "missions.space.jumpDirect" : choiceOrder ? "missions.space.jumpChoiceChange" : "missions.space.jumpMoving") } : undefined,
    resume: expanded ? {
      label: t("missions.space.resumeRouteFilters", { count: filtered.length }),
      restore: () => setSearches(state => ({ ...state, expandedRoute: undefined })),
    } : paused ? {
      label: pausedConditions.length ? t("missions.space.resumeNumberFilter", {
        filter: [...pausedConditions, searchState?.query].filter(Boolean).join(" · "),
      }) : t("missions.space.resumeOrderSearch", { query: searchState?.query ?? "" }),
      restore: () => setSearches(state => ({ ...state, paused: undefined })),
    } : undefined,
  });
  // Both an order link and a return from editing follow the room, never its old number.
  function locateRoom(id: string) {
    const position = matches.findIndex(row => row.room.mission.id === id);
    if (position >= 0) {
      // React can reuse the already focused button when the room stays on the same page.
      if (historyPage(position) === index) remember(position);
      goTo(position);
      return;
    }
    // Respect an explicit route change. The room may also have left the floor.
    if (!view || paused || expanded || zone || (!placementRoutes && view !== "selection") ||
        (route && routeIndex?.byRoom.get(id) !== route) || !rows.some(row => row.room.mission.id === id)) {
      goTo(-1);
      return;
    }
    const outsideBlock = !!narrowed && id !== anchorId && !moving?.has(id);
    if (!outsideBlock && !searching && !comparing) return goTo(-1);
    pendingRoom.current = { view, id };
    setSearches(state => ({ ...state, paused: {
      view, route, narrowed: !!narrowed, includeNeighbours: outsideBlock,
    } }));
  }
  useImperativeHandle(focusSelection, () => (id: string, origin?: ComparisonOrigin) => {
    if (!origin) return locateRoom(id);
    // Comparison rows are independent of the paged results. Returning here
    // must not pause a search or reveal a different route.
    if (referencePanel.current && origin.referenceId === reference?.id) {
      focusEditedNeighbour(referencePanel.current, origin.order, id);
    } else goTo(-1);
  });
  useLayoutEffect(() => {
    if (searches.expandedRoute && !expanded) setSearches(state => ({ ...state, expandedRoute: undefined }));
    if (searches.paused && !paused) setSearches(state => ({ ...state, paused: undefined }));
    const target = pendingRoom.current;
    if (!target) return;
    pendingRoom.current = null;
    if (view === target.view) locateRoom(target.id);
  });
  const visit = usePlacementList(find, matches, {
    activate: remember,
    button: position => list.current?.children[position - start]?.querySelector<HTMLButtonElement>("[data-history-id]"),
  });
  const shown = matches.slice(start, start + historyPageSize);
  const tabStop = active ?? shown[0]?.room.mission.id;
  const previous = useRef(revision);
  useImperativeHandle(readSearch, () => searches, [searches]);
  useLayoutEffect(() => {
    // A new history can reuse step numbers. Placement previews instead follow the room across plan edits.
    if (view || previous.current === revision) return;
    previous.current = revision;
    if (list.current) list.current.scrollTop = 0;
    setSearches(state => ({ changes: { query: state.changes?.query ?? "" } }));
  }, [revision, view, list]);

  function search(value: string) {
    setSearches(state => ({ ...state, paused: undefined, expandedRoute: undefined,
      [listKey]: { ...state[listKey], query: value, comparison, results: undefined,
        useCurrentNumber: !!state[listKey]?.useCurrentNumber && !!value.trim(),
        useSelectionNumber: !!state[listKey]?.useSelectionNumber && !!value.trim() } }));
  }
  function chooseRoute(value: string) {
    if (placementRoutes) return placementRoutes.choose(value);
    setSearches(state => ({ ...state, [listKey]: { ...state[listKey], query, route: value } }));
  }
  function filterRestoration(value: RestoreFilter) {
    setSearches(state => ({ ...state, [listKey]: { ...state[listKey], query, restoreFilter: value } }));
  }
  function compare(value: PositionFilter) {
    setSearches(state => ({ ...state, paused: undefined,
      [listKey]: { ...state[listKey], query, comparison: value, results: paused ? undefined : state[listKey]?.results } }));
  }
  return <>
    {reference && referenceOrders && <OrderReferencePanel reference={reference} orders={referenceOrders} find={find}
      panelRef={referencePanel} eligiblePosition={eligiblePosition} editor={orderEditor}
      renderChanges={(current, target) => <ReorderChanges current={current} target={target}
        rooms={referenceOrders.rooms} review={referenceOrders.review} find={find} />}
      slot={placementRoutes?.index.linkedSlots.get(reference.id)} pinned={!!pins?.has(reference.id)}
      expanded={!!searches.compareReference}
      toggle={() => {
        if (searches.compareReference && referenceOrders.review.open) referenceOrders.review.toggle();
        setSearches(state => ({ ...state, compareReference: !state.compareReference }));
      }}
      clear={() => { setReference(); goTo(-1); }} />}
    {controls}
    <ul ref={list} data-number-basis={expanded ? undefined : basis}>
      {shown.map((row, offset) => {
        const { room: { mission, label, position }, from, to, floor, floorOnly } = row;
        const currentSlot = currentSlots?.get(mission.id);
        const projected = projectedPositions?.get(mission.id);
        const floorNumber = currentSlot ? position : floor?.position;
        const kind = changeKind(row, direct);
        const suffix = suffixes.get(mission.id);
        const choiceNumber = choiceOrder?.get(mission.id);
        const selectionNumber = selectionOrder?.get(mission.id);
        // A removed room or a shifted survivor can match its original number.
        // Only a change in relative order earns the reorder badge.
        const previousNumber = useCurrentNumber || (choiceNumber !== undefined && moving?.has(mission.id))
          ? choiceCurrent?.get(mission.id) : undefined;
        const delta = positionDifference(floor);
        const differenceLabel = delta ? t(delta < 0 ? "missions.space.floorEarlier" : "missions.space.floorLater",
          { count: Math.abs(delta) }) : undefined;
        const tabIndex = tabStop === mission.id ? 0 : -1;
        const linked = placementRoutes?.index.linkedSlots.get(mission.id);
        const slot = floor ?? linked;
        const name = (mission.title || fallback) + (suffix ? " · " + suffix : "");
        function orderLink(next: PlacementOrder, text: string, label: string) {
          if (!switchOrder) return;
          return <button type="button" data-order-target={next}
            data-other-order={numbered && next !== "changes" ? mission.id : undefined}
            tabIndex={tabIndex} title={label} aria-label={label}
            onClick={() => {
              remember(start + offset);
              pendingRoom.current = { view: next, id: mission.id };
              switchOrder(next);
            }}>
            {text}<span aria-hidden="true">→</span>
          </button>;
        }
        const savedLink = slot && view !== "saved" && orderLink("saved",
          t("missions.space.savedNumber", { position: slot.saved }),
          t("missions.space.findInSaved", { name, position: slot.saved }));
        const floorLink = slot?.position !== undefined && view !== "floor" && orderLink("floor",
          t("missions.space.floorNumber", { position: slot.position }),
          t("missions.space.findOnFloor", { name, position: slot.position }));
        const changeLink = linked && numbered && orderLink("changes",
          t("missions.space.showChanges"), t("missions.space.findInChanges", { name }));
        const selectable = eligiblePosition(mission.id) !== undefined;
        const isReference = reference?.id === mission.id;
        const relativeEdit = selectable && !isReference ? reference : undefined;
        const editLabel = selectionNumber !== undefined && selectionOrder && selectionOrder.size > 1 && orderEditor
          ? relativeEdit ? t("missions.space.editRelativeRoom", { name, position: selectionNumber, reference: relativeEdit.label })
            : t("missions.space.editSelectionRoom", { name, position: selectionNumber }) : undefined;
        const hasLinks = savedLink || floorLink || changeLink || editLabel;
        return <li key={mission.id} aria-posinset={start + offset + 1} aria-setsize={matches.length}
          className={hasLinks ? "fleet-order-pair" : undefined}
          onFocus={() => remember(start + offset)} onKeyDown={event => navigate(event, start + offset)}>
          <button type="button" data-history-id={mission.id} data-moving={targets?.has(mission.id) || undefined}
            data-last-room={mission.id === active || undefined}
            title={mission.repository_path + " · " + mission.id}
            tabIndex={tabIndex}
            aria-keyshortcuts={paused || expanded ? "ArrowUp ArrowDown Home End Escape" : "ArrowUp ArrowDown Home End"}
            onClick={() => visit(start + offset)}>
            <span>
              {previousNumber !== undefined && previousNumber !== choiceNumber &&
                <b data-choice-previous={previousNumber}>#{previousNumber} → </b>}
              {choiceNumber !== undefined && <b className="fleet-floor-number" data-choice-number={choiceNumber}>#{choiceNumber}</b>}
              {choiceOrder && moving?.has(mission.id) && <strong
                className={choiceNumber === undefined ? "fleet-anchor-badge fleet-search-exit" : "fleet-anchor-badge"}>
                {t(choiceNumber === undefined ? "missions.space.choiceRemoved"
                  : previousNumber !== undefined ? "missions.space.choiceReordered" : "missions.space.choiceAdded")}
              </strong>}
              {floor && savedOrder && <b className="fleet-floor-number" data-saved-position={floor.saved}>
                {t("missions.space.savedNumber", { position: floor.saved })}
              </b>}
              {floorNumber !== undefined && !savedOrder && <b className="fleet-floor-number" data-floor-position={floorNumber}>
                {t("missions.space.floorNumber", { position: floorNumber })}
              </b>}
              {delta !== undefined && delta !== 0 && <span role="img" className="fleet-position-delta" data-distance={delta}
                title={differenceLabel} aria-label={differenceLabel}>
                {delta < 0 ? "↑" : "↓"}{Math.abs(delta)}
              </span>}
              <bdi>{mission.title || fallback}{suffix && " · " + suffix}</bdi>
              {selectionNumber !== undefined && <strong className="fleet-anchor-badge" data-selection-position={selectionNumber}>
                {t(incomingOnly && !moving?.has(mission.id) ? "missions.space.selectionSkipped" : "missions.space.selectionNumber",
                  { position: selectionNumber })}
              </strong>}
              {kind && <strong className="fleet-anchor-badge" data-restore-kind={kind}>
                {t(`missions.space.restoreFilter.${kind}`)}
              </strong>}
              {(floor?.pinned || pins?.has(mission.id)) && <strong className="fleet-anchor-badge">{t("missions.fleet.pinned")}</strong>}
              {floor && moving?.has(mission.id) && <strong className="fleet-anchor-badge">{t("missions.space.movingRoom")}</strong>}
              {mission.id === anchorId && <strong className="fleet-anchor-badge">{t("missions.space.anchorRoom")}</strong>}
              {leaving?.has(mission.id) && <strong className="fleet-anchor-badge fleet-search-exit">
                {t(view ? "missions.space.placementExit" : "missions.space.searchExit")}
              </strong>}
            </span>
            <small>{currentSlot ? <bdi>{slotLabel(t, currentSlot)}</bdi>
              : floor ? <bdi>{destinationLabel(t, floor, label, savedOrder)}</bdi>
              : from || to ? <>
                <bdi>{slotLabel(t, from)}</bdi>
                {projectedPositions && from && position !== undefined && <b data-current-position={position}>
                  {" · "}{t("missions.space.floorNumber", { position })}
                </b>}
                {" → "}<bdi>{slotLabel(t, to)}</bdi>
              </> : floorOnly !== undefined && position !== undefined ? <>
                <bdi>{t("missions.space.sameSavedSlot", { name: label })}</bdi>
                <b data-current-position={position}>{" · "}{t("missions.space.floorNumber", { position })}</b>{" → "}
              </> : <bdi>{impact ? t("missions.space.historyUnchanged", { name: label }) : label}</bdi>}
              {projected !== undefined && <b data-restored-position={restoration ? projected : undefined}
                data-planned-position={restoration ? undefined : projected}>
                {floorOnly === undefined && " · "}{t("missions.space.floorNumber", { position: projected })}
              </b>} ↗</small>
          </button>
          {hasLinks && <div className="fleet-order-links">
            {savedLink}{floorLink}{changeLink}
            {selectable && <button type="button" data-order-reference={mission.id} aria-pressed={isReference}
              tabIndex={tabIndex} aria-label={t("missions.space.pickOrderReference", { name, position: selectionNumber ?? "" })}
              onClick={() => {
                remember(start + offset);
                setReference(isReference ? undefined : mission.id);
              }}>{t("missions.space.orderReference")}</button>}
            {editLabel && <button type="button" data-order-target="selection" tabIndex={tabIndex}
              title={editLabel} aria-label={editLabel} onClick={() => {
                remember(start + offset);
                orderEditor?.current?.edit(mission.id, relativeEdit?.id);
              }}>{t(relativeEdit ? "missions.space.editRelativeOrder" : "missions.space.editSelectionOrder")}
              <span aria-hidden="true">↑</span></button>}
          </div>}
        </li>;
      })}
      {!impact && hidden.length > 0 && <li className="muted">
        {t("missions.space.historyMissing", { count: hidden.length })}
      </li>}
    </ul>
  </>;
}
