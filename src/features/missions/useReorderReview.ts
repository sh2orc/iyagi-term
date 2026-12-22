import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LayoutSearch } from "./RoomLayoutChanges";
import type { SelectionReorder } from "./roomSelectionHistory";

export type ReviewDirection = "undo" | "redo";
type Steps = Partial<Record<ReviewDirection, SelectionReorder>>;
export type ReorderReviewDraft = Steps & {
  open?: ReviewDirection;
  searches: Partial<Record<ReviewDirection, LayoutSearch>>;
};

// These bookmarks belong to one pair of adjacent selection steps. A new
// branch can reuse the same positions and IDs with a different order.
export function useReorderReview({ undo, redo }: Steps, initial?: ReorderReviewDraft) {
  const [saved, setSaved] = useState(initial);
  const draft = saved && saved.undo === undo && saved.redo === redo ? saved : undefined;
  const readSearch = useRef<LayoutSearch>(null);
  const reset = useCallback(() => setSaved(undefined), []);
  useLayoutEffect(() => {
    if (saved && !draft) reset();
  }, [draft, saved, reset]);

  // Read only when leaving the list. Typing and paging stay local to the list.
  const readDraft = useCallback(() => {
    if (!draft?.open || !readSearch.current) return draft;
    return { ...draft, searches: { ...draft.searches, [draft.open]: readSearch.current } };
  }, [draft]);
  function toggle(direction?: ReviewDirection) {
    const current = readDraft();
    if (!current && !direction) return;
    const open = current?.open === direction ? undefined : direction;
    setSaved({ undo, redo, open, searches: current?.searches ?? {} });
  }
  const open = draft?.open;
  const search = (direction: ReviewDirection) => draft?.searches[direction];
  return { open, toggle, reset, readDraft, readSearch, search };
}
