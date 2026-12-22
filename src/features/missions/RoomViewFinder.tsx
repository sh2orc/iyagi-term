import { useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { FleetBatchButton } from "./FleetBatchButton";
import { PinHistoryPanel, type PinComparison } from "./PinHistoryPanel";
import type { RoomView } from "./roomViewStorage";
import type { RoomViewAttention } from "./useRoomViewAttention";
import { useViewPinOrder, type PinHistory, type SavePinOrder } from "./useViewPinOrder";
import { foldMissionSearch } from "./viewUtils";

export type ViewSearch = {
  query: string;
  pending: boolean;
  pinnedOnly: boolean;
  page: number;
  open: boolean;
  comparison?: PinComparison;
};
export const emptySearch: ViewSearch = { query: "", pending: false, pinnedOnly: false, page: 0, open: false };
const pageSize = 6;

type PinAction = (view: RoomView, changed: boolean) => boolean;

export function ViewPinButton({ view, pinned, onPin, disabled }: {
  view: RoomView; pinned: boolean; onPin: PinAction; disabled?: boolean;
}) {
  const { t } = useI18n();
  const label = t(pinned ? "missions.views.unpin" : "missions.views.pin", { name: view.name });
  return <FleetBatchButton className="fleet-view-pin" data-pin-view={view.id} disabled={disabled}
    aria-label={label} title={label} aria-pressed={pinned}
    targets={[view.id]} actionKey={JSON.stringify([view.name, pinned])}
    onTargetsChanged={() => onPin(view, true)} onClick={() => onPin(view, false)}>
    <span aria-hidden="true">{pinned ? "★" : "☆"}</span>
  </FleetBatchButton>;
}

function MatchingRooms({ rooms, jump }: { rooms: Mission[]; jump: (id: string) => void }) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(2);
  const firstNew = useRef<number | null>(null);
  return <>
    {rooms.slice(0, limit).map((room, index) => <button type="button" key={room.id} data-find-room={room.id}
      ref={button => {
        if (button && firstNew.current === index) {
          firstNew.current = null;
          button.focus();
        }
      }}
      title={room.title + " · " + room.id} onClick={() => jump(room.id)}>
      <span aria-hidden="true">↳</span> <bdi>{room.title || t("missions.tabTitle")}</bdi>
      <small><bdi>{room.id}</bdi></small>
    </button>)}
    {rooms.length > limit && <button type="button" className="fleet-find-more" onClick={() => {
      firstNew.current = limit;
      setLimit(limit + pageSize);
    }}>
      {t("missions.fleet.showMore", { count: rooms.length - limit })}
    </button>}
  </>;
}

export function RoomViewFinder({ id, search, update, close, saved, candidates, groupNames, active, disconnected,
  select, onPin, history, readComparison, autoFocus, onOrder }: {
  id: string;
  search: ViewSearch;
  update: (next: ViewSearch) => void;
  close: () => void;
  saved: RoomViewAttention;
  candidates: Mission[];
  groupNames: ReadonlyMap<string, string>;
  active?: string;
  disconnected: boolean;
  select: (view: RoomView, roomId?: string, comparison?: PinComparison) => void;
  readComparison: Ref<PinComparison>;
  autoFocus: boolean;
  onPin: PinAction;
  history?: PinHistory;
  onOrder: SavePinOrder;
}) {
  const { t } = useI18n();
  const field = useRef<HTMLInputElement>(null);
  const openRecent = useRef<HTMLButtonElement>(null);
  const historyToggle = useRef<HTMLButtonElement>(null);
  const historyId = useId();
  const [previewing, setPreviewing] = useState<{ history: PinHistory; initial?: PinComparison } | undefined>(() => {
    if (history && search.comparison?.history === history) return { history, initial: search.comparison };
  });
  const results = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLButtonElement | null>(null);
  const needle = foldMissionSearch(search.query.trim());
  const { memberships, views, counts, pinned } = saved;
  const afterPin = useRef<{ id: string; action: "pin" | "move" } | null>(null);
  const pinnedOnly = search.pinnedOnly;
  const filtered = !!search.query || search.pending || search.pinnedOnly;
  // Normalize only visible saved rooms, once per roster while the user types.
  const searching = !!needle;
  const roomIndex = useMemo(() => {
    const rows: { room: Mission; owners: RoomView[]; text: string }[] = [];
    if (!searching) return rows;
    for (const room of candidates) {
      const owners = memberships.get(room.id);
      if (!owners) continue;
      const text = foldMissionSearch([room.title, room.id, groupNames.get(room.id), room.repository_path].join(" "));
      rows.push({ room, owners, text });
    }
    return rows;
  }, [searching, candidates, memberships, groupNames]);
  const byView = useMemo(() => {
    const groups = new Map<string, Mission[]>();
    const words = needle.split(" ");
    for (const { room, owners, text } of roomIndex) {
      if (!words.every(word => text.includes(word))) continue;
      for (const view of owners) {
        const rooms = groups.get(view.id);
        if (rooms) rooms.push(room);
        else groups.set(view.id, [room]);
      }
    }
    return groups;
  }, [needle, roomIndex]);
  const pending = search.pending && !disconnected;
  const matches = useMemo(() => views.filter(view => {
    if (pinnedOnly && !pinned?.has(view.id)) return false;
    const row = counts.get(view.id);
    if (pending && (!row || row.attention <= row.reviewed)) return false;
    return !needle || byView.has(view.id) || foldMissionSearch(view.name).includes(needle);
  }), [views, counts, pending, needle, byView, pinned, pinnedOnly]);
  const last = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const page = Math.min(search.page, last);
  const shown = matches.slice(page * pageSize, (page + 1) * pageSize);
  const order = useViewPinOrder(pinned, pinnedOnly, matches, views, history, (move, restored) => {
    if (move) afterPin.current = { id: move.id, action: "move" };
    const ok = onOrder(move, restored);
    if (!ok) afterPin.current = null;
    return ok;
  });
  const { feedback } = order;
  const historyOpen = !!feedback && previewing?.history === history;
  useLayoutEffect(() => {
    if (previewing && !historyOpen) setPreviewing(undefined);
  }, [previewing, historyOpen]);
  function closeHistory() {
    setPreviewing(undefined);
    historyToggle.current?.focus();
  }
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [needle, pending, pinnedOnly, page]);
  // Follow the same control even when moving a view across a page boundary.
  useLayoutEffect(() => {
    const target = afterPin.current;
    if (!target) return;
    const position = matches.findIndex(view => view.id === target.id);
    const targetPage = Math.floor(position / pageSize);
    if (position >= 0 && targetPage !== page) {
      update({ ...search, page: targetPage });
      return;
    }
    afterPin.current = null;
    if (target.action === "move" && position < 0) {
      (openRecent.current ?? field.current)?.focus();
      return;
    }
    const selector = target.action === "move" ? "[data-find-view]" : "[data-pin-view]";
    const button = position >= 0
      ? results.current?.querySelectorAll<HTMLButtonElement>(selector)[position % pageSize]
      : results.current?.querySelector<HTMLButtonElement>("[data-find-view]");
    (button ?? field.current)?.focus();
    if (target.action === "move") button?.scrollIntoView?.({ block: "nearest" });
  }, [matches, page, search, update, history]);
  // A storage event or a live review can remove the focused result.
  useLayoutEffect(() => {
    const button = focused.current;
    if (!button || (button.isConnected && !button.disabled)) return;
    focused.current = null;
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    // A renamed view can drop out of the preview while its own search is still open.
    const preview = button.hasAttribute("data-pin-preview") ? document.getElementById(historyId) : null;
    (preview?.querySelector<HTMLInputElement>('input[type="search"]') ?? field.current)?.focus();
  });
  function reset() {
    update({ ...emptySearch, open: true });
    field.current?.focus();
  }
  function hint() {
    if (pinnedOnly && pinned?.size === 0) return t("missions.views.noPins");
    if (!matches.length) return t("missions.views.noViews");
    if (order.enabled) return t("missions.views.orderHint");
    if (!pinnedOnly && !needle && (pinned?.size ?? 0) > 1) return t("missions.views.orderAvailable");
    return t("missions.views.findHint");
  }
  return <section className="fleet-view-finder" id={id} aria-label={t("missions.views.find")}
    onFocusCapture={event => { focused.current = event.target instanceof HTMLButtonElement ? event.target : null; }}
    onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      order.historyKey(event);
      if (event.defaultPrevented) return;
      if (event.key === "Enter" && event.repeat) event.preventDefault();
      if (event.key === "Escape") {
        event.preventDefault();
        if (event.repeat) return;
        if (historyOpen) closeHistory();
        else if (filtered) reset();
        else close();
      }
    }}>
    <div className="fleet-view-find-tools">
      <input type="search" autoFocus={autoFocus && !historyOpen} ref={field} value={search.query}
        aria-label={t("missions.views.search")} placeholder={t("missions.views.search")}
        onChange={e => update({ ...search, query: e.target.value, page: 0 })}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (e.key !== "ArrowDown" && e.key !== "Enter") return;
          e.preventDefault();
          if (e.repeat) return;
          if (e.key === "Enter" && matches.length === 1) {
            const view = matches[0];
            const rooms = byView.get(view.id);
            select(view, rooms?.length === 1 && !foldMissionSearch(view.name).includes(needle) ? rooms[0].id : undefined);
          } else results.current?.querySelector<HTMLButtonElement>("[data-find-view]")?.focus();
        }} />
      {pinned && <button type="button" className="fleet-views-pinned-only" aria-pressed={pinnedOnly}
        onClick={() => update({ ...search, pinnedOnly: !pinnedOnly, page: 0 })}>{t("missions.views.pinnedOnly")}</button>}
      {!disconnected && <button type="button" aria-pressed={pending}
        onClick={() => update({ ...search, pending: !pending, page: 0 })}>{t("missions.views.pending")}</button>}
      {filtered && <button type="button" onClick={reset}>{t("missions.views.resetSearch")}</button>}
      <button type="button" onClick={close}>{t("missions.common.close")}</button>
    </div>
    <div className="fleet-view-find-tools">
      <strong role="status">{t("missions.views.found", { count: matches.length, total: views.length })}</strong>
      {last > 0 && <div className="fleet-zone-pager">
        <button type="button" disabled={!page} aria-label={t("missions.fleet.previous")}
          onClick={() => update({ ...search, page: page - 1 })}>‹</button>
        <span>{page + 1} / {last + 1}</span>
        <button type="button" disabled={page === last} aria-label={t("missions.fleet.next")}
          onClick={() => update({ ...search, page: page + 1 })}>›</button>
      </div>}
      <span>{hint()}</span>
    </div>
    {feedback && <div className="fleet-pin-feedback">
      <span role="status">{feedback.status}</span>
      {!shown.includes(feedback.recent) && <button type="button" ref={openRecent} className="fleet-open-pin"
        aria-label={t("missions.views.openMoved", { name: feedback.recent.name })}
        onClick={() => select(feedback.recent)}>{t("missions.views.openMovedShort")}</button>}
      {history && <button type="button" className="fleet-pin-history-toggle" ref={historyToggle}
        aria-expanded={historyOpen} aria-controls={historyOpen ? historyId : undefined}
        onClick={() => historyOpen ? closeHistory() : setPreviewing({ history })}>
        {t("missions.views.history")} · {history.moves.length}
      </button>}
      {order.historyButton(false)}
      {order.historyButton(true)}
    </div>}
    {historyOpen && history && <PinHistoryPanel id={historyId} history={history} views={views} matches={matches}
      initial={previewing?.initial} readComparison={readComparison} openView={(view, place) => select(view, undefined, place)}
      restore={order.restoreAt} changed={() => onOrder(null)} close={closeHistory} />}
    <div className="fleet-view-results" ref={results} onKeyDown={event => {
      if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.altKey || event.ctrlKey ||
          event.metaKey || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
      let position = buttons.findIndex(button => button === event.target);
      if (position < 0) return;
      event.preventDefault();
      // Arrow navigation stays on search results. Tab reaches the pin control.
      const direction = event.key === "ArrowUp" ? -1 : 1;
      do { position += direction; } while (buttons[position]?.matches("[data-pin-view], [data-pin-move]"));
      if (position < 0) field.current?.focus();
      else buttons[position]?.focus();
    }}>
      {shown.map((view, offset) => {
        const index = page * pageSize + offset;
        const row = counts.get(view.id);
        const rooms = byView.get(view.id);
        return <div key={view.id} role="group" aria-label={view.name} {...order.target(index)}>
          <button type="button" data-find-view={view.id} aria-pressed={view.id === active} onClick={() => select(view)}
            {...order.handle(index)}>
            <bdi>{order.enabled && <span aria-hidden="true">⠿ </span>}{view.name}</bdi>
            <small>{t("missions.views.visible", { count: row?.visible ?? 0, total: view.rooms.length })} · {view.zoom}%</small>
            {!!row?.attention && <strong>{t("missions.space.unreviewedCount", { count: row.attention - row.reviewed })}</strong>}
          </button>
          {pinned && <ViewPinButton view={view} pinned={pinned.has(view.id)} onPin={(target, changed) => {
            afterPin.current = { id: target.id, action: "pin" };
            const ok = onPin(target, changed);
            if (!ok) afterPin.current = null;
            return ok;
          }} />}
          {order.controls(index)}
          {rooms && <MatchingRooms key={needle} rooms={rooms} jump={roomId => select(view, roomId)} />}
        </div>;
      })}
    </div>
  </section>;
}
