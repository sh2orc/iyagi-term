import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { COMPAT_COLUMN_LABELS } from "./compatMatrix";

const STORAGE_KEY = "iyagi.compatMatrix.widths.v1";
const MIN = 48;
const MAX = 512;
const clamp = (width: number) => Math.min(MAX, Math.max(MIN, Math.round(width)));
const measure = (row: HTMLTableRowElement) => Array.from(row.cells, cell => clamp(cell.offsetWidth));

function readWidths(): number[] | null {
  try {
    const widths = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (Array.isArray(widths) && widths.length === COMPAT_COLUMN_LABELS.length + 1 &&
      widths.every(w => Number.isInteger(w) && w >= MIN && w <= MAX)) return widths;
  } catch { /* 저장소를 읽을 수 없으면 자동 배치로 시작한다. */ }
  return null;
}

type Drag = { pointerId: number; startX: number; scale: number; widths: number[] };

export function useCompatibilityColumns() {
  const row = useRef<HTMLTableRowElement>(null);
  const drag = useRef<Drag | null>(null);
  const [committed, setCommitted] = useState(readWidths);
  const [preview, setPreview] = useState<number[] | null>(null);
  const [auto, setAuto] = useState<number[]>([]);
  const [saveFailed, setSaveFailed] = useState(false);
  const widths = preview ?? committed;
  const automatic = !widths;

  // 자동 배치 중에는 창 크기나 현재 실행 행이 바뀌면 접근성 트리의 너비도 갱신한다.
  useEffect(() => {
    const header = row.current;
    if (!automatic || !header) return;
    const update = () => {
      if (header.offsetWidth) setAuto(measure(header));
    };
    update();
    const observer = new ResizeObserver(update);
    for (const cell of header.cells) observer.observe(cell);
    return () => observer.disconnect();
  }, [automatic]);

  useEffect(() => {
    const reveal = () => {
      if (!drag.current && row.current?.contains(document.activeElement)) {
        document.activeElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };
    reveal();
    // 열 너비가 고정돼도 창을 줄이면 표를 볼 수 있는 영역은 좁아진다.
    const viewport = row.current?.closest(".compat-table-scroll");
    if (!viewport) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [committed]);

  function commit(next: number[] | null) {
    setCommitted(next);
    try {
      if (next) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      else localStorage.removeItem(STORAGE_KEY);
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  }

  function cancelDrag(event?: PointerEvent<HTMLSpanElement>) {
    if (event && event.pointerId !== drag.current?.pointerId) return;
    drag.current = null;
    setPreview(null);
  }

  function handle(index: number) {
    const width = (widths ?? auto)[index];
    const resized = (start: number[], value: number) =>
      start.map((w, i) => i === index ? clamp(value) : w);

    function onKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (drag.current) {
        if (event.key !== "Escape") return;
        event.currentTarget.releasePointerCapture(drag.current.pointerId);
        cancelDrag();
      } else {
        const start = committed ?? measure(row.current!);
        let next: number;
        switch (event.key) {
          case "ArrowLeft": next = start[index] - 8; break;
          case "ArrowRight": next = start[index] + 8; break;
          case "Home": next = MIN; break;
          case "End": next = MAX; break;
          default: return;
        }
        if (clamp(next) !== start[index]) commit(resized(start, next));
      }
      event.preventDefault();
      event.stopPropagation();
    }

    function onPointerDown(event: PointerEvent<HTMLSpanElement>) {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      const header = row.current!;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {
        pointerId: event.pointerId, startX: event.clientX, widths: committed ?? measure(header),
        // clientX는 화면 좌표이므로 확대율을 반영해 열의 CSS 픽셀로 변환한다.
        scale: header.getBoundingClientRect().width / header.offsetWidth,
      };
    }

    function dragTo(event: PointerEvent<HTMLSpanElement>) {
      const start = drag.current;
      if (!start || start.pointerId !== event.pointerId) return;
      const delta = Math.round((event.clientX - start.startX) / start.scale);
      const next = delta ? resized(start.widths, start.widths[index] + delta) : null;
      if (event.type === "pointerup") {
        cancelDrag();
        if (next) commit(next);
      } else {
        setPreview(next);
      }
    }

    return {
      role: "separator", tabIndex: 0, "aria-orientation": "vertical" as const,
      "aria-valuemin": MIN, "aria-valuemax": MAX, "aria-valuenow": width,
      "aria-valuetext": width ? `${width}px` : undefined,
      onKeyDown, onPointerDown, onPointerMove: dragTo, onPointerUp: dragTo,
      onLostPointerCapture: cancelDrag, onPointerCancel: cancelDrag,
    };
  }

  function reset() {
    commit(null);
    row.current?.querySelector<HTMLElement>('[role="separator"]')?.focus();
  }

  return { row, widths, handle, reset, canReset: !!committed || saveFailed, saveFailed };
}
