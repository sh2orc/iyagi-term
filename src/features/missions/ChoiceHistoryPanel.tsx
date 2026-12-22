import { useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { HistorySteps } from "./HistorySteps";
import type { LabelTranslate } from "./labels";
import { RoomLayoutChanges, useLayoutChanges, type FindPlacementRoom, type LayoutSearch, type PlacementRoom } from "./RoomLayoutChanges";
import { selectionZoneLabel } from "./roomLayout";
import { compareSelection, selectionAt, type SelectionHistory } from "./roomSelectionHistory";

export type ChoiceComparison = {
  total: number;
  position: number;
  onlyChanges: boolean;
  zone?: string;
  search?: LayoutSearch;
};

export function selectionMatchLabel(t: LabelTranslate, keep: boolean, count: number, zoneOnly: boolean, outside = false) {
  if (zoneOnly && outside) return t(keep ? "missions.space.keepOutside" : "missions.space.excludeOutside", { count });
  if (zoneOnly) return t(keep ? "missions.space.keepZone" : "missions.space.excludeZone", { count });
  return t(keep ? "missions.space.keepMatches" : "missions.space.excludeMatches", { count });
}

export function selectionStepLabel(t: LabelTranslate, step: SelectionHistory["moves"][number]) {
  if ("kind" in step && step.kind === "zone") return t("missions.space.moveZoneStep", {
    zone: selectionZoneLabel(step.key), from: step.from, to: step.to, count: step.changed,
  });
  if ("kind" in step) return t(step.kind === "group" ? "missions.space.groupChoicesStep" : "missions.space.moveChoicesStep",
    { count: step.changed });
  const count = step.keep ? step.after.size : step.before.size - step.after.size;
  const { zone, query, outside } = step.list;
  const action = selectionMatchLabel(t, step.keep, count, !!zone && !query.trim(), outside);
  const label = zone && selectionZoneLabel(zone);
  const scope = outside && label ? t("missions.space.outsideZone", { zone: label }) : label;
  return [action, scope, query.trim() && "“" + query + "”"].filter(Boolean).join(" · ");
}

export function ChoiceHistoryPanel({ id, history, rooms, find, initial, readDraft, apply, changed, close, onKeyDown }: {
  id: string;
  history: SelectionHistory;
  rooms: ReadonlyMap<string, PlacementRoom>;
  find: FindPlacementRoom;
  initial?: ChoiceComparison;
  readDraft: Ref<() => ChoiceComparison>;
  apply: (position: number, target: ReadonlySet<string>) => void;
  changed: () => void;
  close: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
}) {
  const { t } = useI18n();
  const { applied, moves } = history;
  const [position, setPosition] = useState(initial?.position ?? applied);
  const [onlyChanges, setOnlyChanges] = useState(initial?.onlyChanges ?? false);
  const [zone, setZone] = useState(initial?.zone ?? "");
  const readSearch = useRef<LayoutSearch>(null);

  const current = selectionAt(history, applied);
  const target = selectionAt(history, position);
  const { ids, order, before, difference, reordered } = useMemo(() => compareSelection(current, target), [current, target]);
  // Keep the directory stable when a step has no remaining rooms in a zone.
  const zones = useMemo(() => {
    const counts = new Map<string, { current: number; target: number; reordered: number }>();
    for (const id of moves[0].before) {
      const room = rooms.get(id);
      if (!room) continue;
      const row = counts.get(room.key) ?? { current: 0, target: 0, reordered: 0 };
      if (reordered.has(id)) row.reordered++;
      if (current.has(id)) row.current++;
      if (target.has(id)) row.target++;
      counts.set(room.key, row);
    }
    return counts;
  }, [moves, rooms, current, target, reordered]);
  const selectedZone = zones.size > 1 ? zones.get(zone) : undefined;
  const zoneKey = selectedZone ? zone : undefined;
  useImperativeHandle(readDraft, () => () => ({
    position, total: moves.length, onlyChanges, zone: zoneKey, search: readSearch.current ?? undefined,
  }), [position, moves.length, onlyChanges, zoneKey]);
  const changes = useLayoutChanges(rooms, ids);
  const drafts = useMemo(() => changes.rows.map(row => row.room.mission), [changes.rows]);
  const narrowed = onlyChanges && position !== applied;
  const membershipCount = Math.abs((selectedZone?.target ?? target.size) - (selectedZone?.current ?? current.size));
  const reorderCount = selectedZone?.reordered ?? reordered.size;
  return <section id={id} className="fleet-room-history fleet-layout-history fleet-choice-comparison"
    aria-label={t("missions.space.choiceHistory")} onKeyDown={onKeyDown}>
    <div>
      <strong>{t("missions.space.choiceHistory")}</strong>
      <HistorySteps kind="choice" total={moves.length} applied={applied} preview={position}
        select={setPosition} autoFocus={!initial}>
        {step => {
          const move = moves[step - 1];
          return <>
            <bdi>{move ? selectionStepLabel(t, move) : t("missions.space.choiceEarliest")}</bdi>
            <small>{step === applied && t("missions.space.choiceCurrent") + " · "}{selectionAt(history, step).size}</small>
          </>;
        }}
      </HistorySteps>
    </div>
    <div>
      <strong>{t("missions.space.choicePreview", { position, count: target.size })}</strong>
      {zones.size > 1 && <label className="fleet-choice-zones">
        {t("missions.space.choiceZones")}
        <select value={zoneKey ?? ""} onChange={event => setZone(event.target.value)}>
          <option value="">{current.size} → {target.size} · {t("missions.space.allZones")}
            {reordered.size > 0 && " · " + t("missions.space.choiceReorderCount", { count: reordered.size })}
          </option>
          {[...zones].map(([key, row]) => <option key={key} value={key}>
            {row.current} → {row.target} · {selectionZoneLabel(key)}
            {row.reordered > 0 && " · " + t("missions.space.choiceReorderCount", { count: row.reordered })}
          </option>)}
        </select>
      </label>}
      {position !== applied && <div className="fleet-view-find-tools">
        {membershipCount > 0 && <span role="status">
          {t(position < applied ? "missions.space.choiceAddCount" : "missions.space.choiceRemoveCount", { count: membershipCount })}
        </span>}
        {reorderCount > 0 && <span role="status">{t("missions.space.choiceReorderCount", { count: reorderCount })}</span>}
        <button type="button" data-choice-diff aria-pressed={narrowed} onClick={() => setOnlyChanges(!narrowed)}>
          {t("missions.space.choiceDiff")}
        </button>
      </div>}
      <RoomLayoutChanges changes={changes} find={find} choiceOrder={order} choiceCurrent={position === applied ? undefined : before}
        moving={difference} narrowed={narrowed} revision={history} step={position} zone={zoneKey}
        initial={initial?.search} readSearch={readSearch} />
      {selectedZone && <small className="fleet-choice-zone-note" role="status">
        {selectedZone.current === 0 && selectedZone.target === 0
          ? t("missions.space.choiceZoneEmpty")
          : position !== applied && !membershipCount && !reorderCount ? t("missions.space.choiceZoneSame") : null}
        {" "}{t("missions.space.choiceZoneScope", { count: target.size })}
      </small>}
    </div>
    <div className="fleet-view-find-tools">
      <FleetBatchButton className="primary" data-choice-apply orderedDrafts={drafts} targets={target}
        actionKey={applied + "/" + position} onTargetsChanged={changed}
        disabled={position === applied || !!changes.hidden.length} onClick={() => apply(position, target)}>
        {t("missions.space.applyChoice", { count: target.size })}
      </FleetBatchButton>
      <button type="button" onClick={close}>{t("missions.common.close")}</button>
    </div>
  </section>;
}
