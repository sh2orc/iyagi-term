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
  const seats = Array.from({ length: count }, (_, i) => {
    const x = count === 1 || (count === 3 && i === 0) ? 0 : (i + (count === 3 ? 1 : 0)) % 2 ? 3.1 : -3.1;
    const z = count < 3 ? 0 : i < count - 2 ? -2.55 : 2.55;
    return { ...project(x, z), i };
  });
  return {
    floor: corners.map(p => p.x + "," + p.y).join(" "),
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
