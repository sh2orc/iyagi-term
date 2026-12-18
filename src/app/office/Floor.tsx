import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../../i18n";
import { Desk, type Seat } from "./Desk";

export function Floor({ seats, current, select, mission = false, following }: {
  seats: Seat[]; current: string; select: (id: string) => void; mission?: boolean; following?: boolean;
}) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState("");
  const focusLinkedDesk = useRef(false);
  const focusedRunControl = useRef<HTMLElement | null>(null);
  const [bounds, setBounds] = useState({ width: 600, height: 0 });
  const { width } = bounds;
  const [zoom, setZoom] = useState(100);
  const [focus, setFocus] = useState(0);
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
  const capacity = Math.max(1, Math.min(5, Math.floor((width - 16) / (width < 390 ? 158 : 182))));
  // Balance short rows so six seats form two rows of three instead of four plus two.
  const columns = compact ? 1 : Math.ceil(seats.length / Math.ceil(seats.length / capacity));
  const size = Math.round(Math.min(264, Math.max(152, (width - 16) / columns)) * zoom / 100);
  const rows = Math.ceil(seats.length / columns);
  // Fit two complete rows below the skyline at default zoom. The skyline,
  // border and gutters use 97px. Shorter viewports can scroll past the fold.
  const naturalHeight = Math.round(size * .57) + 68;
  const height = zoom === 100 && rows >= 2 && bounds.height > 0
    ? Math.min(naturalHeight, Math.max(150, Math.floor((bounds.height - 97) / 2)))
    : naturalHeight;
  useLayoutEffect(() => {
    const node = viewport.current!;
    const target = node.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (focusLinkedDesk.current || node.contains(document.activeElement)) {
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
    [s.title, s.subtitle, s.status, s.context, s.reason].some(field =>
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
    const next = event.key === "ArrowDown" ? i + columns : event.key === "ArrowUp" ? i - columns
      : event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1
      : event.key === "Home" ? 0 : event.key === "End" ? seats.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    if (next < 0 || next >= seats.length) return;
    focusLinkedDesk.current = true;
    jump(next);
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
  function wire(from: number, to: number) {
    const x = (i: number) => (i % columns + .5) * size;
    const y = (i: number) => Math.floor(i / columns) * height + height * .38;
    const dx = Math.sign(x(to) - x(from)) || (to % columns === 0 ? -1 : 1);
    const edge = size * .29;
    const start = x(from) + dx * edge;
    const end = x(to) - dx * edge;
    // Route longer connections through the aisles, clear of intervening labels.
    let path = `M${start},${y(from)} H${end}`;
    if (y(from) !== y(to) || Math.abs(to - from) > 1) {
      const aisle = x(from) + dx * (size / 2 - 7);
      const side = x(from) === x(to) ? dx : -dx;
      const dest = x(to) + side * (size / 2 - 7);
      const cross = Math.floor(from / columns) * height + (to > from ? height : 0);
      path = `M${start},${y(from)} H${aisle} V${cross} H${dest} V${y(to)} H${x(to) + side * edge}`;
    }
    const unresolved = seats[to].waitingFor?.includes(seats[from].id);
    return <path key={from + "-" + to} d={path} data-waiting={unresolved || undefined} markerEnd="url(#office-arrow)" />;
  }
  const done = seats.filter(s => s.done).length;
  const running = mission ? seats.flatMap((s, i) => s.tone === "running" ? [i] : []) : [];
  const position = running.indexOf(index);
  const preview = position >= 0 ? position : 0;
  const live = running.length ? seats[running[preview]] : null;
  // A pause or completion may remove the focused shortcut during an update.
  useLayoutEffect(() => {
    const previous = focusedRunControl.current;
    if (!previous) return;
    if (!previous.isConnected && document.activeElement === document.body) {
      viewport.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    }
    if (previous !== document.activeElement) focusedRunControl.current = null;
  }, [running.length]);
  const groups = mission ? ["attention", "running", "waiting", "finished"] : ["attention", "live", "waiting", "offline"];
  return <section className="office-map" aria-label={t("missions.office.title")}>
    <div className="office-summary">
      {mission && <div className="office-progress">
        <strong>{t("missions.office.progress", { done, total: seats.length })}</strong>
        <progress value={done} max={seats.length} aria-label={t("missions.office.success")} />
      </div>}
      {groups.map(group => {
        const matches = seats.flatMap((s, i) => s.tone === group ? [i] : []);
        const label = t(group === "live" || group === "offline" ? "missions.office." + group : "missions.board." + group);
        return <button key={group} type="button" data-tone={group} disabled={!matches.length}
          title={t("missions.office.next", { status: label })}
          onClick={() => { if (matches.length) jump(matches.find(i => i > index) ?? matches[0]); }}>{label} <b>{matches.length}</b></button>;
      })}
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
    <div ref={viewport} className="office-viewport" data-compact={compact || undefined}>
      <div className="office-world" style={compact ? undefined : { minWidth: columns * size + 16 }}>
        {!compact && <div className="office-windows" aria-hidden="true" />}
        <div className="office-desks" role="toolbar" aria-label={t("missions.office.seats")}
          aria-describedby={helpId} onKeyDown={navigate}
          style={compact ? undefined : { width: columns * size, gridTemplateColumns: `repeat(${columns}, 1fr)`, gridAutoRows: height }}>
          {!compact && <svg className="office-wires" width={columns * size} height={rows * height} aria-hidden="true">
            <defs><marker id="office-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
              <path d="M0 0L10 5L0 10Z" fill="#9bf4ff" />
            </marker></defs>
            {waiting.map(i => wire(i, index))}
            {incoming.map(i => wire(i, index))}
            {outgoing.map(i => wire(index, i))}
          </svg>}
          {seats.map((s, i) => <Desk key={s.id} seat={s} selected={i === index} compact={compact}
            onSelect={() => select(s.id)} />)}
        </div>
      </div>
    </div>
    <span className="office-key-help" id={helpId}>{t("missions.office.keys")}</span>
    <div className="office-camera">
      {!compact && <>
      <button type="button" aria-label={t("missions.office.out")} disabled={zoom <= 80} onClick={() => setZoom(zoom - 20)}>−</button>
      <button type="button" title={t("missions.office.reset")} onClick={() => { setZoom(100); setFocus(n => n + 1); }}>{zoom}%</button>
      <button type="button" aria-label={t("missions.office.in")} disabled={zoom >= 160} onClick={() => setZoom(zoom + 20)}>+</button>
      </>}
      {mission && <button type="button" aria-pressed={following} onClick={() => select(following ? current : "")}>
        {t("missions.office.follow")}
      </button>}
      <button type="button" className="office-jump-detail" onClick={() => {
        const title = viewport.current?.closest(".office-room")
          ?.querySelector<HTMLElement>(".mission-detail-title, .office-terminal h3");
        title?.focus({ preventScroll: true });
        title?.scrollIntoView?.({ block: "center" });
      }}>{t("missions.office.showDetail")} ↓</button>
      <button type="button" onClick={() => { setFocus(n => n + 1); viewport.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus(); }}>◎ {t("missions.office.locate")}</button>
    </div>
    {(waiting.length > 0 || incoming.length > 0 || outgoing.length > 0) && <div className="office-flow">
      {links(waiting, "missions.office.waitingFor")}
      {links(incoming, "missions.board.requires")}
      {links(outgoing, "missions.board.next")}
    </div>}
  </section>;
}
