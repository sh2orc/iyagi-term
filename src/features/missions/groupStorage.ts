import { useMemo, useState, useSyncExternalStore } from "react";
import { loadedProjectId } from "../../store/workspaceStorage";
import { newRequestId } from "./requestId";

export interface MissionGroup {
  id: string;
  name: string;
  members: string[];
  arranged?: boolean;
}

export type GroupSaveError = "changed" | "failed";
type GroupWriteResult = { id: string; snapshot: string } | { error: GroupSaveError };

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

export function decodeMissionGroups(raw: string | null): MissionGroup[] | null {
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

// A room can belong to only one group. Preview and save the same source removals.
export function replaceMissionGroup(groups: MissionGroup[], next: MissionGroup) {
  const selected = new Set(next.members);
  return groups.map(group => group.id === next.id ? next
    : { ...group, members: group.members.filter(member => !selected.has(member)) });
}

export function useMissionGroups() {
  const [key] = useState(() => `iyagi.missionGroups.v1.${loadedProjectId()}`);
  const raw = useSyncExternalStore(subscribe, () => read(key), () => "[]");
  const groups = useMemo(() => decodeMissionGroups(raw), [raw]);

  function write(value: MissionGroup[] | string, current?: string) {
    try {
      const snapshot = typeof value === "string" ? value : JSON.stringify(value);
      if (snapshot === current) return snapshot;
      localStorage.setItem(key, snapshot);
      window.dispatchEvent(new Event(changed));
      return snapshot;
    } catch { return null; }
  }

  function writeCurrent(id: string, value: MissionGroup[] | string): GroupWriteResult {
    if (key !== `iyagi.missionGroups.v1.${loadedProjectId()}`) return { error: "changed" };
    const current = read(key);
    if (current === null) return { error: "failed" };
    if (current !== raw) {
      // 다른 창의 storage 이벤트보다 먼저 저장·삭제를 시도해도 최신 목록으로 안내한다.
      window.dispatchEvent(new Event(changed));
      return { error: "changed" };
    }
    const snapshot = write(value, current);
    return snapshot ? { id, snapshot } : { error: "failed" };
  }

  function restore(snapshot: string, expected: string): { groups: MissionGroup[] } | { error: GroupSaveError } {
    if (raw !== expected) return { error: "changed" };
    const restored = decodeMissionGroups(snapshot);
    if (!restored) return { error: "failed" };
    // Keep the exact stored representation so the next history step can compare it.
    const result = writeCurrent("", snapshot);
    return "error" in result ? result : { groups: restored };
  }

  function save(id: string | null, name: string, members: string[], arrange = false): GroupWriteResult {
    if (!groups || !name.trim()) return { error: "failed" };
    let nextId: string;
    try { nextId = id ?? newRequestId(); } catch { return { error: "failed" }; }
    const next: MissionGroup = { id: nextId, name: name.trim(), members: [...new Set(members)] };
    const arranged = arrange || groups.find(group => group.id === id)?.arranged === true;
    if (arranged) next.arranged = true;
    const rows = replaceMissionGroup(groups, next);
    if (id === null) {
      if (rows.includes(next)) return { error: "failed" };
      rows.push(next);
    } else if (!rows.includes(next)) return { error: "changed" };
    return writeCurrent(next.id, rows);
  }

  function remove(id: string): GroupWriteResult {
    if (!groups) return { error: "failed" };
    const rows = groups.filter(group => group.id !== id);
    if (rows.length === groups.length) return { error: "changed" };
    return writeCurrent(id, rows);
  }

  // A multi-room move back to repositories may affect several groups. Commit it in one write.
  function detach(ids: ReadonlySet<string>): GroupWriteResult {
    if (!groups || !ids.size) return { error: "failed" };
    const rows = groups.map(group => ({ ...group, members: group.members.filter(id => !ids.has(id)) }));
    return writeCurrent("", rows);
  }

  function attach(id: string, missionId: string): "attached" | "assignedElsewhere" | "failed" {
    // 생성 응답을 다시 받기 전에 다른 창에서 배정한 작업은 소속과 표시 순서를 유지한다.
    const rows = decodeMissionGroups(read(key));
    if (!rows) return "failed";
    const owner = rows.find(group => group.members.includes(missionId));
    if (owner) return owner.id === id ? "attached" : "assignedElsewhere";
    const target = rows.find(group => group.id === id);
    if (!target) return "failed";
    target.members.push(missionId);
    return write(rows) ? "attached" : "failed";
  }
  return { groups: groups ?? [], available: groups !== null, snapshot: raw, save, remove, attach, detach, restore,
    unchanged: () => raw !== null && read(key) === raw };
}
