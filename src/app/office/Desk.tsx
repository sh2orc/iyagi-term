import type { Role } from "../../generated/Role";
import type { EditWait } from "../../features/missions/orchestrationLanes";

// Project the voxel models once, then instance them with SVG. No GPU context or render loop per seat.
// The camera never moves, so its orthographic view transform is three constants —
// the eye, the look-at point and the 16 x 10 frustum — instead of a scene graph.
const EYE: readonly [number, number, number] = [9, 11, 22];
const TARGET: readonly [number, number, number] = [0, 2.65, 0];

function unit(x: number, y: number, z: number): readonly [number, number, number] {
  const k = 1 / Math.sqrt(x * x + y * y + z * z);
  return [x * k, y * k, z * k];
}

// lookAt aims down -back and builds right = up x back, then up = back x right.
const BACK = unit(EYE[0] - TARGET[0], EYE[1] - TARGET[1], EYE[2] - TARGET[2]);
const RIGHT = unit(BACK[2], 0, -BACK[0]);
const UP: readonly [number, number, number] = [
  BACK[1] * RIGHT[2] - BACK[2] * RIGHT[1],
  BACK[2] * RIGHT[0] - BACK[0] * RIGHT[2],
  BACK[0] * RIGHT[1] - BACK[1] * RIGHT[0],
];

function box(x: number, y: number, z: number, width: number, height: number, depth: number, color: string) {
  // The fixed camera sees the three positive faces. Corner 0 is hidden on all three.
  const corners: string[] = [];
  for (let i = 1; i < 8; i++) {
    const dx = x + (i & 1 ? width : 0) - EYE[0];
    const dy = y + (i & 2 ? height : 0) - EYE[1];
    const dz = z + (i & 4 ? depth : 0) - EYE[2];
    // Orthographic projection divides by half the frustum: 2 / 16 and 2 / 10.
    const ndcX = 0.125 * (RIGHT[0] * dx + RIGHT[1] * dy + RIGHT[2] * dz);
    const ndcY = 0.2 * (UP[0] * dx + UP[1] * dy + UP[2] * dz);
    corners[i] = `${(80 + 80 * ndcX).toFixed(1)},${(50 - 50 * ndcY).toFixed(1)}`;
  }
  function face(indices: number[], shade?: number) {
    const points = indices.map(index => corners[index]).join(" ");
    return <>
      <polygon points={points} />
      {shade !== undefined && <polygon points={points} fill="black" opacity={shade} />}
    </>;
  }
  return <g fill={color}>
    {face([1, 3, 7, 5], 0.35)}
    {face([4, 5, 7, 6], 0.13)}
    {face([2, 3, 7, 6])}
  </g>;
}

// Defer projection until a view needs the part, then share its geometry across offices.
function projectOnce(build: () => JSX.Element) {
  let shape: JSX.Element | undefined;
  return () => (shape ??= build());
}

const shell = "var(--shell, #79dddc)";
const ink = "#1d2845";
const paper = "#f1f5ff";
const parts = {
  bot: projectOnce(() => <>
    {box(2.65, 6.1, -0.8, .16, 1, .16, paper)}
    {box(2.45, 7, -1, .56, .52, .56, shell)}
    {box(1.05, 3.52, -1.85, 3.48, 2.75, 2.36, shell)}
    {box(1.29, 3.86, .5, 2.98, 1.99, .19, ink)}
    {box(4.52, 4.25, -1.35, .39, 1.22, 1.14, paper)}
    {box(1.88, 4.56, .69, .38, .78, .06, "#8cfff2")}
    {box(3.23, 4.56, .69, .38, .78, .06, "#8cfff2")}
    {box(2.52, 4.32, .69, .47, .12, .06, paper)}
  </>),
  headset: projectOnce(() => <>
    {box(.85, 6.25, -.92, 3.88, .24, .58, ink)}
    {box(4.52, 4.92, -.92, .27, 1.55, .58, ink)}
    {box(4.54, 4.25, -1.41, .6, 1.31, 1.34, "#ffcc7d")}
    {box(4.82, 4.46, -.18, .16, .14, 1.41, ink)}
    {box(3.91, 4.36, 1.17, 1.07, .28, .26, paper)}
  </>),
  visor: projectOnce(() => <>
    {box(.99, 5.99, -2, 3.62, .54, 2.53, "#ffd37a")}
    {box(.91, 5.88, .5, 3.78, .27, 1.1, "#f39a4e")}
    {box(2.52, 6.51, -1.94, .55, .18, 2.28, paper)}
  </>),
  glasses: projectOnce(() => <>
    {[1.46, 2.87].map(x => <g key={x}>
      {box(x, 5.37, .8, 1.26, .13, .13, paper)}
      {box(x, 4.38, .8, 1.26, .13, .13, paper)}
      {box(x, 4.38, .8, .12, 1, .13, paper)}
      {box(x + 1.14, 4.38, .8, .12, 1, .13, paper)}
    </g>)}
    {box(2.65, 5, .8, .3, .13, .13, paper)}
  </>),
  table: projectOnce(() => <>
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
  </>),
  hands: projectOnce(() => <>
    {box(.46, 2.91, .65, .77, .55, 1.13, shell)}
    {box(2.06, 2.91, .65, .77, .55, 1.13, shell)}
  </>),
};

const terminalParts = { bot: parts.bot, table: parts.table, hands: parts.hands };

export function DeskSymbols({ prefix, includeGear = true }: { prefix: string; includeGear?: boolean }) {
  return <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute" }}>
    {Object.entries(includeGear ? parts : terminalParts).map(([name, project]) =>
      <symbol key={name} id={prefix + name} viewBox="0 0 160 100">{project()}</symbol>)}
  </svg>;
}

export const workstation = <DeskSymbols prefix="office-" />;
export const terminalWorkstation = <DeskSymbols prefix="office-" includeGear={false} />;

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
  task?: { ordinal: number; title: string; paths?: readonly string[] };
  editWait?: EditWait;
  draftLabel?: string;
  title: string;
  subtitle: string;
  status: string;
  tone: "running" | "attention" | "waiting" | "finished" | "live" | "offline";
  parents?: string[];
  repairPlan?: string;
  waitingFor?: string[];
  done?: boolean;
  typing?: boolean;
  identity?: string;
  role?: Role;
  context?: string;
  reason?: string;
  instruction?: { kind: "review" | "queued" | "delivered"; label: string; detail: string };
  notes?: { runId: string; count: number; pending: number; label: string };
  output?: boolean;
}

export function seatTitle(seat: Seat) {
  return seat.task ? `#${seat.task.ordinal + 1} · ${seat.task.title}` : seat.title;
}

export function Desk({ seat, selected, onSelect, compact }: {
  seat: Seat; selected: boolean; onSelect: () => void; compact: boolean;
}) {
  const { id, subtitle, status, tone } = seat;
  const title = seatTitle(seat);
  let hash = 0;
  for (const c of seat.identity || id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return <button type="button" className="office-desk" data-tone={tone} data-typing={seat.typing || undefined}
    tabIndex={selected ? 0 : -1}
    title={[title, subtitle, seat.context, status, seat.reason, seat.draftLabel, seat.instruction?.detail, seat.notes?.label].filter(Boolean).join(" · ")}
    aria-pressed={selected} aria-description={seat.instruction?.detail} onClick={onSelect}
    draggable={selected && !!seat.parents} onDragStart={event => {
      if (!selected || !seat.parents) return;
      event.dataTransfer.setData("application/x-iyagi-task", id);
      event.dataTransfer.effectAllowed = "copy";
    }}>
    <DeskFigure prefix="office-" role={seat.role} compact={compact} output={seat.output} bot={hash % 6} />
    <span className="office-name">
      <strong className="office-seat-title"><bdi>{title}</bdi>
        {seat.draftLabel && <span className="office-seat-draft">{seat.draftLabel}</span>}
        {seat.notes && <span className="office-note-count" data-fresh={!!seat.notes.pending || undefined}
          role="img" aria-label={seat.notes.label}>✉ {seat.notes.pending ? "+" + seat.notes.pending : seat.notes.count}</span>}
      </strong>
      <span>{[subtitle, compact && seat.context].filter(Boolean).join(" · ")}</span>
      {seat.instruction && <span className="office-instruction" data-instruction={seat.instruction.kind}>
        {seat.instruction.label}
      </span>}
      {compact && seat.reason && <span>{seat.reason}</span>}
    </span>
    <span className="office-state">{tone === "attention" ? "! " : seat.done ? "✓ " : "● "}{status}</span>
  </button>;
}
