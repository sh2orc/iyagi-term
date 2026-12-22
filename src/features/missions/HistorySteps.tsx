import { useLayoutEffect, useRef, type ReactNode } from "react";
import { revealListRow } from "./useMapSelection";

// Position zero is the layout just before the oldest retained move.
export function HistorySteps({ kind, total, applied, preview, select, children, autoFocus = true }: {
  kind: "pin" | "room" | "choice";
  total: number;
  applied: number;
  preview: number;
  autoFocus?: boolean;
  select: (position: number) => void;
  children: (position: number) => ReactNode;
}) {
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    revealListRow(list.current, '[aria-pressed="true"]');
  }, [preview, total]);
  return <ol ref={list} reversed start={total} onKeyDown={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const next = event.key === "Home" ? total : event.key === "End" ? 0
      : event.key === "ArrowUp" ? preview + 1 : event.key === "ArrowDown" ? preview - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    if (next < 0 || next > total) return;
    select(next);
    event.currentTarget.querySelectorAll("button")[total - next]?.focus();
  }}>
    {Array.from({ length: total + 1 }, (_, index) => {
      const position = total - index;
      return <li key={position}>
        <button type="button" data-pin-step={kind === "pin" ? position : undefined}
          data-room-step={kind === "room" ? position : undefined}
          data-choice-step={kind === "choice" ? position : undefined}
          data-reverted={kind === "room" && position > applied || undefined}
          aria-current={position === applied ? "step" : undefined}
          aria-pressed={preview === position} autoFocus={autoFocus && position === preview}
          tabIndex={preview === position ? 0 : -1} aria-keyshortcuts="ArrowUp ArrowDown Home End"
          onClick={() => select(position)}>
          <b>{position}</b>
          {children(position)}
        </button>
      </li>;
    })}
  </ol>;
}
