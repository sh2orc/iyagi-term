import type { Mission } from "../../generated/Mission";
import type { RoomViewAttention } from "./useRoomViewAttention";
import { foldMissionSearch } from "./viewUtils";

export const attentionLabels = {
  decision: "missions.list.group.decision",
  acceptance: "missions.list.group.acceptance",
  failed: "missions.missionState.failed",
  waiting: "missions.talk.waiting",
} as const;
export type Reason = keyof typeof attentionLabels;
export type AttentionRoom = { mission: Mission; reason: Reason; waitingCount?: number };
export type AttentionMarks = ReadonlyMap<string, string>;

// A mark covers one version of one request. Activity-only updates can advance revision.
export function attentionVersion({ mission, reason, waitingCount }: AttentionRoom) {
  return JSON.stringify([mission.semantic_revision ?? mission.revision, reason, mission.state, mission.phase,
    mission.open_decision_count, mission.candidate_id, mission.failure_code, waitingCount]);
}

export function isReviewed(item: AttentionRoom, marks?: AttentionMarks) {
  const stamp = marks?.get(item.mission.id);
  return stamp !== undefined && stamp === attentionVersion(item);
}

export function countReviewed(items: AttentionRoom[], marks?: AttentionMarks) {
  if (!marks?.size) return 0;
  let count = 0;
  for (const item of items) if (isReviewed(item, marks)) count++;
  return count;
}

export type AttentionFilter = {
  source: "floor" | "saved";
  filter?: Reason;
  query: string;
  viewId: string;
};
export type AttentionPosition = AttentionFilter & {
  roomId: string;
  index: number;
  previousId?: string;
  nextId?: string;
};

export function attentionDirectory(items: AttentionRoom[], groups: ReadonlyMap<string, string>,
  { unreviewedOnly, ...selection }: AttentionFilter & { unreviewedOnly: boolean },
  saved?: RoomViewAttention, marks?: AttentionMarks) {
  const across = selection.source === "saved" ? saved : undefined;
  const chosen = across?.views.find(view => view.id === selection.viewId);
  // An external delete must never widen a saved-view search to another view or the floor.
  const removed = selection.source === "saved" && (!across || (!!selection.viewId && !chosen));
  const source = removed ? [] : across?.items ?? items;
  const counts = { decision: 0, acceptance: 0, failed: 0, waiting: 0 };
  const needle = foldMissionSearch(selection.query.trim());
  const matches: AttentionRoom[] = [];
  const positions = new Map<string, number>();
  const reviewed = new Map<string, AttentionRoom>();
  for (const item of source) {
    const { mission, reason } = item;
    if (chosen && !across?.memberships.get(mission.id)?.includes(chosen)) continue;
    if (needle && ![mission.title, mission.id, mission.repository_path, groups.get(mission.id) ?? ""]
      .some(value => foldMissionSearch(value).includes(needle))) continue;
    const marked = isReviewed(item, marks);
    if (!unreviewedOnly || !marked) counts[reason]++;
    if (selection.filter && selection.filter !== reason) continue;
    if (marked) {
      reviewed.set(mission.id, item);
      if (unreviewedOnly) continue;
    }
    positions.set(mission.id, matches.length);
    matches.push(item);
  }
  function destination(id: string, currentView?: string) {
    const owners = across?.memberships.get(id);
    return chosen ?? owners?.find(view => view.id === currentView) ?? owners?.[0];
  }
  function positionAt(index: number): AttentionPosition {
    // Remember adjacent IDs only. Live refreshes may resolve the current room and earlier rows together.
    return {
      ...selection, index, roomId: matches[index].mission.id,
      previousId: matches[index - 1]?.mission.id, nextId: matches[index + 1]?.mission.id,
    };
  }
  const reviewTotal = matches.length + (unreviewedOnly ? reviewed.size : 0);
  return { matches, positions, counts, reviewed, reviewTotal, unreviewedOnly, removed, chosen, destination, positionAt,
    total: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

export function attentionSteps(positions: ReadonlyMap<string, number>, position: AttentionPosition) {
  const size = positions.size;
  const current = positions.get(position.roomId) ?? -1;
  function adjacent(direction: -1 | 1) {
    if (!size || (size === 1 && current === 0)) return;
    if (current >= 0) return (current + direction + size) % size;
    const id = direction === 1 ? position.nextId : position.previousId;
    const neighbor = id ? positions.get(id) : undefined;
    if (neighbor !== undefined) return neighbor;
    const gap = Math.min(position.index, size);
    return (direction === 1 ? gap : gap + size - 1) % size;
  }
  return { current, size, previous: adjacent(-1), next: adjacent(1) };
}
