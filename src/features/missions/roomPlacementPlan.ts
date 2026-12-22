import type { Mission } from "../../generated/Mission";
import type { MissionGroup } from "./groupStorage";
import { pinnedFirst } from "./roomLayout";

export type PlacementMode = "end" | "start" | "incoming" | "before" | "after";
export type PlacementPlan = {
  ids: string[];
  members: string[];
  incoming: number;
  existing: number;
};

type Roster = readonly Pick<Mission, "id">[];
export type PlacementPosition = { saved: number; position?: number; pinned: boolean };
export const positionFilters = ["all", "different", "earlier", "later", "same", "outside"] as const;
export type PositionFilter = typeof positionFilters[number];

// Both numbers describe the proposed layout. Hidden slots and pins can change their difference.
export function positionDifference(floor?: PlacementPosition) {
  return floor?.position === undefined ? undefined : floor.position - floor.saved;
}

export function filterPositions<T extends { floor?: PlacementPosition }>(rows: T[], filter: PositionFilter,
  routes?: { selected: string; keyOf: (row: T) => string }) {
  const counts = { all: 0, different: 0, earlier: 0, later: 0, same: 0, outside: 0 };
  const routeCounts = new Map<string, number>();
  const matches: T[] = [];
  const showAll = filter === "all" && !routes?.selected;
  let total = 0;
  for (const row of rows) {
    const delta = positionDifference(row.floor);
    const category = delta === undefined ? "outside" : delta < 0 ? "earlier" : delta > 0 ? "later" : "same";
    const different = category === "earlier" || category === "later";
    const key = routes?.keyOf(row);
    const inRoute = !routes?.selected || key === routes.selected;
    // Each menu shows the choices remaining under the other filter.
    if (inRoute) {
      counts.all++;
      counts[category]++;
      if (different) counts.different++;
    }
    if (filter !== "all" && filter !== category && !(filter === "different" && different)) continue;
    total++;
    if (key) routeCounts.set(key, (routeCounts.get(key) ?? 0) + 1);
    if (inRoute && !showAll) matches.push(row);
  }
  return { counts, routeCounts, total, matches: showAll ? rows : matches };
}

// Start from the saved slots, then apply the current view and pin priority before paging.
// A single insertion can occupy two separate ranges when only some moving rooms are pinned.
export function placementFloor<T>(plan: PlacementPlan, rooms: ReadonlyMap<string, T>, pins?: ReadonlySet<string>,
  matches?: (room: T) => boolean) {
  const moving = new Set(plan.ids);
  const leavingIds = new Set<string>();
  const savedRows: { id: string; room: T; floor: PlacementPosition }[] = [];
  plan.members.forEach((id, index) => {
    const room = rooms.get(id);
    if (room === undefined) return;
    if (moving.has(id) && matches && !matches(room)) leavingIds.add(id);
    savedRows.push({ id, room, floor: { saved: index + 1, pinned: !!pins?.has(id) } });
  });
  // Both lists share the same slots. Rooms leaving the search keep their saved number only.
  const visible = leavingIds.size ? savedRows.filter(row => !leavingIds.has(row.id)) : savedRows;
  const rows = pinnedFirst(visible, pins);
  const ranges: { start: number; end: number }[] = [];
  let pinnedCount = 0;
  let previousMovingSlot = 0;
  let reordered = false;
  rows.forEach(({ id, floor }, index) => {
    const position = index + 1;
    floor.position = position;
    if (floor.pinned) pinnedCount++;
    if (moving.has(id)) {
      // Skipping a hidden room or shifting the whole block does not reverse any pair.
      if (floor.saved < previousMovingSlot) reordered = true;
      previousMovingSlot = floor.saved;
      const last = ranges[ranges.length - 1];
      if (last && last.end + 1 === position) last.end = position;
      else ranges.push({ start: position, end: position });
    }
  });
  const positions = ranges.map(({ start, end }) => start === end ? String(start) : start + "–" + end).join(", ");
  return { rows, savedRows, positions, pinnedCount, reordered, moving, leavingIds, leaving: leavingIds.size,
    hiddenCount: plan.members.length - rows.length };
}

// The anchor picker and the saved plan must agree even when pins or filters affect the floor.
export function placementMembers(group: MissionGroup, roster: Roster, moving?: ReadonlySet<string>) {
  let members = [...new Set(group.members)].filter(id => !moving?.has(id));
  // Automatic groups start in display order. Leave the slots of hidden members intact.
  if (!group.arranged) {
    const remaining = new Set(members);
    const shown = roster.filter(m => remaining.has(m.id)).map(m => m.id);
    const included = new Set(shown);
    let offset = 0;
    members = members.map(id => included.has(id) ? shown[offset++] : id);
  }
  return members;
}

// All entry points use the same saved order, including a drop before a particular room.
export function planRoomPlacement(group: MissionGroup, picked: ReadonlySet<string>, roster: Roster,
  mode: PlacementMode = "end", anchor?: string): PlacementPlan | undefined {
  const original = new Set(group.members);
  const incoming = [...picked].filter(id => !original.has(id));
  const ids = mode === "incoming" ? incoming : [...picked];
  if (!ids.length) return;
  const members = placementMembers(group, roster, mode === "incoming" ? undefined : picked);
  let index = mode === "start" ? 0 : members.length;
  // An explicit drop target also overrides the default append position.
  if (anchor !== undefined || mode === "before" || mode === "after") {
    if (!anchor) return;
    const position = members.indexOf(anchor);
    if (position < 0) return;
    index = mode === "after" ? position + 1 : position;
  }
  members.splice(index, 0, ...ids);
  return { ids, members, incoming: incoming.length, existing: picked.size - incoming.length };
}
