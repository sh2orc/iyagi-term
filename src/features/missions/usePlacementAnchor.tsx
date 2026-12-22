import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import type { MissionGroup } from "./groupStorage";
import { missionTitleIds } from "./labels";
import type { PlacementRoom } from "./RoomLayoutChanges";
import { placementMembers } from "./roomPlacementPlan";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";

export type PlacementAnchorDraft = {
  anchorQuery: string;
  // null means a previously selected room dropped out. Do not keep its ID.
  anchorId?: string | null;
};

export function usePlacementAnchor(enabled: boolean, group: MissionGroup, roster: Mission[],
  picked: ReadonlySet<string>, rooms: ReadonlyMap<string, PlacementRoom>, initial?: PlacementAnchorDraft) {
  const { t } = useI18n();
  const [query, setQuery] = useState(initial?.anchorQuery ?? "");
  const [selected, setSelected] = useState(initial?.anchorId);
  const input = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const fallback = t("missions.tabTitle");
  const options = useMemo(() => {
    if (!enabled) return [];
    // Keep filtered rooms in the saved order without exposing their names or IDs.
    const candidates: PlacementRoom[] = [];
    for (const id of placementMembers(group, roster, picked)) {
      const room = rooms.get(id);
      if (room) candidates.push(room);
    }
    const suffixes = missionTitleIds(candidates.map(room => room.mission), fallback);
    return candidates.map(({ mission: { id, title, repository_path }, position }) => {
      const suffix = suffixes.get(id);
      const name = (title || fallback) + (suffix ? " · " + suffix : "");
      // Keep the card's current number even if earlier candidates are moving or filtered out.
      return { id, name, path: repository_path, position, slot: position?.toString(),
        searchText: foldMissionSearch([title || fallback, id, repository_path].join(" ")) };
    });
  }, [enabled, group, roster, picked, rooms, fallback]);
  const needle = foldMissionSearch(query.trim());
  const matches = useMemo(() => {
    if (!needle) return options;
    return options.filter(fleetSearchFilter(needle));
  }, [needle, options]);
  const anchor = matches.find(option => option.id === selected);
  const choices = useMemo(() => matches.map(option => <option key={option.id} value={option.id} dir="auto">
    {option.position !== undefined && "#" + option.position + " · "}{option.name} · {option.path}
  </option>), [matches]);
  // A removed or filtered anchor must never silently retarget the next room.
  useLayoutEffect(() => {
    if (!enabled && selected !== undefined) setSelected(undefined);
    else if (selected && !anchor) setSelected(null);
    if (!enabled && query) setQuery("");
  }, [enabled, query, selected, anchor]);

  const lost = enabled && selected !== undefined && !anchor;
  const prompt = t(!options.length ? "missions.space.anchorEmpty"
    : !matches.length ? "missions.space.anchorMissing"
    : lost ? "missions.space.anchorLost" : "missions.space.anchorPrompt");
  const picker = enabled && options.length > 0 && <div className="fleet-placement-anchor">
    <div className="fleet-view-find-tools">
      <input ref={input} type="search" value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t("missions.space.anchorSearch")} placeholder={t("missions.space.anchorSearch")}
        onKeyDown={event => {
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
              event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape" && query) {
            event.preventDefault();
            setQuery("");
          }
          if (event.key !== "ArrowDown" && event.key !== "Enter") return;
          event.preventDefault();
          if (event.repeat || !matches.length) return;
          if (event.key === "Enter" && matches.length === 1) setSelected(matches[0].id);
          select.current?.focus();
        }} />
      {query && <button type="button" onClick={() => {
        setQuery("");
        input.current?.focus();
      }}>{t("missions.groups.clearSearch")}</button>}
    </div>
    <select ref={select} aria-label={t("missions.space.anchorRoom")} disabled={!matches.length}
      value={anchor?.id ?? ""} onChange={event => setSelected(event.target.value || undefined)}>
      <option value="">{t("missions.space.anchorOptions", { count: matches.length })}</option>
      {choices}
    </select>
  </div>;
  return { anchor, query, lost, picker, prompt };
}
