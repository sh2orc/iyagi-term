import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref, type RefObject } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { replaceMissionGroup, type MissionGroup } from "./groupStorage";
import { compareRoomLayouts, projectRoomFloor, type RoomRosterOrder } from "./roomPlacementHistory";
import { placementFloor, planRoomPlacement, type PlacementMode, type PlacementPlan } from "./roomPlacementPlan";
import { RoomLayoutChanges, useLayoutChanges, type FindPlacementRoom, type LayoutSearch, type PlacementOrder, type PlacementRoom,
  type ReturnToPreview, type SelectionEditor } from "./RoomLayoutChanges";
import type { ReferenceOrders } from "./OrderReferencePanel";
import { indexLayoutRoutes } from "./roomLayoutFilter";
import { useReorderReview, type ReorderReviewDraft } from "./useReorderReview";
import { usePlacementAnchor, type PlacementAnchorDraft } from "./usePlacementAnchor";

const modes = ["end", "start", "before", "after", "incoming"] as const;

export type PlacementPreviewDraft = PlacementAnchorDraft & {
  groupId: string;
  mode: PlacementMode;
  onlyBlock: boolean;
  order?: PlacementOrder;
  route?: string;
  search?: LayoutSearch;
  review?: ReorderReviewDraft;
};

export function RoomPlacementPreview({ id, group, groups, picked, selectionOrder, orderedDrafts, roster, rooms, pins, rosterOrder, matchesInGroup,
  initial, focusOnOpen, readDraft, find, apply, changed, close, orderEditor, focusSelection, orderHistory }: {
  id: string;
  initial?: PlacementPreviewDraft;
  focusOnOpen: boolean;
  readDraft: Ref<() => PlacementPreviewDraft>;
  group: MissionGroup;
  groups: MissionGroup[];
  picked: ReadonlySet<string>;
  selectionOrder: ReadonlyMap<string, number>;
  orderEditor: RefObject<SelectionEditor | null>;
  focusSelection: Ref<ReturnToPreview>;
  orderHistory: ReferenceOrders["history"];
  orderedDrafts: Mission[];
  roster: Mission[];
  rooms: ReadonlyMap<string, PlacementRoom>;
  pins?: ReadonlySet<string>;
  rosterOrder?: RoomRosterOrder;
  matchesInGroup?: (id: string, destination: string) => boolean;
  find: FindPlacementRoom;
  apply: (plan: PlacementPlan) => void;
  changed: () => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<PlacementMode>(initial?.mode ?? "end");
  const [onlyBlock, setOnlyBlock] = useState(initial?.onlyBlock ?? false);
  const [order, setOrder] = useState<PlacementOrder>(initial?.order ?? "changes");
  const [route, setRoute] = useState(initial?.route ?? "");
  const relative = mode === "before" || mode === "after";
  const { anchor, query, lost, picker, prompt } = usePlacementAnchor(relative, group, roster, picked, rooms, initial);
  const anchorId = anchor?.id;
  const readSearch = useRef<LayoutSearch>(null);
  const review = useReorderReview(orderHistory, initial?.review);
  const readReview = review.readDraft;
  useLayoutEffect(() => {
    if (relative && !anchorId && onlyBlock) setOnlyBlock(false);
  }, [relative, anchorId, onlyBlock]);
  // Keep typing local to the preview. Recompute the plan from the current roster on return.
  useImperativeHandle(readDraft, () => () => ({
    groupId: group.id, mode, anchorQuery: relative ? query : "", anchorId: lost ? null : anchorId, onlyBlock,
    order, route, search: readSearch.current ?? undefined, review: readReview(),
  }), [group.id, mode, relative, query, lost, anchorId, onlyBlock, order, route, readReview]);
  const plan = useMemo(() => planRoomPlacement(group, picked, roster, mode, anchorId),
    [group, picked, roster, mode, anchorId]);
  const impact = useMemo(() => {
    if (!plan) return;
    const target = { ...group, members: plan.members, arranged: true };
    const next = replaceMissionGroup(groups, target);
    return { ...compareRoomLayouts(groups, next), next };
  }, [group, groups, plan]);
  const selectedIds = useMemo(() => anchorId ? [...picked, anchorId] : [...picked], [picked, anchorId]);
  const floor = useMemo(() => {
    if (!plan) return;
    const matches = matchesInGroup && ((room: PlacementRoom) => matchesInGroup(room.mission.id, group.name));
    return placementFloor(plan, rooms, pins, matches);
  }, [plan, rooms, pins, matchesInGroup, group.name]);
  const projection = useMemo(() => {
    if (!floor || !impact) return;
    return projectRoomFloor(impact.next, impact.changes, selectedIds, rooms, {
      leaving: floor.leavingIds, pins, rosterOrder, destination: { groupId: group.id, rows: floor.rows },
    });
  }, [floor, impact, selectedIds, rooms, pins, rosterOrder, group.id]);
  const shifted = projection?.shifted;
  const changes = useLayoutChanges(rooms, selectedIds, impact, { destinationOrder: plan?.members, shifted });
  const routeIndex = useMemo(() => floor
    ? indexLayoutRoutes(changes.rows, { name: group.name, savedRows: floor.savedRows }) : undefined,
    [changes.rows, floor, group.name]);
  const selectedRoute = routeIndex?.routes.get(route);
  function routeCount(list: PlacementOrder) {
    if (!selectedRoute) return;
    const count = selectedRoute[list];
    const label = t("missions.space.routeOrderCount", { count });
    return <>
      <span className="fleet-route-count" title={label} aria-hidden="true" data-route-count={count}>{count}</span>
      <span className="mission-sr-only"> · {label}</span>
    </>;
  }
  const view = floor ? order : "selection";
  const showingFloor = view === "floor";
  const showingSaved = view === "saved";
  const anchorFloor = useMemo(() => {
    if (!anchorId || !floor) return;
    // Count only moving rooms still visible on the projected floor.
    let before = 0;
    for (const row of floor.rows) {
      if (row.id === anchorId) {
        const after = floor.moving.size - floor.leaving - before;
        return { position: row.floor.position, opposite: mode === "before" ? after : before };
      }
      if (floor.moving.has(row.id)) before++;
    }
  }, [floor, anchorId, mode]);
  const rows = floor && showingFloor ? floor.rows : floor && showingSaved ? floor.savedRows : changes.rows;
  const movingCount = floor ? floor.moving.size - (showingFloor ? floor.leaving : 0) : 0;
  const canNarrow = movingCount > 0 && rows.length > movingCount + (anchorId ? 1 : 0);
  const narrowed = canNarrow && onlyBlock;
  const hidden = useMemo(() => new Set(changes.hidden), [changes.hidden]);
  // Include pins on rooms leaving the search, which are still shown in saved order.
  const actionKey = useMemo(() => JSON.stringify([group.id, mode, anchorId, plan?.members,
    floor?.rows.map(row => row.floor.saved),
    floor?.savedRows.filter(row => row.floor.pinned).map(row => row.floor.saved),
    changes.rows.map(({ room: { mission, position } }) =>
      [mission.id, position, projection?.positions.get(mission.id), pins?.has(mission.id)])]),
    [group.id, mode, anchorId, plan, floor, changes.rows, projection, pins]);
  const scopeId = route && plan && impact?.changes.length ? id + "-scope" : undefined;
  const title = t("missions.space.previewGroup", { name: group.name });
  function summary() {
    if (!plan || !impact || !floor) return relative ? prompt : t("missions.space.noIncoming");
    if (!impact.changes.length) return t("missions.space.unchanged");
    const start = plan.members.indexOf(plan.ids[0]) + 1;
    const positions = plan.ids.length === 1 ? String(start) : start + "–" + (start + plan.ids.length - 1);
    return <>
      <div>{t(mode === "incoming" && plan.existing ? "missions.space.incomingOnlyCount" : "missions.space.destinationCounts",
        { incoming: plan.incoming, existing: plan.existing })}</div>
      <div>{t("missions.space.placementSlots", { positions, total: plan.members.length })}</div>
      {floor.positions && (showingFloor || floor.pinnedCount > 0 || floor.hiddenCount > 0) &&
        <div>{t("missions.space.floorSlots", { positions: floor.positions, total: floor.rows.length })}</div>}
      {floor.reordered && <div className="fleet-layout-removed">{t("missions.space.pinnedSelectionOrder")}</div>}
      {anchor?.position !== undefined && anchorFloor?.position !== undefined &&
        <div>{t("missions.space.anchorPositions", { current: anchor.position, next: anchorFloor.position })}</div>}
      {!!anchorFloor?.opposite && <div className="fleet-layout-removed">
        {t(mode === "before" ? "missions.space.shownAfterAnchor" : "missions.space.shownBeforeAnchor",
          { count: anchorFloor.opposite })}
      </div>}
      {floor.leaving > 0 && <div className="fleet-layout-removed">{t("missions.space.leavingSearch", { count: floor.leaving })}</div>}
      {t("missions.space.historyImpact", { count: impact.changes.length, hidden: hidden.size })}
      {!!shifted?.size && <div>{t("missions.space.floorOnlyCount", { count: shifted.size })}</div>}
    </>;
  }
  return <section id={id} className="fleet-room-history fleet-layout-history fleet-placement-preview" aria-label={title}>
    <div>
      <strong>{title}</strong>
      <div className="fleet-view-find-tools">
        {modes.map(option => <button key={option} type="button" data-placement-mode={option}
          autoFocus={focusOnOpen && option === mode} aria-pressed={mode === option} onClick={() => setMode(option)}>
          {t(`missions.space.placeMode.${option}`)}
        </button>)}
      </div>
      {picker}
      <div role="status">{summary()}</div>
      <small>{t(group.arranged ? "missions.space.previewHint" : "missions.space.previewAuto")}</small>
      <div className="fleet-view-find-tools">
        <FleetBatchButton className="primary fleet-apply-placement" disabled={!impact?.changes.length} aria-describedby={scopeId}
          orderedDrafts={orderedDrafts} targets={hidden} actionKey={actionKey} onTargetsChanged={changed}
          onClick={() => { if (plan) apply(plan); }}>
          {t("missions.space.applyPlacement")}
        </FleetBatchButton>
        <button type="button" onClick={close}>{t("missions.common.close")}</button>
        {scopeId && plan && <small id={scopeId} className="fleet-route-scope">
          {t("missions.space.routeApplyScope", { count: plan.ids.length })}
        </small>}
      </div>
    </div>
    <div>
      <div className="fleet-view-find-tools">
        <strong>{t(showingFloor || showingSaved ? "missions.space.floorOrder"
          : plan ? "missions.space.plannedLocations" : "missions.space.selectedLocations")}</strong>
        {floor && <div className="fleet-placement-orders" role="group" aria-label={t("missions.space.previewOrder")}>
          <button type="button" className="fleet-placement-changes" aria-pressed={view === "changes"}
            onClick={() => setOrder("changes")}>{t("missions.space.showChanges")}{routeCount("changes")}</button>
          <button type="button" className="fleet-placement-saved" aria-pressed={showingSaved}
            onClick={() => setOrder(showingSaved ? "changes" : "saved")}>{t("missions.space.showSaved")}{routeCount("saved")}</button>
          <button type="button" className="fleet-placement-floor" aria-pressed={showingFloor}
            onClick={() => setOrder(showingFloor ? "changes" : "floor")}>{t("missions.space.showFloor")}{routeCount("floor")}</button>
        </div>}
        {canNarrow && <button type="button" className="fleet-placement-block" aria-pressed={narrowed}
          onClick={() => setOnlyBlock(!narrowed)}>{t(anchorId ? "missions.space.onlyBlock" : "missions.space.onlyMoving")}</button>}
      </div>
      {floor && showingFloor && <small className="fleet-floor-hint">{t("missions.space.floorHint", {
        count: floor.pinnedCount, hidden: floor.hiddenCount })}</small>}
      {floor && showingFloor && !floor.rows.length && !selectedRoute &&
        <div className="fleet-layout-removed" role="status">{t("missions.space.emptyFloor")}</div>}
      {floor && plan && showingSaved && <small className="fleet-floor-hint">{t("missions.space.savedHint", {
        total: plan.members.length, hidden: plan.members.length - floor.savedRows.length })}</small>}
      <RoomLayoutChanges changes={{ ...changes, rows }} find={find} narrowed={narrowed} initial={initial?.search} readSearch={readSearch}
        selectionOrder={selectionOrder} incomingOnly={mode === "incoming"}
        referenceOrders={{ rooms, selection: orderedDrafts, saved: plan?.members, floor: floor?.rows, history: orderHistory, review }}
        orderEditor={orderEditor} focusSelection={focusSelection}
        placementRoutes={routeIndex && { index: routeIndex, selected: route, choose: setRoute }}
        switchOrder={setOrder}
        moving={floor?.moving} leaving={floor?.leavingIds} anchorId={anchorId} revision={actionKey} view={view}
        pins={pins} projectedPositions={view === "changes" ? projection?.positions : undefined}
        destination={showingFloor || showingSaved ? group.name : undefined} />
    </div>
  </section>;
}
