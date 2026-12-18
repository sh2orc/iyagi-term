import type { Role } from "../../generated/Role";
import { OrthographicCamera, Vector3 } from "three";

// Project the voxel models once, then instance them with SVG. No GPU context or render loop per seat.
const camera = new OrthographicCamera(-8, 8, 5, -5, 0.1, 60);
camera.position.set(9, 11, 22);
camera.lookAt(0, 2.65, 0);
camera.updateMatrixWorld();

function box(x: number, y: number, z: number, width: number, height: number, depth: number, color: string) {
  const corners = Array.from({ length: 8 }, (_, i) => {
    const p = new Vector3(x + (i & 1 ? width : 0), y + (i & 2 ? height : 0), z + (i & 4 ? depth : 0)).project(camera);
    return [80 + 80 * p.x, 50 - 50 * p.y].map(n => n.toFixed(1)).join(",");
  });
  return <g fill={color}>
    {[[1, 3, 7, 5], [4, 5, 7, 6], [2, 3, 7, 6]].map((face, i) => {
      const points = face.map(index => corners[index]).join(" ");
      return <g key={i}><polygon points={points} /><polygon points={points} fill="black" opacity={[0.35, 0.13, 0][i]} /></g>;
    })}
  </g>;
}

const shell = "var(--shell, #79dddc)";
const ink = "#1d2845";
const paper = "#f1f5ff";
const parts = {
  bot: <>
    {box(2.65, 6.1, -0.8, .16, 1, .16, paper)}
    {box(2.45, 7, -1, .56, .52, .56, shell)}
    {box(1.05, 3.52, -1.85, 3.48, 2.75, 2.36, shell)}
    {box(1.29, 3.86, .5, 2.98, 1.99, .19, ink)}
    {box(4.52, 4.25, -1.35, .39, 1.22, 1.14, paper)}
    {box(1.88, 4.56, .69, .38, .78, .06, "#8cfff2")}
    {box(3.23, 4.56, .69, .38, .78, .06, "#8cfff2")}
    {box(2.52, 4.32, .69, .47, .12, .06, paper)}
  </>,
  headset: <>
    {box(.85, 6.25, -.92, 3.88, .24, .58, ink)}
    {box(4.52, 4.92, -.92, .27, 1.55, .58, ink)}
    {box(4.54, 4.25, -1.41, .6, 1.31, 1.34, "#ffcc7d")}
    {box(4.82, 4.46, -.18, .16, .14, 1.41, ink)}
    {box(3.91, 4.36, 1.17, 1.07, .28, .26, paper)}
  </>,
  visor: <>
    {box(.99, 5.99, -2, 3.62, .54, 2.53, "#ffd37a")}
    {box(.91, 5.88, .5, 3.78, .27, 1.1, "#f39a4e")}
    {box(2.52, 6.51, -1.94, .55, .18, 2.28, paper)}
  </>,
  glasses: <>
    {[1.46, 2.87].map(x => <g key={x}>
      {box(x, 5.37, .8, 1.26, .13, .13, paper)}
      {box(x, 4.38, .8, 1.26, .13, .13, paper)}
      {box(x, 4.38, .8, .12, 1, .13, paper)}
      {box(x + 1.14, 4.38, .8, .12, 1, .13, paper)}
    </g>)}
    {box(2.65, 5, .8, .3, .13, .13, paper)}
  </>,
  table: <>
    <ellipse cx="77" cy="78" rx="64" ry="12" fill="#10172d" opacity=".5" />
    {box(-4.35, 0, -1.1, .57, 2.1, 3.3, "#8796b8")}
    {box(3.94, 0, -1.1, .57, 2.1, 3.3, "#8796b8")}
    {box(-4.8, 2.1, -1.4, 9.8, .42, 4, "#f1c691")}
    {box(-2.45, 2.52, -.6, .48, 1.1, .55, ink)}
    {box(-4.36, 3.28, -.86, 4.5, 2.88, .4, ink)}
    {box(-4.1, 3.51, -.45, 4, 2.4, .04, "#34476a")}
    {box(-3.77, 5.22, -.4, 1.83, .24, .05, "currentColor")}
    {box(-3.42, 4.67, -.4, 2.59, .21, .05, "#d0ddff")}
    {box(-3.42, 4.1, -.4, 1.27, .21, .05, "currentColor")}
    {box(1.52, 2.52, -.94, 2.39, 1.38, 1.42, paper)}
    {box(-1, 2.52, 1.1, 3.6, .16, 1.13, ink)}
    {box(-.86, 2.68, 1.32, 3.32, .06, .56, "#9eb4cf")}
    {box(-3.84, 2.52, 1.02, .81, .85, .8, "#f8fafc")}
    {box(-3.75, 3.37, 1.11, .63, .01, .62, "#744535")}
  </>,
  hands: <>
    {box(.46, 2.91, .65, .77, .55, 1.13, shell)}
    {box(2.06, 2.91, .65, .77, .55, 1.13, shell)}
  </>,
};

export function DeskSymbols({ prefix }: { prefix: string }) {
  return <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute" }}>
    {Object.entries(parts).map(([name, shape]) =>
      <symbol key={name} id={prefix + name} viewBox="0 0 160 100">{shape}</symbol>)}
  </svg>;
}

export const workstation = <DeskSymbols prefix="office-" />;

export function DeskFigure({ prefix, role, compact, output, bot }: {
  prefix: string; role?: Role; compact?: boolean; output?: boolean; bot?: number;
}) {
  return <svg viewBox={compact ? "76 0 65 53" : "0 0 160 100"} aria-hidden="true" data-bot={bot}>
    {!compact && <use href={"#" + prefix + "table"} width="160" height="100" />}
    <g className="office-head">
      <use href={"#" + prefix + "bot"} width="160" height="100" />
      {role && <use href={"#" + prefix + gear[role]} width="160" height="100" />}
    </g>
    {!compact && <use className="office-hands" href={"#" + prefix + "hands"} width="160" height="100" />}
    {output && !compact && <path className="office-output" d="M45 38h8" stroke="currentColor" strokeWidth="3" />}
  </svg>;
}

const gear: Record<Role, string> = {
  lead: "headset", specialist: "headset", documenter: "headset",
  builder: "visor", integrator: "visor", architect: "visor",
  researcher: "glasses", reviewer: "glasses", diagnostician: "glasses", test_author: "glasses",
};

export interface Seat {
  id: string;
  title: string;
  subtitle: string;
  status: string;
  tone: "running" | "attention" | "waiting" | "finished" | "live" | "offline";
  parents?: string[];
  waitingFor?: string[];
  done?: boolean;
  typing?: boolean;
  identity?: string;
  role?: Role;
  context?: string;
  reason?: string;
  output?: boolean;
}

export function Desk({ seat, selected, onSelect, compact }: {
  seat: Seat; selected: boolean; onSelect: () => void; compact: boolean;
}) {
  const { id, title, subtitle, status, tone } = seat;
  let hash = 0;
  for (const c of seat.identity || id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return <button type="button" className="office-desk" data-tone={tone} data-typing={seat.typing || undefined}
    tabIndex={selected ? 0 : -1}
    title={[title, subtitle, seat.context, status, seat.reason].filter(Boolean).join(" · ")} aria-pressed={selected} onClick={onSelect}
    draggable={selected && !!seat.parents} onDragStart={event => {
      if (!selected || !seat.parents) return;
      event.dataTransfer.setData("application/x-iyagi-task", id);
      event.dataTransfer.effectAllowed = "copy";
    }}>
    <DeskFigure prefix="office-" role={seat.role} compact={compact} output={seat.output} bot={hash % 6} />
    <span className="office-name">
      <strong>{title}</strong>
      <span>{[subtitle, compact && seat.context].filter(Boolean).join(" · ")}</span>
      {compact && seat.reason && <span>{seat.reason}</span>}
    </span>
    <span className="office-state">{tone === "attention" ? "! " : seat.done ? "✓ " : "● "}{status}</span>
  </button>;
}
