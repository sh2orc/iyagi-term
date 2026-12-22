import { useId, useLayoutEffect, useRef, type ReactNode, type Ref, type RefObject } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { missionTitleIds } from "./labels";
import { selectionZoneLabel } from "./roomLayout";
import { handleHistoryKey } from "./moveHistory";
import type { SelectionReorder } from "./roomSelectionHistory";
import type { ReviewDirection, useReorderReview } from "./useReorderReview";
import type { PlacementRoom, SelectionEditor } from "./RoomLayoutChanges";
import { usePlacementList, type FindPlacementRoom } from "./usePlacementList";

export type ReferenceOrders = {
  rooms: ReadonlyMap<string, PlacementRoom>;
  selection: readonly Mission[];
  saved?: readonly string[];
  floor?: readonly { id: string }[];
  review: ReturnType<typeof useReorderReview>;
  history: {
    undo?: SelectionReorder;
    redo?: SelectionReorder;
    changed: () => void;
    restore: (redo: boolean) => boolean;
  };
};

export type ReferenceOrder = "selection" | "saved" | "floor";
type DestinationSlot = { saved: number; position?: number };

export function focusEditedNeighbour(panel: HTMLElement, order: ReferenceOrder, id: string) {
  // A reorder can swap sides, change rows, or move the room away altogether.
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("[data-edit-neighbour]")]
    .filter(button => button.dataset.editNeighbour === id);
  const target = buttons.find(button => button.closest("[data-reference-order]")?.getAttribute("data-reference-order") === order)
    ?? buttons[0] ?? panel.querySelector<HTMLButtonElement>("[data-reference-compare]");
  target?.focus();
}

function comparisonRows(orders: ReferenceOrders, selection: number, destination?: DestinationSlot) {
  // Look up the original slots first. A missing saved neighbour must keep its
  // place even when the next visible room is several slots away.
  function row(order: ReferenceOrder, position?: number) {
    const slots = position ? [position - 1, position, position + 1].map(number => {
      const entry = orders[order]?.[number - 1];
      if (entry === undefined) return;
      return { number, room: orders.rooms.get(typeof entry === "string" ? entry : entry.id) };
    }) : [];
    return { order, slots, rooms: slots.flatMap(slot => slot?.room ? [slot.room] : []) };
  }
  const rows = [row("selection", selection)];
  if (destination) rows.push(row("saved", destination.saved), row("floor", destination.position));
  return rows;
}

type EditControls = {
  eligiblePosition: (id: string) => number | undefined;
  editor?: RefObject<SelectionEditor | null>;
  reference: { id: string; position: number; label: string };
};

function Neighbours({ data: { order, slots, rooms }, suffixes, find, eligiblePosition, editor, reference }: EditControls & {
  data: ReturnType<typeof comparisonRows>[number];
  suffixes: ReadonlyMap<string, string>;
  find: FindPlacementRoom;
}) {
  const { t } = useI18n();
  const row = useRef<HTMLTableRowElement>(null);
  const label = t(order === "selection" ? "missions.space.selectionOrder"
    : order === "saved" ? "missions.space.showSaved" : "missions.space.showFloor");
  const visit = usePlacementList(find, rooms, {
    activate: () => {},
    button: index => row.current?.querySelectorAll<HTMLButtonElement>("[data-reference-room]")[index],
  });
  return <tbody data-reference-order={order}>
    <tr><th scope="rowgroup" colSpan={3}>{label}</th></tr>
    <tr ref={row}>
      {!slots.length ? <td colSpan={3}>{t("missions.space.placementExit")}</td> : slots.map((slot, index) => {
        if (!slot) return <td key={index}>—</td>;
        const { number, room } = slot;
        if (!room) return <td key={index}>#{number} {t("missions.space.hiddenSlot")}</td>;
        const { mission } = room;
        const suffix = suffixes.get(mission.id);
        const name = mission.title || t("missions.tabTitle");
        const displayName = name + (suffix ? " · " + suffix : "");
        const caption = "#" + number + " " + displayName;
        const detail = t("missions.space.findRoom") + " · " + label + " · " + caption + " · " + selectionZoneLabel(room.key);
        const position = editor && mission.id !== reference.id ? eligiblePosition(mission.id) : undefined;
        const editLabel = position === undefined ? undefined : t("missions.space.editRelativeRoom", {
          position, name: displayName, reference: reference.label,
        });
        const edit = () => editor?.current?.edit(mission.id, reference.id, order);
        return <td key={"room:" + mission.id}>
          <div className="fleet-neighbour-actions" onKeyDown={event => {
            if (!editLabel || event.key !== "F2" || event.defaultPrevented || event.altKey || event.ctrlKey ||
                event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (!event.repeat) edit();
          }}>
            <button type="button" data-reference-room={mission.id} aria-label={detail}
              title={editLabel ? detail + " · F2 " + t("missions.space.editRelativeOrder") : detail}
              aria-keyshortcuts={editLabel ? "F2" : undefined} onClick={() => visit(rooms.indexOf(room))}>
              <bdi>#{number} </bdi><bdi dir="auto">{name}</bdi>{suffix && <bdi dir="ltr"> · {suffix}</bdi>}
            </button>
            {editLabel && <button type="button" data-edit-neighbour={mission.id} aria-label={editLabel}
              title={editLabel + " · F2"} onClick={edit}>
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                strokeWidth="1.6" strokeLinejoin="round"><path d="M3 17l1-4L14 3l3 3L7 16zM12 5l3 3" /></svg>
            </button>}
          </div>
        </td>;
      })}
    </tr>
  </tbody>;
}

type RenderChanges = (current: ReadonlySet<string>, target: ReadonlySet<string>) => ReactNode;

function ReferenceHistory({ orders: { selection, history, review }, restore, renderChanges }: {
  orders: ReferenceOrders;
  restore: (redo: boolean) => void;
  renderChanges: RenderChanges;
}) {
  const { t } = useI18n();
  const id = useId();
  const active = review.open && history[review.open];
  const section = useRef<HTMLElement>(null);
  const pending = useRef<ReviewDirection | null>(null);
  function focusChange() {
    const room = section.current?.querySelector<HTMLButtonElement>('[data-history-id][tabindex="0"]');
    (room ?? section.current?.querySelector("input"))?.focus();
  }
  // Only an explicit keyboard request should move focus into a restored list.
  useLayoutEffect(() => {
    if (pending.current === review.open) focusChange();
    pending.current = null;
  }, [review.open]);
  function action(direction: ReviewDirection) {
    const step = history[direction];
    const redo = direction === "redo";
    const target = redo ? step?.after : step?.before;
    const label = t(redo ? "missions.space.redoChoiceOrder" : "missions.space.undoChoiceOrder");
    const open = direction === review.open;
    const previewLabel = step && t("missions.space.previewOrderChanges", { count: step.changed });
    const query = !open && review.search(direction)?.changes?.query.trim();
    const detail = [label, previewLabel, query && t("missions.space.resumeOrderSearch", { query }),
      t("missions.space.focusOrderChange")].filter(Boolean).join(" · ");
    return <div className="fleet-reorder-action">
      <FleetBatchButton data-reference-undo={!redo || undefined} data-reference-redo={redo || undefined}
        disabled={!step} orderedDrafts={selection} targets={target} actionKey={target}
        onTargetsChanged={history.changed} onClick={() => restore(redo)}
        aria-keyshortcuts={redo ? "Control+Shift+Z Meta+Shift+Z Control+Y" : "Control+Z Meta+Z"}>
        {label}
      </FleetBatchButton>
      {step && <button type="button" data-preview-reorder={direction} aria-expanded={open}
        aria-label={detail} title={detail} aria-controls={open ? id : undefined} aria-keyshortcuts="ArrowDown"
        onKeyDown={event => {
          if (event.key !== "ArrowDown" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
              event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (event.repeat) return;
          if (open) return focusChange();
          pending.current = direction;
          review.toggle(direction);
        }}
        onClick={() => review.toggle(direction)}>
        {previewLabel}
        {query && <small dir="auto">{query}</small>}
      </button>}
    </div>;
  }
  return <div className="fleet-reference-history" onKeyDown={event => {
    if (!active || event.key !== "Escape" || event.defaultPrevented || event.altKey || event.ctrlKey ||
        event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    review.toggle();
    event.currentTarget.querySelector<HTMLButtonElement>("[data-preview-reorder][aria-expanded=true]")?.focus();
  }}>
    {action("undo")}
    {action("redo")}
    {active && <section ref={section} className="fleet-reorder-review" id={id} key={review.open}
      aria-labelledby={id + "-heading"} data-review-order={review.open}>
      <strong id={id + "-heading"}>
        {t(review.open === "undo" ? "missions.space.undoOrderPreview" : "missions.space.redoOrderPreview")}
      </strong>
      {review.open === "undo" ? renderChanges(active.after, active.before)
        : renderChanges(active.before, active.after)}
    </section>}
  </div>;
}

export function OrderReferencePanel({ reference, orders, slot, pinned, expanded, toggle, clear, find,
  panelRef, eligiblePosition, editor, renderChanges }: EditControls & {
  panelRef: Ref<HTMLDivElement>;
  renderChanges: RenderChanges;
  orders: ReferenceOrders;
  slot?: DestinationSlot;
  pinned: boolean;
  expanded: boolean;
  toggle: () => void;
  clear: () => void;
  find: FindPlacementRoom;
}) {
  const { t } = useI18n();
  const tableId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const compare = useRef<HTMLButtonElement>(null);
  const room = orders.rooms.get(reference.id);
  const visit = usePlacementList(find, room ? [room] : [], { activate: () => {}, button: () => opener.current });
  const { history } = orders;
  function restore(redo: boolean) {
    if (history.restore(redo)) compare.current?.focus();
  }
  const rows = expanded ? comparisonRows(orders, reference.position, slot) : [];
  // A room shown in more than one order is still a single title owner.
  const missions = new Set(rows.flatMap(row => row.rooms.map(item => item.mission)));
  const suffixes = missionTitleIds([...missions], t("missions.tabTitle"));
  const summary = [reference.label, pinned && t("missions.fleet.pinned"),
    slot && t("missions.space.savedNumber", { position: slot.saved }),
    slot && (slot.position === undefined ? t("missions.space.placementExit")
      : t("missions.space.floorNumber", { position: slot.position }))].filter(Boolean).join(" · ");
  return <div ref={panelRef} className="fleet-view-find-tools fleet-order-reference" onKeyDown={event => {
    handleHistoryKey(event, restore);
    if (!expanded || event.defaultPrevented || event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    toggle();
    compare.current?.focus();
  }}>
    <span role="status" title={summary}>{summary}</span>
    {room && <button type="button" data-find-reference ref={opener} title={selectionZoneLabel(room.key)}
      onClick={() => visit(0)}>{t("missions.space.findReference")}</button>}
    <button type="button" data-reference-compare ref={compare} aria-expanded={expanded}
      aria-controls={expanded ? tableId : undefined} onClick={toggle}>{t("missions.space.compareReference")}</button>
    <button type="button" data-clear-reference onClick={clear}>{t("missions.space.clearOrderReference")}</button>
    {expanded && <table className="fleet-reference-comparison" id={tableId} aria-label={reference.label}>
      <thead><tr>
        <th scope="col">{t("missions.space.beforeReference")}</th>
        <th scope="col">{t("missions.space.orderReference")}</th>
        <th scope="col">{t("missions.space.afterReference")}</th>
      </tr></thead>
      {rows.map(row => <Neighbours key={row.order} data={row} suffixes={suffixes} find={find}
        editor={editor} reference={reference} eligiblePosition={eligiblePosition} />)}
    </table>}
    {expanded && (history.undo || history.redo) &&
      <ReferenceHistory key={reference.id} orders={orders} restore={restore} renderChanges={renderChanges} />}
  </div>;
}
