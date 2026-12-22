import { createMoveHistory, type MoveHistory } from "./moveHistory";

export type SelectionOrderDraft = { query: string; active?: string; zone?: string; outside?: boolean };
type Reorder = { kind: "group" | "move" } | { kind: "zone"; key: string; from: number; to: number };
type Refinement = { before: Set<string>; after: Set<string>; list: SelectionOrderDraft } &
  ({ keep: boolean } | (Reorder & { changed: number }));
export type SelectionHistory = MoveHistory<Refinement>;
export type SelectionReorder = Extract<Refinement, { changed: number }>;
export type SelectionAction = { matches: ReadonlySet<string>; keep: boolean } | "undo" | "redo"
  | { position: number; target: ReadonlySet<string> }
  | (Reorder & { order: readonly string[]; active?: string });

// Like saved moves, adjacent refinements share a snapshot. Each set preserves selection order.
const { recordMove, historyStep, historyTarget } = createMoveHistory<Set<string>, Refinement>();

export function selectionAt(history: SelectionHistory, position: number) {
  return position === 0 ? history.moves[0].before : history.moves[position - 1].after;
}

type ZoneBlock = { key: string; ids: string[] };

// The anchor shifts left when the moving item is removed from an earlier slot.
export function relativeSelectionIndex(from: number, anchor: number, side: "before" | "after") {
  if (from === anchor) return from;
  const remainingIndex = anchor - (from < anchor ? 1 : 0);
  return side === "after" ? remainingIndex + 1 : remainingIndex;
}

// Only offer block moves once every zone occupies a single run in the list.
export function selectionZones(entries: readonly { key: string; mission: { id: string } }[]) {
  const zones = new Map<string, ZoneBlock>();
  let mixed = false;
  let previous: string | undefined;
  for (const { key, mission } of entries) {
    const block = zones.get(key);
    if (block) {
      if (previous !== key) mixed = true;
      block.ids.push(mission.id);
    } else zones.set(key, { key, ids: [mission.id] });
    previous = key;
  }
  const blocks = [...zones.values()];
  return mixed ? { grouped: blocks.flatMap(block => block.ids) } : { blocks };
}

export function moveSelectionZone(blocks: readonly ZoneBlock[], from: number, to: number, active?: string) {
  if (from === to || !blocks[from] || !blocks[to]) return;
  const next = blocks.slice();
  const [block] = next.splice(from, 1);
  next.splice(to, 0, block);
  return {
    kind: "zone" as const, key: block.key, from: from + 1, to: to + 1,
    active: active && block.ids.includes(active) ? active : block.ids[0],
    order: next.flatMap(item => item.ids),
  };
}

// Compare the order of shared rooms so removing one room does not flag every
// subsequent room as reordered. The target numbers always belong to the full step.
export function compareSelection(current: ReadonlySet<string>, target: ReadonlySet<string>) {
  const order = new Map<string, number>();
  const difference = new Set<string>();
  const reordered = new Map<string, number>();
  const shared: string[] = [];
  const before = new Map<string, number>();
  for (const id of current) {
    before.set(id, before.size + 1);
    if (target.has(id)) shared.push(id);
    else difference.add(id);
  }
  let rank = 0;
  for (const id of target) {
    order.set(id, order.size + 1);
    const previous = before.get(id);
    if (previous === undefined) difference.add(id);
    else if (shared[rank++] !== id) {
      difference.add(id);
      reordered.set(id, previous);
    }
  }
  // Each step can remove or reorder rooms, never introduce new ones. Preserve
  // the old slots of removed rooms while showing survivors in the target order.
  const ids = [...target];
  if (current.size > target.size) {
    let slot = 0;
    const shown = [...current].map(id => target.has(id) ? ids[slot++] : id);
    return { ids: shown, order, before, difference, reordered };
  }
  return { ids, order, before, difference, reordered };
}

export function refineRooms(ids: Set<string>, history: SelectionHistory | undefined,
  list: SelectionOrderDraft, action: SelectionAction) {
  if (typeof action === "string" || "position" in action) {
    if (!history) return;
    const step = typeof action === "string" ? historyStep(history, action === "redo")
      : historyTarget(history, action.position);
    if (!step || step.expected !== ids) return;
    // Pruning old steps can reuse a position for a different set of rooms.
    if (typeof action !== "string" && action.target !== step.snapshot) return;
    return {
      ids: step.snapshot, refinements: step.next,
      list: action === "undo" ? step.move.list
        : resultList(step.snapshot, typeof action === "string" ? step.move.list.active : list.active),
    };
  }
  if ("kind" in action) {
    const { order, active = list.active, ...reorder } = action;
    if (order.length !== ids.size || list.zone || list.query.trim()) return;
    const after = new Set(order);
    if (after.size !== ids.size) return;
    let index = 0;
    let changed = 0;
    for (const id of ids) {
      if (!after.has(id)) return;
      if (order[index++] !== id) changed++;
    }
    if (!changed) return;
    const refinements = recordMove(history, { before: ids, after, list: { ...list, active }, ...reorder, changed });
    return { ids: after, refinements, list: resultList(after, active) };
  }
  const { matches, keep } = action;
  if (!matches.size || matches.size >= ids.size) return;
  const after = new Set<string>();
  for (const id of ids) if (matches.has(id) === keep) after.add(id);
  if (after.size !== (keep ? matches.size : ids.size - matches.size)) return;
  const refinements = recordMove(history, { before: ids, after, list, keep });
  return { ids: after, refinements, list: resultList(after, list.active) };
}

function resultList(ids: Set<string>, active?: string): SelectionOrderDraft {
  // A #number refers to the previous order. Show the full result after re-numbering.
  return { query: "", active: active && ids.has(active) ? active : ids.values().next().value };
}

// The current selection is validated by the caller. Older sets are supersets, so a
// missing room invalidates a prefix only. Reordering preserves set membership.
export function retainRefinements(history: SelectionHistory | undefined, present: (id: string) => boolean) {
  if (!history?.applied) return history;
  let start = 0;
  for (const id of history.moves[0].before) {
    if (present(id)) continue;
    while (start < history.applied && history.moves[start].before.has(id)) start++;
    if (start === history.applied) break;
  }
  if (!start) return history;
  if (start === history.moves.length) return;
  return {
    moves: history.moves.slice(start),
    applied: history.applied - start,
    recent: Math.max(0, history.recent - start),
  };
}
