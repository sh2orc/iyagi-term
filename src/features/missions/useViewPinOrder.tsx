import { useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { createMoveHistory, handleHistoryKey, type MoveHistory } from "./moveHistory";
import { samePinOrder, type RoomView } from "./roomViewStorage";

type Move = { id: string; before: string[]; after: string[] };
export type PinHistory = MoveHistory<Move>;
export type SavePinOrder = (move: Move | null, restored?: PinHistory) => boolean;
const { currentLayout, historyStep, historyTarget, recordMove } = createMoveHistory<string[], Move>(samePinOrder);
const dragType = "application/x-iyagi-view-pin";

// Only IDs are retained. Validate even when the finder is closed or a card draft is restored.
export function usePinHistory(pinned?: ReadonlySet<string> | null, initial?: PinHistory) {
  const [history, setHistory] = useState(initial);
  const current = useMemo(() => history && pinned && samePinOrder(currentLayout(history), [...pinned])
    ? history : undefined, [history, pinned]);
  useLayoutEffect(() => {
    if (history && !current) setHistory(previous => previous === history ? undefined : previous);
  }, [current, history]);
  return {
    current,
    commit(move: Move, restored?: PinHistory) {
      setHistory(restored ?? recordMove(current, move));
    },
  };
}

// Permute only the slots occupied by matching pins, across all pages.
function movePin(before: string[], matches: RoomView[], from: number, to: number): Move {
  const ids = matches.map(view => view.id);
  const slots = new Set(ids);
  const [id] = ids.splice(from, 1);
  ids.splice(to, 0, id);
  let next = 0;
  return { id, before, after: before.map(pin => slots.has(pin) ? ids[next++] : pin) };
}

export function useViewPinOrder(pinned: ReadonlySet<string> | null | undefined, pinnedOnly: boolean,
  matches: RoomView[], views: RoomView[], history: PinHistory | undefined, save: SavePinOrder) {
  const { t } = useI18n();
  const pins = useMemo(() => history ? currentLayout(history) : [...(pinned ?? [])], [history, pinned]);
  const enabled = pinnedOnly && !!pinned && matches.length > 1;
  const signature = useMemo(() => enabled ? JSON.stringify([pins, matches.map(view => view.id)]) : "",
    [enabled, pins, matches]);
  const dragging = useRef<{ from: number; signature: string } | null>(null);
  const [over, setOver] = useState<number>();

  function move(from: number, to: number) {
    if (!enabled || from === to || to < 0 || to >= matches.length) return;
    save(movePin(pins, matches, from, to));
  }
  function restoreAt(applied: number) {
    const step = history && historyTarget(history, applied);
    if (!step) return false;
    clearDrag();
    return save({ id: step.move.id, before: step.expected, after: step.snapshot }, step.next);
  }
  function restore(redo: boolean) {
    if (history) restoreAt(history.applied + (redo ? 1 : -1));
  }
  function historyKey(event: KeyboardEvent) {
    if (pinnedOnly && history) handleHistoryKey(event, restore);
  }
  function clearDrag() {
    dragging.current = null;
    setOver(undefined);
  }
  function handle(index: number) {
    if (!enabled) return;
    return {
      draggable: true,
      "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
            (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        if (!event.repeat) move(index, index + (event.key === "ArrowUp" ? -1 : 1));
      },
      onDragStart(event: DragEvent) {
        dragging.current = { from: index, signature };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, "pin");
      },
      onDragEnd: clearDrag,
    };
  }
  function target(index: number) {
    if (!enabled) return;
    return {
      "data-pin-drop": over === index || undefined,
      onDragOver(event: DragEvent) {
        const source = dragging.current;
        if (!source || source.from === index || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (over !== index) setOver(index);
      },
      onDragLeave(event: DragEvent) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        if (over === index) setOver(undefined);
      },
      onDrop(event: DragEvent) {
        const source = dragging.current;
        if (!source || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        clearDrag();
        if (source.signature !== signature) save(null);
        else move(source.from, index);
      },
    };
  }
  function controls(index: number) {
    if (!enabled) return;
    const view = matches[index];
    function button(to: number, name: string, text: string) {
      const label = t(name, { name: view.name });
      return <FleetBatchButton data-pin-move={to} title={label} aria-label={label}
        disabled={to === index || to < 0 || to >= matches.length}
        actionKey={signature} targets={[view.id]} onTargetsChanged={() => save(null)}
        onClick={() => move(index, to)}>{text}</FleetBatchButton>;
    }
    return <div className="fleet-pin-order">
      <span>{index + 1} / {matches.length}</span>
      {button(0, "missions.views.firstPin", "⇤")}
      {button(index - 1, "missions.views.previousPin", "←")}
      {button(index + 1, "missions.views.nextPin", "→")}
      {button(matches.length - 1, "missions.views.lastPin", "⇥")}
    </div>;
  }
  // Reuse step labels and press guards while the finder query or live alert counts change.
  const feedback = useMemo(() => {
    if (!pinnedOnly || !history) return;
    const recent = views.find(view => view.id === history.moves[history.recent].id);
    if (!recent) return;
    const describe = (redo: boolean) => {
      const step = historyStep(history, redo);
      if (!step) return;
      const { id } = step.move;
      const title = t("missions.views.pinStep", {
        name: views.find(view => view.id === id)?.name ?? "",
        from: step.expected.indexOf(id) + 1, to: step.snapshot.indexOf(id) + 1,
      });
      return { id, title, key: JSON.stringify([step.expected, step.snapshot]) };
    };
    const status = t("missions.views.pinMoved", {
      name: recent.name, position: pins.indexOf(recent.id) + 1, total: pins.length,
    });
    return { recent, status, undo: describe(false), redo: describe(true) };
  }, [history, pinnedOnly, views, pins, t]);
  function historyButton(redo: boolean) {
    if (!history || !feedback) return;
    const step = redo ? feedback.redo : feedback.undo;
    return <FleetBatchButton className={redo ? "fleet-redo-pin" : "fleet-undo-pin"} disabled={!step}
      title={step?.title} aria-description={step?.title}
      aria-keyshortcuts={redo ? "Control+Shift+Z Meta+Shift+Z Control+Y" : "Control+Z Meta+Z"}
      targets={step ? [step.id] : []} actionKey={step?.key}
      onTargetsChanged={() => save(null)} onClick={() => restore(redo)}>
      {t(redo ? "missions.views.redoMove" : "missions.views.undoMove")} · {redo ? history.moves.length - history.applied : history.applied}
    </FleetBatchButton>;
  }
  return { enabled, handle, target, controls, feedback, historyButton, historyKey, restoreAt };
}
