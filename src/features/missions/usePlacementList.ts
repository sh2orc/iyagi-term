import { useImperativeHandle, useMemo, useRef, type RefObject } from "react";

type ListRoom = { mission: { id: string }; key: string };
type ListItem = ListRoom | { room: ListRoom };
type VisitZones = ReadonlyMap<string, readonly number[]>;
type ListControls = {
  activate: (index: number, id: string) => void;
  button: (index: number) => HTMLButtonElement | null | undefined;
};

// Index the filtered list only when the user visits a room. A zone can span
// several pages and need not occupy consecutive rows.
function placementSource(items: readonly ListItem[]) {
  function at(index: number) {
    const item = items[index];
    return "room" in item ? item.room : item;
  }
  let directory: VisitZones | undefined;
  function zones() {
    if (directory) return directory;
    const entries = new Map<string, number[]>();
    for (let i = 0; i < items.length; i++) {
      const key = at(i).key;
      const positions = entries.get(key);
      if (positions) positions.push(i);
      else entries.set(key, [i]);
    }
    directory = entries;
    return directory;
  }
  return { length: items.length, at, zones };
}

type PlacementList = ReturnType<typeof placementSource> & ListControls;
export type PlacementPoint = {
  id: string;
  key: string;
  index: number;
  total: number;
  list: RefObject<PlacementList | null>;
  zones: VisitZones;
  zoneOnly: boolean;
  bookmarks?: ReadonlyMap<string, { id: string; index: number }>;
};
export type FindPlacementRoom = (point: PlacementPoint) => void;

// The same number of matches can represent different zones after a live update.
function sameZones(before: VisitZones, after: VisitZones) {
  if (before === after) return true;
  if (before.size !== after.size) return false;
  for (const [key, positions] of before) {
    const next = after.get(key);
    if (!next || positions.length !== next.length) return false;
    // The first room and count may be unchanged even if two later rooms traded zones.
    for (let i = 0; i < positions.length; i++) if (positions[i] !== next[i]) return false;
  }
  return true;
}

// Resolve the current row after each page change. The old page's buttons may be gone.
export function placementOpener(point: PlacementPoint) {
  const list = point.list.current;
  if (!list || list.length !== point.total || !sameZones(point.zones, list.zones())) return;
  const item = list.at(point.index);
  if (!item || item.mission.id !== point.id || item.key !== point.key) return;
  const button = list.button(point.index);
  if (button?.isConnected) return button;
}

function activate(list: RefObject<PlacementList | null>, index: number, previous?: PlacementPoint): PlacementPoint | undefined {
  const rows = list.current;
  if (!rows || index < 0 || index >= rows.length) return;
  const item = rows.at(index);
  const id = item.mission.id;
  let bookmarks = previous?.bookmarks;
  if (previous && previous.key !== item.key) {
    bookmarks = new Map(bookmarks).set(previous.key, { id: previous.id, index: previous.index });
  }
  rows.activate(index, id);
  return { list, index, id, key: item.key, total: rows.length, zones: rows.zones(),
    zoneOnly: previous?.zoneOnly ?? false, bookmarks };
}

// Keep the absolute position for paging, bookmarks and Escape. Only the two
// arrows and the position readout use the selected zone's order.
export function placementSteps(point: PlacementPoint) {
  const positions = point.zoneOnly ? point.zones.get(point.key) : undefined;
  const index = positions ? positions.indexOf(point.index) : point.index;
  const total = positions?.length ?? point.total;
  function absolute(at: number) {
    if (index < 0 || at < 0 || at >= total) return;
    return positions ? positions[at] : at;
  }
  return { index, total, previous: absolute(index - 1), next: absolute(index + 1) };
}

export function visitPlacementIndex(point: PlacementPoint, target: number | undefined) {
  if (target === undefined || target < 0 || target >= point.total || !placementOpener(point)) return;
  if (point.zoneOnly && point.list.current?.at(target).key !== point.key) return;
  return activate(point.list, target, point);
}

export function visitPlacementZone(point: PlacementPoint, key: string) {
  const zone = point.zones.get(key);
  if (!zone || key === point.key || !placementOpener(point)) return;
  const bookmark = point.bookmarks?.get(key);
  let index = zone[0];
  const list = point.list.current;
  if (bookmark && list) {
    const room = list.at(bookmark.index);
    // A live sort can move the remembered room within its zone.
    index = room.key === key && room.mission.id === bookmark.id ? bookmark.index
      : zone.find(position => list.at(position).mission.id === bookmark.id) ?? index;
  }
  return activate(point.list, index, point);
}

export function usePlacementList(find: FindPlacementRoom, items: readonly ListItem[], controls: ListControls) {
  const list = useRef<PlacementList | null>(null);
  const source = useMemo(() => placementSource(items), [items]);
  useImperativeHandle(list, () => ({ ...source, ...controls }));
  return (index: number) => {
    const point = activate(list, index);
    if (point) find(point);
  };
}
