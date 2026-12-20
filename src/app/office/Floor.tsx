import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type TouchEvent } from "react";
import { useI18n } from "../../i18n";
import type { VisibleNoteSender } from "../../features/missions/FleetAgentChat";
import { Desk, type Seat, terminalWorkstation, workstation } from "./Desk";

const MIN_ZOOM = 80;
const MAX_ZOOM = 160;
const ZOOM_STEP = 20;

function touchPair({ touches, currentTarget }: TouchEvent<HTMLDivElement>) {
  if (touches.length !== 2) return;
  const a = touches[0], b = touches[1];
  if (!(a.target instanceof Node && b.target instanceof Node) ||
      !currentTarget.contains(a.target) || !currentTarget.contains(b.target)) return;
  return {
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
  };
}

export function Floor({ seats, current, select, mission = false, following, conversation, openNotes, noteSender,
  nextNote, notePreview, previewRecipient }: {
  seats: Seat[]; current: string; select: (id: string) => void; mission?: boolean; following?: boolean;
  openNotes?: (taskId: string, runId: string) => void;
  noteSender?: VisibleNoteSender | null;
  nextNote?: { id: string; name: string; count: number; open: () => void };
  notePreview?: ReactNode;
  previewRecipient?: string;
  conversation?: { runId: string; open: () => void; active: boolean };
}) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const desks = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState("");
  const focusLinkedDesk = useRef(false);
  const focusedDesk = useRef<HTMLElement | null>(null);
  const focusedRunControl = useRef<HTMLElement | null>(null);
  const [bounds, setBounds] = useState({ width: 600, height: 0 });
  const { width } = bounds;
  const [zoom, setZoom] = useState(100);
  const [focus, setFocus] = useState(0);
  const pinch = useRef<{ distance: number; zoom: number; u: number; v: number } | null>(null);
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  function endPinch() {
    pinch.current = null;
  }
  function startPinch(event: TouchEvent<HTMLDivElement>) {
    endPinch();
    const pair = touchPair(event);
    if (!pair?.distance || compact) return;
    const rect = desks.current!.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pinch.current = {
      distance: pair.distance, zoom,
      u: (pair.x - rect.left) / rect.width, v: (pair.y - rect.top) / rect.height,
    };
  }
  function movePinch(event: TouchEvent<HTMLDivElement>) {
    const start = pinch.current;
    if (!start || compact) return;
    const pair = touchPair(event);
    if (!pair) return endPinch();
    const steps = Math.round(start.zoom * pair.distance / start.distance / ZOOM_STEP);
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, steps * ZOOM_STEP));
    if (next === zoom) return;
    anchor.current = { x: pair.x, y: pair.y, u: start.u, v: start.v };
    setZoom(next);
  }
  useLayoutEffect(() => {
    const node = viewport.current!;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBounds({ width, height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const index = seats.findIndex(s => s.id === current);
  // Search and camera updates don't change the seat buttons or their SVGs.
  const deskButtons = useMemo(() => seats.map((seat, i) =>
    <Desk key={seat.id} seat={seat} selected={i === index} compact={compact}
      onSelect={() => select(seat.id)} />
  ), [seats, index, compact, select]);
  const capacity = Math.max(1, Math.min(5, Math.floor((width - 16) / (width < 390 ? 158 : 182))));
  // Balance short rows so six seats form two rows of three instead of four plus two.
  const columns = compact ? 1 : Math.ceil(seats.length / Math.ceil(seats.length / capacity));
  const size = Math.round(Math.min(264, Math.max(152, (width - 16) / columns)) * zoom / 100);
  const rows = Math.ceil(seats.length / columns);
  // Fit two complete rows below the skyline at default zoom. The skyline,
  // border and gutters use 97px. Shorter viewports can scroll past the fold.
  const receiptHeight = seats.some(s => s.instruction) ? 18 : 0;
  const naturalHeight = Math.round(size * .57) + 68 + receiptHeight;
  // Scale the fitted row limit in both directions to avoid a jump above 100%.
  const rowLimit = Math.max(150 + receiptHeight, Math.floor((bounds.height - 97) / 2));
  const height = rows >= 2 && bounds.height > 0
    ? Math.min(naturalHeight, Math.round(rowLimit * zoom / 100))
    : naturalHeight;
  // Keep a seat-relative point, since rotating the device can change the number of columns.
  const panned = useRef<{ seat: number; u: number; v: number } | null>(null);
  // Keep the dragged position for zoom buttons, but recenter on reset, locate or selection.
  useLayoutEffect(() => { panned.current = null; }, [compact, current, index, focus]);

  function rememberPan() {
    const node = viewport.current!;
    if (compact || !bounds.height) return;
    // A scroll may arrive in the same frame as rotation, before ResizeObserver runs.
    if (panned.current && (Math.abs(node.clientWidth - width) > 1 || Math.abs(node.clientHeight - bounds.height) > 1)) return;
    const frame = node.getBoundingClientRect();
    const grid = desks.current!.getBoundingClientRect();
    const x = frame.left + node.clientWidth / 2 - grid.left;
    const y = frame.top + bounds.height / 2 - grid.top;
    const selectedX = (index % columns + .5) * size;
    const selectedY = (Math.floor(index / columns) + .5) * height;
    if (Math.abs(x - selectedX) <= width / 2 && Math.abs(y - selectedY) <= bounds.height / 2) {
      panned.current = null;
      return;
    }
    const column = Math.min(columns - 1, Math.max(0, Math.floor(x / size)));
    const seat = Math.min(seats.length - 1, Math.max(0, Math.floor(y / height)) * columns + column);
    panned.current = {
      seat,
      u: seat % columns === column ? x / size - column : .5,
      v: y / height - Math.floor(seat / columns),
    };
  }

  useLayoutEffect(() => {
    const node = viewport.current!;
    // Pinch around the touched grid point, even after panning away from the selected seat.
    const point = anchor.current;
    anchor.current = null;
    const pan = panned.current;
    if (point && !compact) {
      panned.current = null;
      const grid = desks.current!.getBoundingClientRect();
      node.scrollLeft += grid.left + point.u * grid.width - point.x;
      node.scrollTop += grid.top + point.v * grid.height - point.y;
      return;
    }
    if (pan && !compact) {
      const grid = desks.current!.getBoundingClientRect();
      const frame = node.getBoundingClientRect();
      node.scrollLeft += grid.left + (pan.seat % columns + pan.u) * size - frame.left - width / 2;
      node.scrollTop += grid.top + (Math.floor(pan.seat / columns) + pan.v) * height - frame.top - bounds.height / 2;
      return;
    }
    const target = node.querySelector<HTMLElement>('[aria-pressed="true"]');
    // A removed desk is already outside the viewport when layout effects run.
    const removed = focusedDesk.current && !focusedDesk.current.isConnected;
    if (removed) focusedDesk.current = null;
    if (focusLinkedDesk.current || node.contains(document.activeElement) ||
        (removed && document.activeElement === document.body)) {
      focusLinkedDesk.current = false;
      target?.focus({ preventScroll: true });
    }
    if (!target) return;
    const frame = node.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    node.scrollLeft += rect.left - frame.left + (rect.width - frame.width) / 2;
    node.scrollTop += rect.top - frame.top + (rect.height - frame.height) / 2;
  }, [current, index, size, height, columns, focus, compact, width, bounds.height]);

  const seat = seats[index];
  const parents = new Set(seat.parents);
  const waitingFor = new Set(seat.waitingFor);
  const incoming: number[] = [], outgoing: number[] = [], waiting: number[] = [];
  seats.forEach((other, i) => {
    if (waitingFor.has(other.id)) waiting.push(i);
    else if (parents.has(other.id)) incoming.push(i);
    if (other.parents?.includes(current)) outgoing.push(i);
  });
  function jump(i: number) {
    select(seats[i].id);
    setFocus(n => n + 1);
  }
  const needle = query.trim().normalize().toLowerCase();
  const results = needle ? seats.flatMap((s, i) =>
    [s.title, s.subtitle, s.status, s.context, s.reason, s.instruction?.label, s.instruction?.detail, s.notes?.label].some(field =>
      field?.normalize().toLowerCase().includes(needle)) ? [i] : []) : [];
  function find(backward: boolean) {
    if (!results.length) return;
    const ordered = backward ? [...results].reverse() : results;
    jump(ordered.find(i => backward ? i < index : i > index) ?? ordered[0]);
  }
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const i = Array.from(event.currentTarget.querySelectorAll("button")).indexOf(target);
    if (i < 0) return;
    const next = event.key === "ArrowDown" ? Math.min(i + columns, seats.length - 1)
      : event.key === "ArrowUp" ? i - columns
      : event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1
      : event.key === "Home" ? 0 : event.key === "End" ? seats.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    if (event.key === "ArrowDown" && Math.floor(i / columns) === rows - 1) return;
    if (next < 0 || next >= seats.length) return;
    focusLinkedDesk.current = true;
    // Home/End can recenter the current seat without pinning a followed task.
    if (next === index) setFocus(n => n + 1);
    else jump(next);
  }
  function links(items: number[], key: string) {
    if (!items.length) return null;
    return <div className="office-links">
      <strong>{t(key)}</strong>
      {items.map(i => <button type="button" key={seats[i].id} onClick={event => {
        // 선택이 바뀌면 기존 선행·후속 작업 버튼이 사라진다.
        focusLinkedDesk.current = document.activeElement === event.currentTarget;
        jump(i);
      }}>
        {seats[i].title} · {seats[i].status}
      </button>)}
    </div>;
  }
  const destination = previewRecipient ? seats.findIndex(s => s.id === previewRecipient) : index;
  const sender = noteSender && destination >= 0 && noteSender.taskId !== seats[destination].id
    ? seats.findIndex(s => s.id === noteSender.taskId) : -1;
  function wire(from: number, to: number, note = false) {
    const x = (i: number) => (i % columns + .5) * size;
    const y = (i: number) => Math.floor(i / columns) * height + height * (note ? .31 : .38);
    const dx = Math.sign(x(to) - x(from)) || (to % columns === 0 ? -1 : 1);
    const edge = size * .29;
    const start = x(from) + dx * edge;
    const end = x(to) - dx * edge;
    // Route longer connections through the aisles, clear of intervening labels.
    let path = `M${start},${y(from)} H${end}`;
    if (y(from) !== y(to) || Math.abs(to - from) > 1) {
      const aisleOffset = size / 2 - (note ? 2 : 7);
      const aisle = x(from) + dx * aisleOffset;
      const side = x(from) === x(to) ? dx : -dx;
      const dest = x(to) + side * aisleOffset;
      const cross = Math.floor(from / columns) * height + (to > from ? height : 0) + (note ? 5 : 0);
      path = `M${start},${y(from)} H${aisle} V${cross} H${dest} V${y(to)} H${x(to) + side * edge}`;
    }
    if (note) return <path key="note" d={path} data-note-from={seats[from].id} data-note-to={seats[to].id}
      markerEnd="url(#office-note-arrow)" />;
    const unresolved = seats[to].waitingFor?.includes(seats[from].id);
    return <path key={from + "-" + to} d={path} data-waiting={unresolved || undefined} markerEnd="url(#office-arrow)" />;
  }
  const done = seats.filter(s => s.done).length;
  const running = mission ? seats.flatMap((s, i) => s.tone === "running" ? [i] : []) : [];
  const position = running.indexOf(index);
  const preview = position >= 0 ? position : 0;
  const live = running.length ? seats[running[preview]] : null;
  const reviews = seats.flatMap((s, i) => s.instruction?.kind === "review" ? [i] : []);
  const nextReview = reviews.find(i => i > index) ?? reviews[0];
  // Start with the selected inbox or a new arrival. Once open, cycle through
  // every inbox even if the user has kept message bodies hidden.
  const inboxes = seats.flatMap((s, i) => s.notes ? [i] : []);
  const nextInbox = conversation?.active && seat.notes
    ? inboxes.find(i => i > index) ?? inboxes[0]
    : seat.notes ? index : inboxes.find(i => seats[i].notes?.pending) ?? inboxes[0];
  const recipient = nextInbox === undefined ? undefined : seats[nextInbox];
  // A pause or completion may remove the focused shortcut during an update.
  useLayoutEffect(() => {
    const previous = focusedRunControl.current;
    if (!previous) return;
    if (!previous.isConnected && document.activeElement === document.body) {
      viewport.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    }
    if (previous !== document.activeElement) focusedRunControl.current = null;
  }, [running.length, conversation?.runId, reviews.length, inboxes.length, sender, nextNote?.id]);
  const groups = mission ? ["attention", "running", "waiting", "finished"] : ["attention", "live", "waiting", "offline"];
  return <section className="office-map" aria-label={t("missions.office.title")}>
    {mission ? workstation : terminalWorkstation}
    <div className="office-summary">
      {mission && <div className="office-progress">
        <strong>{t("missions.office.progress", { done, total: seats.length })}</strong>
        <progress value={done} max={seats.length} aria-label={t("missions.office.success")} />
      </div>}
      {groups.map(group => {
        const matches = seats.flatMap((s, i) => s.tone === group ? [i] : []);
        const label = t(group === "live" || group === "offline" ? "missions.office." + group : "missions.board." + group);
        return <button key={group} type="button" data-tone={group} aria-disabled={!matches.length}
          title={t("missions.office.next", { status: label })}
          onClick={() => { if (matches.length) jump(matches.find(i => i > index) ?? matches[0]); }}>{label} <b>{matches.length}</b></button>;
      })}
      {nextReview !== undefined && <button className="office-delivery-seats" type="button"
        title={t("missions.office.nextDelivery", { name: seats[nextReview].title })}
        onFocus={event => { focusedRunControl.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedRunControl.current = null; }}
        onClick={() => jump(nextReview)}>
        {t("missions.office.deliverySeats", { count: reviews.length })} →
      </button>}
      {openNotes && recipient?.notes && <button className="office-note-seats" type="button"
        title={t("missions.office.nextInbox", { name: recipient.title }) + " · " + recipient.notes.label}
        aria-description={t("missions.office.nextInbox", { name: recipient.title })}
        onFocus={event => { focusedRunControl.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedRunControl.current = null; }}
        onClick={() => {
          if (recipient.notes) openNotes(recipient.id, recipient.notes.runId);
          setFocus(n => n + 1);
        }}>
        {t("missions.office.noteSeats", { count: inboxes.length })} →
      </button>}
    </div>
    {live && <div className="office-running"
      onFocusCapture={event => { focusedRunControl.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) focusedRunControl.current = null; }}>
      <button type="button" className="office-running-seat"
        title={[live.title, live.subtitle, live.context].filter(Boolean).join(" · ")}
        onClick={() => {
          focusLinkedDesk.current = true;
          jump(running[preview]);
        }}>
        <b>{t("missions.board.running")} {preview + 1}/{running.length}</b>
        <strong aria-live="polite">{live.title}</strong>
        <span>{[live.subtitle, live.context].filter(Boolean).join(" · ")}</span>
      </button>
      {running.length > 1 && <button type="button" aria-label={t("missions.office.nextRun")}
        onClick={() => jump(running[(preview + 1) % running.length])}>→</button>}
    </div>}
    <div className="office-finder">
      <input type="search" value={query} aria-label={t("missions.office.search")}
        placeholder={t("missions.office.search")} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            find(event.shiftKey);
          }
          if (event.key === "Escape" && query) {
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }
        }} />
      {needle && <>
        <output aria-live="polite">{results.includes(index)
          ? `${results.indexOf(index) + 1}/${results.length}`
          : t("missions.office.matches", { count: results.length })}</output>
        <button type="button" aria-label={t("missions.office.previousResult")} disabled={!results.length}
          onClick={() => find(true)}>↑</button>
        <button type="button" aria-label={t("missions.office.nextResult")} disabled={!results.length}
          onClick={() => find(false)}>↓</button>
      </>}
      <button type="button" aria-pressed={compact} onClick={() => setCompact(value => !value)}>
        {t("missions.office.list")}
      </button>
    </div>
    {nextNote && <button type="button" key={nextNote.id} className="office-next-note"
      title={t("missions.talk.openArrival", { name: nextNote.name })}
      onFocus={event => { focusedRunControl.current = event.currentTarget; }}
      onBlur={event => { if (event.relatedTarget) focusedRunControl.current = null; }}
      onClick={nextNote.open}>
      <span role="status">{t(conversation?.active ? "missions.talk.otherNotes" : "missions.talk.newPeers", { count: nextNote.count })}</span>
      <bdi>{t("missions.fleet.nextNote", { name: nextNote.name })}</bdi>
    </button>}
    {notePreview}
    <div ref={viewport} className="office-viewport" data-compact={compact || undefined}
      onScroll={rememberPan}
      onTouchStart={startPinch} onTouchMove={movePinch} onTouchEnd={endPinch} onTouchCancel={endPinch}>
      <div className="office-world" style={compact ? undefined : { minWidth: columns * size + 16 }}>
        {!compact && <div className="office-windows" aria-hidden="true" />}
        <div ref={desks} className="office-desks" role="toolbar" aria-label={t("missions.office.seats")}
          aria-describedby={helpId} onKeyDown={navigate}
          onFocusCapture={event => { focusedDesk.current = event.target; }}
          onBlurCapture={event => { if (event.relatedTarget) focusedDesk.current = null; }}
          style={compact ? undefined : { width: columns * size, gridTemplateColumns: `repeat(${columns}, 1fr)`, gridAutoRows: height }}>
          {!compact && <svg className="office-wires" width={columns * size} height={rows * height} aria-hidden="true">
            <defs>
              <marker id="office-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M0 0L10 5L0 10Z" fill="#9bf4ff" />
              </marker>
              <marker id="office-note-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
                <path d="M0 0L10 5L0 10Z" fill="#e2acff" />
              </marker>
            </defs>
            {waiting.map(i => wire(i, index))}
            {incoming.map(i => wire(i, index))}
            {outgoing.map(i => wire(index, i))}
            {sender >= 0 && wire(sender, destination, true)}
          </svg>}
          {deskButtons}
        </div>
      </div>
    </div>
    <span className="office-key-help" id={helpId}>{t("missions.office.keys")}</span>
    <div className="office-camera">
      {!compact && <>
      <button type="button" aria-label={t("missions.office.out")} aria-disabled={zoom <= MIN_ZOOM}
        onClick={() => setZoom(value => Math.max(MIN_ZOOM, value - ZOOM_STEP))}>−</button>
      <button type="button" title={t("missions.office.reset")} aria-label={t("missions.office.resetAt", { zoom })}
        onClick={() => { setZoom(100); setFocus(n => n + 1); }}>{zoom}%</button>
      <button type="button" aria-label={t("missions.office.in")} aria-disabled={zoom >= MAX_ZOOM}
        onClick={() => setZoom(value => Math.min(MAX_ZOOM, value + ZOOM_STEP))}>+</button>
      </>}
      {mission && <button type="button" aria-pressed={following} onClick={() => select(following ? current : "")}>
        {t("missions.office.follow")}
      </button>}
      {conversation && <button type="button" key={conversation.runId} className="office-seat-chat"
        aria-label={t(conversation.active ? "missions.office.goToChat" : "missions.talk.direct") + " · " + seat.title}
        onFocus={event => { focusedRunControl.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedRunControl.current = null; }}
        onClick={event => {
          if (!conversation.active) return conversation.open();
          const panel = event.currentTarget.closest(".office-room")?.querySelector<HTMLElement>(".fleet-agent-chat");
          const target = panel?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
            panel?.querySelector<HTMLElement>("button.fleet-delivery-action") ?? panel;
          target?.focus({ preventScroll: true });
          target?.scrollIntoView?.({ block: "center" });
        }}>
        {t(conversation.active ? "missions.office.goToChat" : "missions.talk.direct")}
      </button>}
      <button type="button" className="office-jump-detail" onClick={() => {
        const title = viewport.current?.closest(".office-room")
          ?.querySelector<HTMLElement>(".mission-detail-title, .office-terminal h3");
        title?.focus({ preventScroll: true });
        title?.scrollIntoView?.({ block: "center" });
      }}>{t("missions.office.showDetail")} ↓</button>
      <button type="button" onClick={() => { setFocus(n => n + 1); viewport.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus(); }}>◎ {t("missions.office.locate")}</button>
    </div>
    {(sender >= 0 || waiting.length > 0 || incoming.length > 0 || outgoing.length > 0) && <div className="office-flow">
      {sender >= 0 && noteSender && <div className="office-links office-note-sender">
        <strong>{t("missions.office.noteSender")}</strong>
        <button type="button" key={seats[sender].id} onClick={noteSender.reply}
          onFocus={event => { focusedRunControl.current = event.currentTarget; }}
          onBlur={event => { if (event.relatedTarget) focusedRunControl.current = null; }}>
          {t("missions.talk.replyTo", { name: seats[sender].title })} →
        </button>
      </div>}
      {links(waiting, "missions.office.waitingFor")}
      {links(incoming, "missions.board.requires")}
      {links(outgoing, "missions.board.next")}
    </div>}
  </section>;
}
