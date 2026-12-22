import { useMemo } from "react";
import type { Mission } from "../../generated/Mission";
import { fleetAttention } from "./missionStatus";
import { isReviewed, type AttentionMarks, type AttentionRoom } from "./attentionDirectory";
import type { RoomView } from "./roomViewStorage";

type Counts = { visible: number; attention: number; reviewed: number };

// Index memberships once. A room contributes to each of its tabs but only once to the queue.
export function useRoomViewAttention(views: RoomView[] | null | undefined, candidates: Mission[] | undefined,
  waiting: AttentionRoom[], disconnected: boolean, marks?: AttentionMarks, pinned?: ReadonlySet<string> | null) {
  const memberships = useMemo(() => {
    if (!views?.length) return;
    const index = new Map<string, RoomView[]>();
    for (const view of views) {
      for (const id of view.rooms) {
        const list = index.get(id);
        if (list) list.push(view);
        else index.set(id, [view]);
      }
    }
    return index;
  }, [views]);

  // Candidates already respect the global search, state and pin filters. No progress reads here.
  const base = useMemo(() => {
    if (!memberships || !candidates || !views) return;
    const counts = new Map<string, Counts>();
    for (const view of views) counts.set(view.id, { visible: 0, attention: 0, reviewed: 0 });
    const items: AttentionRoom[] = [];
    for (const mission of candidates) {
      const owners = memberships.get(mission.id);
      if (!owners) continue;
      const reason = !disconnected && fleetAttention(mission);
      if (reason) items.push({ mission, reason });
      for (const view of owners) {
        const row = counts.get(view.id)!;
        row.visible++;
        if (reason) row.attention++;
      }
    }
    return { counts, items, memberships, views, reviewed: 0 };
  }, [memberships, candidates, views, disconnected]);

  // Review changes only touch rooms needing attention. A shared room counts once in the combined list.
  const summary = useMemo(() => {
    if (!base || !marks?.size) return base;
    const counts = new Map(base.counts);
    let reviewed = 0;
    for (const item of base.items) {
      if (!isReviewed(item, marks)) continue;
      reviewed++;
      for (const view of base.memberships.get(item.mission.id)!) {
        const row = counts.get(view.id)!;
        counts.set(view.id, { ...row, reviewed: row.reviewed + 1 });
      }
    }
    return { ...base, counts, reviewed };
  }, [base, marks]);

  // The floor already excludes rooms with a summary reason from the live waiting list.
  const live = useMemo(() => {
    if (!summary || disconnected || !waiting.length) return summary;
    const extra = waiting.filter(item => summary.memberships.has(item.mission.id));
    if (!extra.length) return summary;
    const counts = new Map(summary.counts);
    let reviewed = summary.reviewed;
    for (const item of extra) {
      const marked = Number(isReviewed(item, marks));
      reviewed += marked;
      for (const view of summary.memberships.get(item.mission.id)!) {
        const row = counts.get(view.id)!;
        counts.set(view.id, { ...row, attention: row.attention + 1, reviewed: row.reviewed + marked });
      }
    }
    return { ...summary, counts, reviewed, items: summary.items.concat(extra) };
  }, [summary, waiting, disconnected, marks]);

  // Keep membership order stable for the default destination of a shared room.
  const ordered = useMemo(() => {
    if (!views || !pinned?.size) return views;
    const byId = new Map(views.map(view => [view.id, view]));
    const rows: RoomView[] = [];
    for (const id of pinned) {
      const view = byId.get(id);
      if (view) rows.push(view);
    }
    return rows.concat(views.filter(view => !pinned.has(view.id)));
  }, [views, pinned]);
  return useMemo(() => live && ordered ? { ...live, views: ordered, pinned } : undefined, [live, ordered, pinned]);
}

export type RoomViewAttention = NonNullable<ReturnType<typeof useRoomViewAttention>>;
