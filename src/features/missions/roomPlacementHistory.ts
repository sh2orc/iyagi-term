import type { MissionGroup } from "./groupStorage";
import { createMoveHistory, type MoveHistory } from "./moveHistory";
import { pinnedFirst } from "./roomLayout";

export type RoomMove = {
  before: string;
  after: string;
  ids: string[];
  destination?: string;
  action: "create" | "move" | "order" | "detach";
};

// Adjacent steps share the same serialized layout. Keep history in the dashboard draft only.
export type RoomHistory = MoveHistory<RoomMove> & { restoredIds?: string[] };
export const { currentLayout, recordMove, historyStep, historyTarget } = createMoveHistory<string, RoomMove>();

export type RoomSlot = { group: MissionGroup; position?: number };
type RoomChange = { id: string; from?: RoomSlot; to?: RoomSlot };

// A jump can cross several moves. Exclude rooms whose final location did not change
// and neighbours whose slot only shifted because another room was inserted.
export function restoredRoomIds(history: RoomHistory, position: number, changes: readonly RoomChange[]) {
  const changed = new Set(changes.map(change => change.id));
  const ids: string[] = [];
  const start = Math.min(position, history.applied);
  const end = Math.max(position, history.applied);
  for (let i = start; i < end; i++) {
    for (const id of history.moves[i].ids) if (changed.delete(id)) ids.push(id);
  }
  return ids;
}

// Text search can change when a room moves. Other filters stay in effect even when clearing it.
export type RoomSearch = {
  query: string;
  canReveal: (id: string) => boolean;
  matches: (id: string, destination: string) => boolean;
  clear: () => void;
};

export function restoreVisibility(changes: readonly RoomChange[],
  rooms: { has(id: string): boolean }, search?: RoomSearch, moved: readonly string[] = []) {
  const leaving = new Set<string>();
  const returning = new Set<string>();
  let focusId: string | undefined;
  for (const { id, from, to } of changes) {
    const visible = rooms.has(id);
    if (search && from?.group.name !== to?.group.name && (visible || search.canReveal(id))) {
      const matches = search.matches(id, to?.group.name ?? "");
      if (visible && !matches) leaving.add(id);
      if (!visible && matches) returning.add(id);
    }
    if (visible && !leaving.has(id)) focusId ??= id;
  }
  // A neighbour shifted by an insertion may precede every directly moved room in the saved order.
  const direct = moved.find(id => rooms.has(id) && !leaving.has(id)) ?? moved.find(id => returning.has(id));
  return { leaving, returning, focusId: direct ?? focusId ?? returning.values().next().value };
}

// Compare saved positions, including rooms outside the current filters. Automatic
// groups follow the live roster, so their member array does not define positions.
function layoutIndex(groups: MissionGroup[], include?: ReadonlySet<string>) {
  const slots = new Map<string, RoomSlot>();
  const ids = new Set<string>();
  for (const group of groups) {
    ids.add(group.id);
    group.members.forEach((id, index) => {
      if (include && !include.has(id)) return;
      slots.set(id, { group, position: group.arranged === true ? index + 1 : undefined });
    });
  }
  return { slots, ids };
}

export function currentRoomSlots(groups: MissionGroup[], ids: readonly string[]) {
  return layoutIndex(groups, new Set(ids)).slots;
}

export type RoomRosterOrder = (ids: ReadonlySet<string>) => string[];

// A pinned room entering or leaving a group can shift neighbours whose saved
// slots never change. Include both sides, even when the moved room is hidden.
export function projectRoomFloor(groups: MissionGroup[], changes: readonly RoomChange[], references: readonly string[],
  rooms: ReadonlyMap<string, { position?: number }>,
  { leaving, returning, pins, rosterOrder, destination }: {
    leaving: ReadonlySet<string>;
    returning?: ReadonlySet<string>;
    pins?: ReadonlySet<string>;
    rosterOrder?: RoomRosterOrder;
    destination?: { groupId: string; rows: readonly { id: string }[] };
  }) {
  const affected = new Set<string>();
  const changed = new Set<string>();
  for (const { id, from, to } of changes) {
    changed.add(id);
    if (from) affected.add(from.group.id);
    if (to) affected.add(to.group.id);
  }
  const referenced = new Set(references);
  const positions = new Map<string, number>();
  const shifted = new Map<string, number>();
  const automatic = new Map<string, string[]>();
  const eligible = (id: string) => (rooms.has(id) && !leaving.has(id)) || returning?.has(id);
  function record({ id }: { id: string }, index: number) {
    // Returning rooms occupy a slot without exposing their identity in the preview.
    const room = rooms.get(id);
    if (!room) return;
    const next = index + 1;
    if (!changed.has(id) && room.position !== undefined && room.position !== next) shifted.set(id, next);
    if (changed.has(id) || referenced.has(id) || shifted.has(id)) positions.set(id, next);
  }
  function numberGroup(ids: string[]) {
    pinnedFirst(ids.map(id => ({ id })), pins).forEach(record);
  }
  for (const group of groups) {
    if (destination?.groupId === group.id) {
      // The placement preview has already applied search and pin priority here.
      destination.rows.forEach(record);
      continue;
    }
    if (!affected.has(group.id) && (!referenced.size || !group.members.some(id => referenced.has(id)))) continue;
    const ids = [...new Set(group.members)].filter(eligible);
    if (group.arranged) numberGroup(ids);
    else if (rosterOrder) {
      const ordered: string[] = [];
      for (const id of ids) automatic.set(id, ordered);
    }
  }
  // Ask for the live order once, even when several automatic groups change.
  if (automatic.size && rosterOrder) {
    for (const id of rosterOrder(new Set(automatic.keys()))) automatic.get(id)?.push(id);
    for (const ids of new Set(automatic.values())) numberGroup(ids);
  }
  return { positions, shifted };
}

export function compareRoomLayouts(current: MissionGroup[], target: MissionGroup[]) {
  const before = layoutIndex(current);
  const after = layoutIndex(target);
  const changes: RoomChange[] = [];
  for (const id of new Set([...after.slots.keys(), ...before.slots.keys()])) {
    const from = before.slots.get(id);
    const to = after.slots.get(id);
    if (from?.group.id !== to?.group.id || from?.position !== to?.position) changes.push({ id, from, to });
  }
  return {
    changes,
    created: target.filter(group => !before.ids.has(group.id)),
    removed: current.filter(group => !after.ids.has(group.id)),
  };
}
