import { useLayoutEffect, useMemo, useState } from "react";
import type { Mission } from "../../generated/Mission";

type RoomRange = {
  key: string;
  zone?: string;
  view?: string;
  snapshot: string | null;
  shown: string[];
  start: number;
  adding: boolean;
  base?: ReadonlySet<string>;
  result?: ReadonlySet<string>;
};

export const rangeKeys = "Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown Shift+Home Shift+End Shift+Space Shift+Enter";

// Use the rendered grid, including its partial last row. A range never crosses a zone.
export function rangeTarget(key: string, index: number, count: number, columns: () => number) {
  switch (key) {
    case " ":
    case "Enter": return index;
    case "Home": return 0;
    case "End": return count - 1;
    case "ArrowLeft": return Math.max(0, index - 1);
    case "ArrowRight": return Math.min(count - 1, index + 1);
    case "ArrowUp": {
      const width = columns();
      return index < width ? index : index - width;
    }
    case "ArrowDown": {
      const width = columns();
      return index - index % width + width >= count ? index : Math.min(count - 1, index + width);
    }
  }
}

export function useRoomRange(groups: [string, { items: Mission[] }][], {
  active, picked, update, snapshot, zone, view,
}: {
  active: boolean;
  picked?: ReadonlySet<string>;
  update: (ids: Set<string>) => void;
  snapshot: string | null;
  zone?: string;
  view?: string;
}) {
  const [range, setRange] = useState<RoomRange>();
  // Extending the visible page is safe. A reorder, filter or separate edit ends the gesture.
  const current = useMemo(() => {
    if (!range || !active || range.result !== picked || range.zone !== zone ||
        range.view !== view || range.snapshot !== snapshot) return;
    const items = groups.find(([key]) => key === range.key)?.[1].items;
    if (items && range.shown.every((id, i) => items[i]?.id === id)) return range;
  }, [range, active, picked, zone, view, snapshot, groups]);
  useLayoutEffect(() => {
    if (range && !current) setRange(undefined);
  }, [range, current]);

  function select(key: string, rooms: Mission[], index: number, extend: boolean, end = index) {
    const previous = extend && current?.key === key ? current : undefined;
    const start = previous?.start ?? index;
    const adding = previous?.adding ?? (extend || !picked?.has(rooms[index].id));
    const base = previous ? previous.base : picked;
    // Rebuild from the original selection so shrinking or reversing a range restores
    // earlier choices in their exact order. New rooms always follow display order.
    const ids = new Set(base);
    for (let i = Math.min(start, end); i <= Math.max(start, end); i++) {
      if (adding) ids.add(rooms[i].id);
      else ids.delete(rooms[i].id);
    }
    setRange(rooms.length > 1 && (ids.size > 0 || previous) ? {
      key, zone, view, snapshot, start, adding, base,
      shown: previous?.shown.length === rooms.length ? previous.shown : rooms.map(room => room.id),
      result: ids.size ? ids : undefined,
    } : undefined);
    update(ids);
  }
  return { anchor: current?.shown[current.start], adding: current?.adding, select };
}
