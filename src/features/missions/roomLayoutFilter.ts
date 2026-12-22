import type { RoomSlot } from "./roomPlacementHistory";

export const restoreFilters = ["all", "direct", "indirect", "floorOnly", "unchanged", "leaving"] as const;
export type RestoreFilter = typeof restoreFilters[number];

type ChangeRow = {
  room: { mission: { id: string }; key: string; label: string };
  from?: RoomSlot;
  to?: RoomSlot;
  floorOnly?: number;
};

export function changeKind(row: ChangeRow, direct?: ReadonlySet<string>): "direct" | "indirect" | "floorOnly" | undefined {
  if (row.floorOnly !== undefined) return "floorOnly";
  if (!direct || (!row.from && !row.to)) return;
  return direct.has(row.room.mission.id) ? "direct" : "indirect";
}

// Use the same group names as the floor zones. An absent endpoint represents
// the original repository, regardless of its path. Only index visible rows.
export function indexLayoutRoutes(rows: readonly ChangeRow[], destination?: {
  name: string;
  savedRows: readonly { room: ChangeRow["room"]; floor: { saved: number; position?: number } }[];
}) {
  const routes = new Map<string, { from?: string; to?: string; changes: number; saved: number; floor: number }>();
  const byRoom = new Map<string, string>();
  // Only rooms present in both Changes and Saved order have a link between them.
  const linkedSlots = new Map<string, { saved: number; position?: number }>();
  function register(room: ChangeRow["room"], from?: string, to?: string) {
    const key = JSON.stringify([from, to]);
    let route = routes.get(key);
    if (!route) {
      route = { from, to, changes: 0, saved: 0, floor: 0 };
      routes.set(key, route);
    }
    byRoom.set(room.mission.id, key);
    return route;
  }
  const current = (room: ChangeRow["room"]) => room.key.startsWith("group:") ? room.label : undefined;
  for (const { room, from, to } of rows) {
    const group = current(room);
    const route = from || to ? register(room, from?.group.name, to?.group.name) : register(room, group, group);
    route.changes++;
  }
  // Saved order includes unchanged neighbours absent from Changes. A room
  // leaving the search still has a saved slot, but no projected floor number.
  if (destination) for (const { room, floor } of destination.savedRows) {
    const key = byRoom.get(room.mission.id);
    if (key) linkedSlots.set(room.mission.id, floor);
    const route = key ? routes.get(key)! : register(room, current(room), destination.name);
    route.saved++;
    if (floor.position !== undefined) route.floor++;
  }
  return { routes, byRoom, linkedSlots };
}

// Each menu counts the results of the other menu, so a zero-result
// intersection still offers useful alternatives in either direction.
export function filterLayoutRows<T extends ChangeRow>(rows: T[], index: ReturnType<typeof indexLayoutRoutes>,
  route: string, filter: RestoreFilter, direct?: ReadonlySet<string>, leaving?: ReadonlySet<string>) {
  const counts = { all: 0, direct: 0, indirect: 0, floorOnly: 0, unchanged: 0, leaving: 0 };
  const routeCounts = new Map<string, number>();
  const matches: T[] = [];
  let total = 0;
  for (const row of rows) {
    const id = row.room.mission.id;
    const key = index.byRoom.get(id)!;
    const kind = changeKind(row, direct) ?? "unchanged";
    const exits = leaving?.has(id);
    const inRoute = !route || route === key;
    if (inRoute) {
      counts.all++;
      counts[kind]++;
      if (exits) counts.leaving++;
    }
    if (filter !== "all" && filter !== kind && !(filter === "leaving" && exits)) continue;
    total++;
    routeCounts.set(key, (routeCounts.get(key) ?? 0) + 1);
    if (inRoute) matches.push(row);
  }
  return { counts, routeCounts, total, matches };
}
