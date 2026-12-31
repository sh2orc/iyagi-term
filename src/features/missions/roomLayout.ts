import type { Mission } from "../../generated/Mission";
import type { MissionGroup } from "./groupStorage";

export function selectionZoneLabel(key: string) {
  return (key.startsWith("group:") ? "◆ " : "▱ ") + key.slice(key.indexOf(":") + 1);
}

// A stable partition keeps the saved order within both parts of the floor.
export function pinnedFirst<T extends { id: string }>(rows: T[], pins?: ReadonlySet<string>) {
  if (!pins?.size) return rows;
  const first: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (pins.has(row.id) ? first : rest).push(row);
  return first.concat(rest);
}

// Only replace the slots owned by a manually arranged group. Keep other repositories,
// filters and the inspector's page order intact, then let pins take precedence.
export function arrangeRooms(missions: Mission[], groups: MissionGroup[]) {
  if (!groups.some(group => group.arranged === true)) return missions;
  const positions = new Map(missions.map((m, index) => [m.id, index]));
  const result = missions.slice();
  for (const group of groups) {
    if (group.arranged !== true) continue;
    const slots: number[] = [];
    for (const id of new Set(group.members)) {
      const index = positions.get(id);
      if (index !== undefined) slots.push(index);
    }
    const ordered = slots.map(index => missions[index]);
    slots.sort((a, b) => a - b).forEach((slot, i) => { result[slot] = ordered[i]; });
  }
  return result;
}

// 3D 공간의 방 바닥과 좌석 위치. 시점은 시점 전환(side ±1) 두 가지뿐이라 고정된 직교 투영 10줄로 충분하다 —
// 사무실 책상(app/office/Desk.tsx)과 같은 계산이며, 이 화면만 따로 청크를 기다리게 하지 않는다.
function unit(x: number, y: number, z: number): [number, number, number] {
  const k = 1 / Math.sqrt(x * x + y * y + z * z);
  return [x * k, y * k, z * k];
}

function projectRoom(count: number, side: number) {
  // 눈은 (side·5, 12, 17), 시선 끝은 (0, 1.6, 0). lookAt은 뒤 = 눈 − 끝, 오른쪽 = 위 × 뒤, 위 = 뒤 × 오른쪽이다.
  const back = unit(side * 5, 12 - 1.6, 17);
  const right = unit(back[2], 0, -back[0]);
  const up = [back[1] * right[2], back[2] * right[0] - back[0] * right[2], -back[1] * right[0]];
  const project = (x: number, z: number) => {
    const dx = x - side * 5, dy = -12, dz = z - 17;
    // 직교 투영은 프러스텀 절반(가로 8, 세로 4.6)으로 나눈다.
    return {
      x: 160 * (1 + (right[0] * dx + right[2] * dz) / 8),
      y: 92 * (1 - (up[0] * dx + up[1] * dy + up[2] * dz) / 4.6),
    };
  };
  const corners = [project(-6, -4.8), project(6, -4.8), project(6, 4.8), project(-6, 4.8)];
  const point = (p: typeof corners[number], lift = 0) => p.x + "," + (p.y - lift);
  const wallHeight = 48;
  const wall = (a: number, b: number) =>
    [point(corners[a]), point(corners[b]), point(corners[b], wallHeight), point(corners[a], wallHeight)].join(" ");
  const panes = Array.from({ length: 6 }, (_, i) => {
    const left = project(i * 2 - 5.8, -4.8);
    const right = project(i * 2 - 4.2, -4.8);
    return `M${point(left, 7)} L${point(right, 7)} L${point(right, wallHeight - 7)} L${point(left, wallHeight - 7)} Z`;
  }).join(" ");
  const tiles = [
    ...[-4, -2, 0, 2, 4].map(x => `M${point(project(x, -4.8))} L${point(project(x, 4.8))}`),
    ...[-2.4, 0, 2.4].map(z => `M${point(project(-6, z))} L${point(project(6, z))}`),
  ].join(" ");
  const seats = Array.from({ length: count }, (_, i) => {
    const x = count === 1 || (count === 3 && i === 0) ? 0 : (i + (count === 3 ? 1 : 0)) % 2 ? 3.1 : -3.1;
    const z = count < 3 ? 0 : i < count - 2 ? -2.55 : 2.55;
    return { ...project(x, z), i };
  });
  return {
    floor: corners.map(p => point(p)).join(" "),
    rearWall: wall(0, 1), sideWall: side === 1 ? wall(3, 0) : wall(1, 2), panes, tiles,
    seats, drawOrder: [...seats].sort((a, b) => a.y - b.y),
  };
}

// 좌석 수(0~4)와 방향(좌·우)만 같으면 모든 방의 좌표와 그리기 순서가 같다.
const layouts = new Map<string, ReturnType<typeof projectRoom>>();
export function roomLayout(count: number, side: number) {
  const key = `${count}:${side}`;
  let layout = layouts.get(key);
  if (!layout) {
    layout = projectRoom(count, side);
    layouts.set(key, layout);
  }
  return layout;
}
