import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { useI18n } from "../../i18n";
import type { LabelTranslate } from "./labels";
import { FleetBatchButton } from "./FleetBatchButton";
import { decodeMissionGroups, type MissionGroup } from "./groupStorage";
import { HistorySteps } from "./HistorySteps";
import { RoomLayoutChanges, useLayoutChanges, type FindPlacementRoom, type LayoutSearch, type PlacementRoom } from "./RoomLayoutChanges";
import { compareRoomLayouts, currentRoomSlots, historyTarget, projectRoomFloor, restoredRoomIds, restoreVisibility,
  type RoomHistory, type RoomMove, type RoomRosterOrder, type RoomSearch } from "./roomPlacementHistory";

const noRooms: string[] = [];
export type RoomHistoryDraft = {
  position: number;
  search?: LayoutSearch;
};

export function moveLabel(t: LabelTranslate, move: RoomMove) {
  return t(`missions.space.history.${move.action}`, { count: move.ids.length, name: move.destination ?? "" });
}

export function RoomHistoryPanel({ id, history, initial, readDraft, groups, rooms, roomSearch, pins, rosterOrder, picked, find, restore, changed, close }: {
  id: string;
  history: RoomHistory;
  initial?: RoomHistoryDraft;
  readDraft: Ref<() => RoomHistoryDraft>;
  groups?: MissionGroup[];
  rooms: ReadonlyMap<string, PlacementRoom>;
  roomSearch?: RoomSearch;
  pins?: ReadonlySet<string>;
  rosterOrder?: RoomRosterOrder;
  picked?: ReadonlySet<string>;
  find: FindPlacementRoom;
  restore: (position: number, ids: string[], focusId?: string) => void;
  changed: () => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const { moves, applied } = history;
  const [selection, setSelection] = useState(() => ({ history, position: initial?.position ?? applied }));
  const preview = selection.history === history ? selection.position : applied;
  const readSearch = useRef<LayoutSearch>(null);
  const readFocus = useRef<() => string | undefined>(null);
  useLayoutEffect(() => {
    if (selection.history !== history) setSelection({ history, position: applied });
  }, [history, selection.history, applied]);
  useImperativeHandle(readDraft, () => () => ({
    position: preview, search: readSearch.current ?? undefined,
  }), [preview]);
  const step = useMemo(() => historyTarget(history, preview), [history, preview]);
  const target = useMemo(() => step && decodeMissionGroups(step.snapshot), [step]);
  const impact = useMemo(() => groups && target ? compareRoomLayouts(groups, target) : undefined, [groups, target]);
  const currentIds = history.restoredIds ?? moves[history.recent].ids;
  const currentSlots = useMemo(() => !step && groups ? currentRoomSlots(groups, currentIds) : undefined,
    [step, groups, currentIds]);
  const references = step ? moves[preview - 1]?.ids ?? noRooms : currentIds;
  const moved = useMemo(() => impact ? restoredRoomIds(history, preview, impact.changes) : noRooms,
    [history, preview, impact]);
  const direct = useMemo(() => new Set(moved), [moved]);
  const visibility = useMemo(() => restoreVisibility(impact?.changes ?? [], rooms, roomSearch, moved),
    [impact, rooms, roomSearch, moved]);
  const { leaving, returning, focusId } = visibility;
  const floor = useMemo(() => target && impact
    ? projectRoomFloor(target, impact.changes, references, rooms, { ...visibility, pins, rosterOrder }) : undefined,
    [target, impact, references, rooms, visibility, pins, rosterOrder]);
  const positions = floor?.positions;
  const changes = useLayoutChanges(rooms, references, impact, { shifted: floor?.shifted });
  const { rows, hidden } = changes;
  const clearsChoice = !!picked && [...leaving].some(id => picked.has(id));
  const actionKey = useMemo(() => step && JSON.stringify([applied, preview, step.expected, step.snapshot,
    [...leaving], [...returning], clearsChoice, rows.map(({ room: { mission, position } }) =>
      [mission.id, position, positions?.get(mission.id), pins?.has(mission.id)])]),
    [applied, preview, step, leaving, returning, clearsChoice, rows, positions, pins]);
  return <section id={id} className="fleet-room-history fleet-layout-history" aria-label={t("missions.space.historyTitle")}>
    <div>
      <strong>{t("missions.space.historyCount", { count: applied, total: moves.length })}</strong>
      <HistorySteps kind="room" total={moves.length} applied={applied} preview={preview} autoFocus={!initial}
        select={position => {
          if (position !== preview) setSelection({ history, position });
        }}>
        {position => <>
          <bdi>{position ? moveLabel(t, moves[position - 1]) : t("missions.space.historyEarliest")}</bdi>
          {position === applied && <small>{t("missions.space.historyCurrent")}</small>}
          {position > applied && <small>{t("missions.space.reverted")}</small>}
        </>}
      </HistorySteps>
    </div>
    <div>
      <strong>{step ? t("missions.space.historyPreview", { position: preview }) : t("missions.space.currentLocations")}</strong>
      {step && !impact && <span role="status">{t("missions.groups.failed")}</span>}
      {impact && <div role="status">
        {impact.created.map(g => <div key={g.id}>{t("missions.space.historyCreate", { name: g.name })}</div>)}
        {impact.removed.map(g => <div key={g.id} className="fleet-layout-removed">{t("missions.space.historyRemove", { name: g.name })}</div>)}
        {!impact.created.length && !impact.removed.length && !impact.changes.length
          ? t("missions.space.historySame")
          : t("missions.space.historyImpact", { count: impact.changes.length, hidden: hidden.length })}
        {impact.changes.length > 0 && <div>{t("missions.space.restoreBreakdown", {
          direct: direct.size, indirect: impact.changes.length - direct.size,
        })}</div>}
        {!!floor?.shifted.size && <div>{t("missions.space.floorOnlyCount", { count: floor.shifted.size })}</div>}
        {(leaving.size > 0 || returning.size > 0) && <div>{t("missions.space.historySearch", {
          leaving: leaving.size, returning: returning.size })}</div>}
        {clearsChoice && <div className="fleet-layout-removed">{t("missions.space.historyClearChoice")}</div>}
      </div>}
      <RoomLayoutChanges changes={changes} find={find} revision={history} step={preview} leaving={leaving}
        currentSlots={currentSlots} pins={pins} projectedPositions={positions}
        restoration={positions ? { direct, readFocus } : undefined}
        initial={initial?.search} readSearch={readSearch} />
    </div>
    <div className="fleet-view-find-tools">
      <FleetBatchButton className="primary fleet-restore-layout" disabled={!impact} targets={hidden}
        actionKey={actionKey} onTargetsChanged={changed} onClick={() => {
          if (impact) restore(preview, moved, readFocus.current?.() ?? focusId ?? floor?.shifted.keys().next().value);
        }}>
        {t("missions.space.historyRestore")}
      </FleetBatchButton>
      <button type="button" onClick={close}>{t("missions.common.close")}</button>
    </div>
  </section>;
}
