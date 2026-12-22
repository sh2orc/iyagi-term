import type { KeyboardEvent } from "react";

export type MoveHistory<Move> = { moves: Move[]; applied: number; recent: number };
const limit = 10;

export function createMoveHistory<Snapshot, Move extends { before: Snapshot; after: Snapshot }>(
  same: (a: Snapshot, b: Snapshot) => boolean = Object.is,
) {
  function currentLayout(history: MoveHistory<Move>): Snapshot {
    return history.applied ? history.moves[history.applied - 1].after : history.moves[0].before;
  }

  function recordMove(history: MoveHistory<Move> | undefined, move: Move) {
    if (same(move.before, move.after)) return history;
    const previous = history && same(currentLayout(history), move.before)
      ? history.moves.slice(Math.max(0, history.applied - limit + 1), history.applied) : [];
    const moves = [...previous, move];
    return { moves, applied: moves.length, recent: moves.length - 1 };
  }

  // Cross several steps with one guarded write, preserving both sides of the cursor.
  function historyTarget(history: MoveHistory<Move>, applied: number) {
    if (!Number.isInteger(applied) || applied < 0 || applied > history.moves.length || applied === history.applied) return;
    const recent = applied > history.applied ? applied - 1 : applied;
    const next = { moves: history.moves, applied, recent };
    return {
      move: history.moves[recent],
      expected: currentLayout(history),
      snapshot: currentLayout(next),
      next,
    };
  }
  function historyStep(history: MoveHistory<Move>, redo: boolean) {
    return historyTarget(history, history.applied + (redo ? 1 : -1));
  }
  return { currentLayout, recordMove, historyStep, historyTarget };
}

// Leave text inputs and IME composition to the native undo stack.
export function handleHistoryKey(event: KeyboardEvent, restore: (redo: boolean) => void) {
  if (event.defaultPrevented || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.ctrlKey === event.metaKey || !(event.target instanceof HTMLButtonElement)) return;
  // A Korean keyboard may report ㅋ for KeyZ. Respect the logical key on Latin layouts.
  const key = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase()
    : event.code === "KeyZ" ? "z" : event.code === "KeyY" ? "y" : "";
  if (key !== "z" && !(event.ctrlKey && !event.shiftKey && key === "y")) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) restore(key === "y" || event.shiftKey);
}
