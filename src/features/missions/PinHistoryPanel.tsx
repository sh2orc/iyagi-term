import { useImperativeHandle, useMemo, useState, type Ref } from "react";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { HistorySteps } from "./HistorySteps";
import type { RoomView } from "./roomViewStorage";
import type { PinHistory } from "./useViewPinOrder";
import { historyPage, historyPageSize, useHistoryList } from "./useHistoryList";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";

type Place = { index: number; key: string };
export type PinComparison = {
  history: PinHistory;
  position: number;
  onlyChanges: boolean;
  query: string;
  places: ReadonlyMap<string, Place>;
  searchPlaces?: ReadonlyMap<string, Place>;
};

export function PinHistoryPanel({ id, history, views, matches, initial, readComparison, openView, restore, changed, close }: {
  id: string;
  history: PinHistory;
  initial?: PinComparison;
  readComparison: Ref<PinComparison>;
  openView: (view: RoomView, comparison: PinComparison) => void;
  views: RoomView[];
  matches: RoomView[];
  restore: (position: number) => void;
  changed: () => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const { moves, applied } = history;
  const [comparison, setComparison] = useState<PinComparison>(() => initial ?? {
    history, position: applied, onlyChanges: false, query: "", places: new Map(),
  });
  useImperativeHandle(readComparison, () => comparison, [comparison]);
  const { position: preview, onlyChanges, query } = comparison;
  const byId = useMemo(() => new Map(views.map(view => [view.id, view])), [views]);
  const visible = useMemo(() => new Set(matches.map(view => view.id)), [matches]);
  // Position zero is the earliest retained order, even after older moves have expired.
  const steps = useMemo(() => moves.map(({ id, before, after }) => ({
    id, from: before.indexOf(id) + 1, to: after.indexOf(id) + 1,
  })), [moves]);
  const current = applied ? moves[applied - 1].after : moves[0].before;
  const target = preview ? moves[preview - 1].after : moves[0].before;
  const positions = useMemo(() => new Map(current.map((key, i) => [key, i + 1])), [current]);
  const rows = useMemo(() => target.map((key, i) => ({
    key, from: positions.get(key)!, to: i + 1,
  })), [target, positions]);
  const differences = useMemo(() => rows.filter(row => row.from !== row.to), [rows]);
  // Finder visibility guards the full restore. Searching the preview never changes its targets.
  const hiddenIds = useMemo(() => differences.filter(row => !visible.has(row.key)).map(row => row.key), [differences, visible]);
  const actionKey = useMemo(() => JSON.stringify([applied, preview, current, target]), [applied, preview, current, target]);
  const filtered = onlyChanges && differences.length > 0;
  const scoped = filtered ? differences : rows;
  const needle = foldMissionSearch(query.trim());
  const searching = !!needle;
  const names = useMemo(() => searching
    ? new Map(current.map(key => [key, foldMissionSearch(byId.get(key)!.name)])) : undefined,
    [searching, current, byId]);
  const results = useMemo(() => {
    if (!names) return scoped;
    const match = fleetSearchFilter(needle);
    return scoped.filter(row => match({ searchText: names.get(row.key)!, slot: String(row.to) }));
  }, [names, needle, scoped]);

  // Keep the unfiltered position when clearing a search. A rename can shift a matching
  // view across pages without invalidating the order, so follow its ID if necessary.
  const scope = preview + (filtered ? "-changes" : "-all");
  const places = searching ? comparison.searchPlaces : comparison.places;
  const place = places?.get(scope);
  const activeIndex = useMemo(() => {
    if (!place) return -1;
    return results[place.index]?.key === place.key ? place.index : results.findIndex(row => row.key === place.key);
  }, [place, results]);
  const active = results[activeIndex]?.key;
  const page = historyPage(activeIndex);
  const openLabel = t("missions.views.openMovedShort");
  function bookmark(position: number): PinComparison {
    const key = results[position].key;
    if (active === key) return comparison;
    const next = new Map(places).set(scope, { key, index: position });
    return searching ? { ...comparison, searchPlaces: next } : { ...comparison, places: next };
  }
  const { start, list, controls, navigate } = useHistoryList({
    count: results.length, page, scope, move: position => setComparison(bookmark(position)),
    query, searchable: rows.length > 6, label: t("missions.views.orderSearch"),
    search: value => setComparison({ ...comparison, query: value, searchPlaces: undefined }),
    summary: searching ? t("missions.views.orderMatches", { count: results.length, total: scoped.length }) : undefined,
  });
  const tabStop = active ?? results[start]?.key;
  return <section className="fleet-room-history fleet-pin-history" id={id} aria-label={t("missions.views.history")}>
    <div>
      <strong>{t("missions.views.historyAt", { count: applied, total: moves.length })}</strong>
      <HistorySteps kind="pin" total={moves.length} applied={applied} preview={preview} autoFocus={!initial}
        select={position => setComparison(previous => ({ ...previous, position }))}>
        {position => {
          const move = steps[position - 1];
          return <>
            <bdi>{move ? byId.get(move.id)?.name : t("missions.views.earliestOrder")}</bdi>
            {move && <small>{move.from} → {move.to}</small>}
            {position === applied && <small>{t("missions.views.currentOrder")}</small>}
          </>;
        }}
      </HistorySteps>
    </div>
    <div>
      <div className="fleet-view-find-tools">
        <strong>{t("missions.views.previewOrder", { position: preview })}</strong>
        {differences.length > 0 && <button type="button" aria-pressed={filtered}
          onClick={() => setComparison({ ...comparison, onlyChanges: !onlyChanges })}>{t("missions.views.changedOnly")}</button>}
      </div>
      <span role="status">{preview === applied ? t("missions.views.currentOrder")
        : !differences.length ? t("missions.views.sameOrder")
        : t("missions.views.orderImpact", { count: differences.length, hidden: hiddenIds.length })}</span>
      {controls}
      <ul ref={list} aria-label={t("missions.views.previewOrder", { position: preview })}>
        {results.slice(start, start + historyPageSize).map((row, offset) => {
          const index = start + offset;
          const view = byId.get(row.key)!;
          return <li key={row.key} aria-posinset={index + 1} aria-setsize={results.length}>
            <button type="button" data-pin-preview={row.key} data-moved={row.from !== row.to || undefined}
              data-last-pin={active === row.key || undefined} tabIndex={tabStop === row.key ? 0 : -1}
              aria-keyshortcuts="ArrowUp ArrowDown Home End" aria-description={openLabel} title={openLabel}
              onFocus={() => setComparison(bookmark(index))} onKeyDown={event => navigate(event, index)}
              onClick={() => openView(view, bookmark(index))}>
              <bdi>{view.name}</bdi>
              {!visible.has(row.key) && <small>{t("missions.views.outsideResults")}</small>}
              <b>{row.from !== row.to && <>{row.from} → </>}{row.to}</b>
              <span aria-hidden="true">↗</span>
            </button>
          </li>;
        })}
      </ul>
    </div>
    <div className="fleet-view-find-tools">
      <FleetBatchButton className="primary fleet-restore-pins" disabled={preview === applied}
        actionKey={actionKey} targets={hiddenIds}
        onTargetsChanged={changed} onClick={() => restore(preview)}>
        {t("missions.views.restoreOrder")}
      </FleetBatchButton>
      <button type="button" onClick={close}>{t("missions.common.close")}</button>
    </div>
  </section>;
}
