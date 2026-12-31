import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useOfficeTool } from "./OfficeTools";
import { seatTitle, type Seat } from "./Desk";
import type { Station, createGraphScene } from "./officeGraphScene";
import { loadGraphScene, retryScene } from "./officeGraphLoad";
import "./officeGraph.css";

const PAGE = 4;
const colors = { attention: "#ff958c", running: "#60efd4", waiting: "#ffce75",
  finished: "#a7bddd", live: "#60efd4", offline: "#a7bddd" };

export function graphNeighbors(seats: Seat[], center: Seat, impact: Map<string, number>) {
  const parents = new Set(center.parents);
  const incoming = seats.filter(item => parents.has(item.id));
  const outgoing = seats.filter(item => item.parents?.includes(center.id));
  const hottest = seats.reduce<Seat | undefined>((best, item) =>
    (impact.get(item.id) ?? 0) > (impact.get(best?.id ?? "") ?? 0) ? item : best, undefined);
  return { incoming, outgoing, hottest, pages: Math.max(1, Math.ceil(Math.max(incoming.length, outgoing.length) / PAGE)) };
}

function Stations({ stations }: { stations: Station[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [fallback, setFallback] = useState(false);
  // A lost WebGL context can come back: the canvas stays in place, hidden under the plain picture, until it does.
  const [lost, setLost] = useState(false);
  const scene = useRef<ReturnType<typeof createGraphScene>>();
  // The scene module may fail to load for a moment. The plain picture shows meanwhile and the module is asked for
  // again while the graph stays open; a browser that cannot draw in 3D loaded it or never asked, and is left alone.
  const [reload, setReload] = useState(false);
  useEffect(() => reload ? retryScene(loadGraphScene, () => { setReload(false); setFallback(false); }) : undefined, [reload]);
  const data = JSON.stringify(stations);
  const latest = useRef(stations);
  useEffect(() => {
    latest.current = JSON.parse(data);
    try { scene.current?.draw(latest.current); }
    catch { setFallback(true); }
  }, [data]);
  useEffect(() => {
    if (fallback) return;
    let active = true;
    const fail = () => { if (active) setFallback(true); };
    if (typeof WebGL2RenderingContext === "undefined") { fail(); return; }
    void loadGraphScene().catch(error => { if (active) setReload(true); throw error; }).then(({ createGraphScene }) => {
      if (!active || !canvas.current) return;
      scene.current = createGraphScene(canvas.current, fail, down => { if (active) setLost(down); });
      scene.current.draw(latest.current);
    }).catch(fail);
    return () => { active = false; scene.current?.dispose(); scene.current = undefined; };
  }, [fallback]);
  const plain = <svg viewBox="0 0 960 500" aria-hidden="true">
    {stations.map(s => <circle key={s.x + ":" + s.y} cx={s.x} cy={s.y - 10} r={s.selected ? 21 : 13}
      stroke={s.color} strokeWidth="5" fill="#21304a" />)}
  </svg>;
  if (fallback) return plain;
  return <>{lost && plain}<canvas ref={canvas} aria-hidden="true" hidden={lost} /></>;
}

function Graph({ seats, current, impact, select }: GraphProps) {
  const { t } = useI18n();
  const marker = useId().replaceAll(":", "");
  const [cursor, setCursor] = useState({ id: current, page: 0 });
  // A chosen seat is drawn again as a new button in the middle column, and the focus fell back to the page.
  // It goes to that button, so the keyboard stays in the graph.
  const area = useRef<HTMLDivElement>(null);
  const chosen = useRef<string>();
  useEffect(() => {
    if (chosen.current === current) area.current?.querySelector<HTMLElement>('button[aria-pressed="true"]')?.focus();
    chosen.current = undefined;
  }, [current]);
  // A scrollbar that takes its own room cannot cover the bottom row, so the strip kept for an overlaid one (officeGraph.css) is dropped.
  // shortcut: read once when the graph opens; a system scrollbar setting changed while it is open is seen at the next opening.
  const port = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = port.current!;
    node.style.overflowX = "scroll";
    node.toggleAttribute("data-bar-room", node.offsetHeight > node.clientHeight);
    node.style.overflowX = "";
  }, []);
  const center = seats.find(s => s.id === current)!;
  const { incoming, outgoing, hottest, pages } = graphNeighbors(seats, center, impact);
  const page = cursor.id === current ? Math.min(cursor.page, pages - 1) : 0;
  const column = (list: Seat[], x: number) => {
    const rows = list.slice(page * PAGE, (page + 1) * PAGE);
    return rows.map((seat, i) => ({ seat, x, y: 250 + (i - (rows.length - 1) / 2) * 120 }));
  };
  const nodes = [...column(incoming, 142), { seat: center, x: 480, y: 250 }, ...column(outgoing, 818)];
  // The page buttons stay focusable at either end and only ignore the press there: a `disabled` button drops the
  // focus in WebKit the moment it is pressed onto its end page, and Escape then no longer closes the tool.
  const turn = (to: number) => { if (to >= 0 && to < pages) setCursor({ id: current, page: to }); };
  const positions = nodes.map(({ seat, x, y }) => ({ x, y, selected: seat === center,
    color: colors[seat.tone], impact: impact.get(seat.id) ?? 0 }));
  return <>
    <div className="office-controls">
      {hottest && <button type="button" className="office-hotspot" onClick={() => select(hottest.id)}>
        {t("missions.office.hotspot", { count: impact.get(hottest.id)! })} · {seatTitle(hottest)} →
      </button>}
      {!incoming.length && !outgoing.length && <span>{t("missions.office.isolated")}</span>}
      {pages > 1 && <>
        <button type="button" aria-disabled={!page} aria-label={t("missions.fleet.previous")}
          onClick={() => turn(page - 1)}>←</button>
        <output>{page + 1}/{pages}</output>
        <button type="button" aria-disabled={page + 1 === pages} aria-label={t("missions.fleet.next")}
          onClick={() => turn(page + 1)}>→</button>
      </>}
    </div>
    <div className="office-graph-scroll" ref={port}>
      <div className="office-graph" ref={area}>
        <div className="office-graph-head"><span>{t("missions.office.upstream")} · {incoming.length}</span>
          <span>{t("missions.office.focused")}</span><span>{t("missions.office.downstream")} · {outgoing.length}</span></div>
        <svg viewBox="0 0 960 500" aria-hidden="true">
          <defs>{["idle","held"].map(mode => <marker key={mode} id={marker+mode} markerWidth="6" markerHeight="6"
            orient="auto" refX="5" refY="3"><path d="M0 0L6 3L0 6Z" fill={mode === "held" ? "#ffbe7c" : "#86bad9"}/></marker>)}</defs>
          {nodes.map(({ seat, x, y }) => {
            if (seat === center) return null;
            const left = x < 480;
            const held = left ? center.waitingFor?.includes(seat.id) : seat.waitingFor?.includes(center.id);
            return <path key={x + seat.id} d={left
              ? `M205 ${y} C305 ${y} 305 250 400 250`
              : `M560 250 C650 250 650 ${y} 755 ${y}`} fill="none"
              stroke={held ? "#ffbe7c" : "#86bad9"} strokeWidth={held ? 4 : 2} strokeDasharray={held ? undefined : "6 4"}
              markerEnd={`url(#${marker}${held ? "held" : "idle"})`} />;
          })}
        </svg>
        <Stations stations={positions} />
        {/* Columns and lines show how a seat relates to the chosen one. A screen reader hears it at the start of the
            seat's name, in the words of the column headings and of the floor's link groups. A dependant that still
            waits for the chosen seat (the solid line) adds the flow's word for waiting: the office has none for it. */}
        {nodes.map(({ seat, x, y }) => <button type="button" key={x + seat.id} title={seatTitle(seat) + " · " + seat.status}
          data-blocking={impact.has(seat.id) || undefined} aria-pressed={seat === center}
          style={{ left: x / 9.6 + "%", top: (y + (seat === center ? 33 : 24)) / 5 + "%" }}
          onClick={() => { chosen.current = seat.id; select(seat.id); }}>
          {seat !== center && <span className="mission-visually-hidden">{t(x > 480 ? "missions.office.downstream"
            : center.waitingFor?.includes(seat.id) ? "missions.office.waitingFor" : "missions.office.upstream")}
            {x > 480 && seat.waitingFor?.includes(center.id) && " · " + t("missions.flow.waiting")} · </span>}
          <bdi>{seatTitle(seat)}</bdi><small>{impact.has(seat.id) ? t("missions.office.impact", { count: impact.get(seat.id)! }) : seat.status}</small>
        </button>)}
      </div>
    </div>
    <small>{t("missions.office.graphHint")}</small>
  </>;
}

type GraphProps = { seats: Seat[]; current: string; impact: Map<string, number>; select: (id: string) => void };
export function OfficeGraph(props: GraphProps) {
  const { t } = useI18n();
  const tool = useOfficeTool();
  return <>
    <button {...tool.trigger}>{t("missions.office.graph")}
      {props.impact.size > 0 && <span> · {t("missions.office.hotspots", { count: props.impact.size })}</span>}
    </button>
    <div {...tool.panel}>{tool.open && <Graph {...props} />}</div>
  </>;
}
