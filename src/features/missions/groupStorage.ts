import { useMemo, useState, useSyncExternalStore } from "react";
import { loadedProjectId } from "../../store/workspaceStorage";
import { newRequestId } from "./requestId";

export interface MissionGroup {
  id: string;
  name: string;
  members: string[];
}

// A group is a local view, never an execution policy. Do not persist goals, logs or paths.
const changed = "iyagi-mission-groups";
function subscribe(refresh: () => void) {
  window.addEventListener(changed, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(changed, refresh);
    window.removeEventListener("storage", refresh);
  };
}

function read(key: string): string | null {
  try { return localStorage.getItem(key) ?? "[]"; } catch { return null; }
}

function decode(raw: string | null): MissionGroup[] | null {
  if (raw === null) return null;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    const ids = new Set<string>();
    for (const row of rows) {
      if (typeof row?.id !== "string" || !row.id || ids.has(row.id) ||
          typeof row.name !== "string" || !row.name.trim() || !Array.isArray(row.members) ||
          !row.members.every((id: unknown) => typeof id === "string")) return null;
      ids.add(row.id);
    }
    return rows;
  } catch { return null; }
}

export function useMissionGroups() {
  const [key] = useState(() => `iyagi.missionGroups.v1.${loadedProjectId()}`);
  const raw = useSyncExternalStore(subscribe, () => read(key), () => "[]");
  const groups = useMemo(() => decode(raw), [raw]);

  function write(rows: MissionGroup[]) {
    try {
      localStorage.setItem(key, JSON.stringify(rows));
      window.dispatchEvent(new Event(changed));
      return true;
    } catch { return false; }
  }

  function save(id: string | null, name: string, members: string[]): string | null {
    if (!groups || read(key) !== raw || !name.trim()) return null;
    let nextId: string;
    try { nextId = id ?? newRequestId(); } catch { return null; }
    const next = { id: nextId, name: name.trim(), members: [...new Set(members)] };
    const selected = new Set(next.members);
    const rows = groups.map(group => group.id === id ? next
      : { ...group, members: group.members.filter(member => !selected.has(member)) });
    if (!id) rows.push(next);
    else if (!rows.includes(next)) return null;
    return write(rows) ? next.id : null;
  }

  function remove(id: string) {
    return !!groups && read(key) === raw && write(groups.filter(group => group.id !== id));
  }

  function attach(id: string, missionId: string) {
    // Creation can complete after the view unmounts. Merge with the latest membership.
    const rows = decode(read(key));
    if (!rows?.some(group => group.id === id)) return false;
    return write(rows.map(group => {
      const members = group.members.filter(member => member !== missionId);
      if (group.id === id) members.push(missionId);
      return { ...group, members };
    }));
  }
  return { groups: groups ?? [], available: groups !== null, save, remove, attach };
}
