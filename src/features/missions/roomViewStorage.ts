import { useMemo, useState, useSyncExternalStore } from "react";
import { loadedProjectId } from "../../store/workspaceStorage";
import { newRequestId } from "./requestId";
import { foldMissionSearch } from "./viewUtils";

// Membership is independent of group placement. Never store titles, paths or instruction bodies.
export type RoomView = { id: string; name: string; rooms: string[]; zoom: number; side: number };
type WriteResult = { error: "changed" | "failed" | "duplicate" } | { saved?: RoomView };
type PinError = "pinFailed" | "pinChanged";
const changed = "iyagi-room-views";
const storageKey = (project = loadedProjectId()) => "iyagi.fleet.roomViews.v1." + project;

function subscribe(refresh: () => void) {
  window.addEventListener(changed, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(changed, refresh);
    window.removeEventListener("storage", refresh);
  };
}

function read(key: string) {
  try { return localStorage.getItem(key) ?? "[]"; } catch { return null; }
}

function decodePins(raw: string | null, views: RoomView[] | null): ReadonlySet<string> | null {
  if (raw === null) return null;
  try {
    const ids: unknown = JSON.parse(raw);
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && id)) return null;
    if (!ids.length) return new Set<string>();
    const available = new Set(views?.map(view => view.id));
    return new Set<string>(ids.filter(id => available.has(id)));
  } catch { return null; }
}

export function samePinOrder(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function decode(raw: string | null): RoomView[] | null {
  if (raw === null) return null;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    const ids = new Set<string>();
    for (const row of rows) {
      if (typeof row?.id !== "string" || !row.id || ids.has(row.id) ||
          typeof row.name !== "string" || !row.name.trim() || row.name.length > 48 ||
          !Array.isArray(row.rooms) || !row.rooms.length || new Set(row.rooms).size !== row.rooms.length ||
          !row.rooms.every((id: unknown) => typeof id === "string" && id) ||
          ![60, 80, 100, 120, 140, 160].includes(row.zoom) || ![1, -1].includes(row.side)) return null;
      ids.add(row.id);
    }
    return rows;
  } catch { return null; }
}

export function roomViewNameTaken(views: RoomView[], id: string | undefined, name: string) {
  const normalized = foldMissionSearch(name.trim());
  return views.some(view => view.id !== id && foldMissionSearch(view.name) === normalized);
}

export function useRoomViewStore() {
  const [project] = useState(() => loadedProjectId());
  const key = storageKey(project);
  const pinKey = "iyagi.fleet.roomViewPins.v1." + project;
  const snapshot = useSyncExternalStore(subscribe, () => read(key), () => "[]");
  const views = useMemo(() => decode(snapshot), [snapshot]);
  // Changing presentation preferences must not invalidate an editor's view snapshot.
  const pinSnapshot = useSyncExternalStore(subscribe, () => views?.length ? read(pinKey) : "[]", () => "[]");
  const pinned = useMemo(() => decodePins(pinSnapshot, views), [pinSnapshot, views]);

  function updatePins(change: (current: ReadonlySet<string>) => readonly string[] | undefined): PinError | undefined {
    const current = decodePins(read(pinKey), views);
    const latest = read(key);
    if (!views || !pinned || !current || latest === null) return "pinFailed";
    const ids = key === storageKey() && latest === snapshot ? change(current) : undefined;
    if (!ids) {
      window.dispatchEvent(new Event(changed));
      return "pinChanged";
    }
    // Different points in history can have the same order. The cursor is session-only.
    if (samePinOrder([...current], ids)) return;
    try {
      localStorage.setItem(pinKey, JSON.stringify(ids));
      window.dispatchEvent(new Event(changed));
    } catch { return "pinFailed"; }
  }

  function setPinned(id: string, value: boolean) {
    return updatePins(current => {
      if (!views?.some(view => view.id === id) || pinned?.has(id) !== current.has(id)) return;
      // A pin toggle must preserve the current order, including edits from other windows.
      const next = new Set(current);
      if (value) next.add(id);
      else next.delete(id);
      return [...next];
    });
  }

  function reorderPins(expected: readonly string[], next: readonly string[]) {
    return updatePins(current => {
      if (!samePinOrder([...current], expected) || next.length !== current.size ||
          new Set(next).size !== current.size || !next.every(id => current.has(id))) return;
      return next;
    });
  }

  function write(expected: string, id: string | undefined, edit?: Omit<RoomView, "id">): WriteResult {
    if (!views) return { error: "failed" };
    const current = read(key);
    if (current === null) return { error: "failed" };
    if (key !== storageKey() || expected !== snapshot || current !== expected ||
        (id && !views.some(view => view.id === id))) {
      window.dispatchEvent(new Event(changed));
      return { error: "changed" };
    }
    try {
      const name = edit?.name.trim() ?? "";
      if (edit && roomViewNameTaken(views, id, name)) {
        return { error: "duplicate" };
      }
      const saved = edit && { id: id ?? newRequestId(), name, rooms: edit.rooms, side: edit.side, zoom: edit.zoom };
      const rows = saved ? (id ? views.map(v => v.id === id ? saved : v) : [...views, saved])
        : views.filter(v => v.id !== id);
      const next = JSON.stringify(rows);
      if (!decode(next)) return { error: "failed" };
      localStorage.setItem(key, next);
      if (id && !edit) {
        const pins = decodePins(read(pinKey), views);
        if (pins?.has(id)) {
          try { localStorage.setItem(pinKey, JSON.stringify([...pins].filter(pin => pin !== id))); }
          catch { /* The view was deleted. The next pin update will also prune missing IDs. */ }
        }
      }
      window.dispatchEvent(new Event(changed));
      return { saved };
    } catch { return { error: "failed" }; }
  }
  // Compare the open view even if another window's storage event hasn't arrived yet.
  function membershipCurrent(view: RoomView) {
    if (key !== storageKey()) return false;
    const raw = read(key);
    const latest = (raw === snapshot ? views : decode(raw))?.find(v => v.id === view.id);
    return latest === view || (!!latest && latest.rooms.length === view.rooms.length &&
      latest.rooms.every((id, index) => id === view.rooms[index]));
  }
  return { views, snapshot, write, membershipCurrent, pinned, setPinned, reorderPins };
}

export type RoomViewStore = ReturnType<typeof useRoomViewStore>;
