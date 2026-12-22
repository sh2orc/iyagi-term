import { memo, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { ambiguousRepositoryNames, repositoryName } from "./missionStatus";
import { foldMissionSearch } from "./viewUtils";
import { revealPressedTab } from "./useMapSelection";
import { countReviewed, type AttentionMarks, type AttentionRoom } from "./attentionDirectory";
import { FleetBatchButton } from "./FleetBatchButton";

export type ZoneIndex = ReadonlyMap<string, { label: string; items: Mission[] }>;
export type ZoneDirectory = { query: string; page: number };
const pageSize = 6;

// Add live waits reported by visible rooms without subscribing to offscreen progress.
export const RoomZones = memo(function RoomZones({ zones, zone, choose, disconnected, summaryByZone, waitingByZone, marks, showReview,
  pickedByZone, hidden, initial, read }: {
  summaryByZone: ReadonlyMap<string, AttentionRoom[]>;
  waitingByZone: ReadonlyMap<string, AttentionRoom[]>;
  marks?: AttentionMarks;
  showReview: boolean;
  pickedByZone: ReadonlyMap<string, number>;
  hidden: boolean;
  initial?: ZoneDirectory;
  read: Ref<ZoneDirectory>;
  zones: ZoneIndex;
  disconnected: boolean;
  zone?: string;
  choose: (key?: string) => void;
}) {
  const { t, language } = useI18n();
  const [query, setQuery] = useState(initial?.query ?? "");
  const [page, setPage] = useState(initial?.page);
  const rows = useMemo(() => {
    const collator = new Intl.Collator(language, { numeric: true });
    const labels = [...zones].map(([key, { label, items }]) => {
      const group = key.startsWith("group:");
      return { key, path: label, repository: group ? label : repositoryName(label), group, count: items.length };
    });
    const duplicate = ambiguousRepositoryNames(labels);
    return labels.map(row => ({ ...row, name: duplicate.has(row.repository) ? row.path : row.repository }))
      .sort((a, b) => Number(b.group) - Number(a.group) || collator.compare(a.name, b.name));
  }, [zones, language]);
  const summaries = useMemo(() => rows.map(row => {
    const items = summaryByZone.get(row.key) ?? [];
    return { ...row, attention: items.length, remaining: items.length - countReviewed(items, marks) };
  }), [rows, summaryByZone, marks]);
  const needle = rows.length > pageSize ? foldMissionSearch(query.trim()) : "";
  const matches = useMemo(() => needle ? summaries.filter(row => foldMissionSearch(row.path).includes(needle)) : summaries,
    [summaries, needle]);
  const selectedIndex = zone ? matches.findIndex(row => row.key === zone) : -1;
  const next = useMemo(() => {
    if (!showReview || hidden) return;
    for (let offset = 1; offset <= matches.length; offset++) {
      const index = (selectedIndex + offset) % matches.length;
      const row = matches[index];
      if (index === selectedIndex) continue;
      const waiting = waitingByZone.get(row.key);
      if (row.remaining || (waiting && waiting.length > countReviewed(waiting, marks))) {
        return { row, index };
      }
    }
  }, [matches, selectedIndex, showReview, hidden, waitingByZone, marks]);
  const last = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const selectedPage = Math.floor(selectedIndex / pageSize);
  const index = Math.min(last, page ?? Math.max(0, selectedPage));
  useImperativeHandle(read, () => ({ query, page: index }), [query, index]);
  const tabs = useRef<HTMLDivElement>(null);
  const focusZone = useRef<string | undefined>(undefined);
  const [changed, setChanged] = useState(false);
  useLayoutEffect(() => {
    if (!zone || selectedPage !== index || hidden) return;
    if (focusZone.current === zone) {
      focusZone.current = undefined;
      tabs.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
    revealPressedTab(tabs.current);
  }, [hidden, zone, selectedIndex, selectedPage, index]);
  if (hidden || (rows.length < 2 && !zone)) return null;
  const shown = matches.slice(index * pageSize, (index + 1) * pageSize).map(row => {
    const waiting = waitingByZone.get(row.key) ?? [];
    return { ...row, attention: row.attention + waiting.length, remaining: row.remaining + waiting.length - countReviewed(waiting, marks),
      picked: pickedByZone.get(row.key) };
  });
  const outside = zone && selectedPage !== index ? rows.find(row => row.key === zone) : undefined;
  return <nav className="fleet-zones" aria-label={t("missions.space.jump")}>
    <button type="button" aria-pressed={!zone} data-zone="" onClick={() => {
      setQuery("");
      setPage(0);
      choose();
    }}>{t("missions.space.allZones")} <b>{rows.length}</b></button>
    {next && <FleetBatchButton className="fleet-next-zone" targets={[next.row.key]}
      title={t("missions.space.nextUnreviewedZone") + " · " + next.row.path}
      onTargetsChanged={() => setChanged(true)} onClick={() => {
        setChanged(false);
        focusZone.current = next.row.key;
        setPage(Math.floor(next.index / pageSize));
        choose(next.row.key);
      }}>
      {t("missions.space.nextUnreviewedZone")} · <bdi>{next.row.name}</bdi> →
    </FleetBatchButton>}
    {next && changed && <span className="fleet-step-status" role="status">{t("missions.space.zoneChanged")}</span>}
    {outside && <button type="button" className="fleet-current-zone" title={outside.path}
      onClick={() => { setQuery(""); setPage(undefined); }}>
      {t("missions.space.showZone")} · <bdi>{outside.name}</bdi>
    </button>}
    {rows.length > pageSize && <input type="search" value={query}
      aria-label={t("missions.space.searchZones")} placeholder={t("missions.space.searchZones")}
      onChange={event => { setQuery(event.target.value); setPage(0); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Escape" && query) {
          event.preventDefault();
          setQuery("");
          setPage(undefined);
        } else if (event.key === "Enter" && shown.length === 1 && !last) {
          event.preventDefault();
          choose(shown[0].key);
        }
      }} />}
    {last > 0 && <div className="fleet-zone-pager">
      <button type="button" disabled={!index} aria-label={t("missions.space.prevZones")}
        onClick={() => setPage(index - 1)}>‹</button>
      <span>{index + 1} / {last + 1}</span>
      <button type="button" disabled={index === last} aria-label={t("missions.space.nextZones")}
        onClick={() => setPage(index + 1)}>›</button>
    </div>}
    <div ref={tabs} className="fleet-zone-tabs">
      {!shown.length && <span role="status">{t("missions.space.noZone")}</span>}
      {shown.map(row => <button key={row.key} type="button" title={row.path} data-zone={row.key}
        aria-pressed={zone === row.key} onClick={() => choose(row.key)}>
        <span aria-hidden="true">{row.group ? "◆" : "▱"}</span>
        <bdi>{row.name}</bdi>
        <b>{row.count}</b>
        {row.picked && <span className="fleet-zone-picked" aria-label={t("missions.space.picked", { count: row.picked })}>
          ✓ {row.picked}
        </span>}
        {!disconnected && row.attention > 0 &&
          <strong aria-label={t("missions.space.attentionCount", { count: row.attention })}>! {row.attention}</strong>}
        {showReview && row.attention > 0 && <span className="fleet-unreviewed-count" data-empty={!row.remaining}>
          {t("missions.space.unreviewedCount", { count: row.remaining })}
        </span>}
      </button>)}
    </div>
  </nav>;
});
