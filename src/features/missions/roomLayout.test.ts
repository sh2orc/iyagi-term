import { expect, it } from "vitest";
import { roomLayout } from "./roomLayout";

// three 0.180의 OrthographicCamera·Vector3.project가 2026-12-20에 준 좌표(소수점 10자리).
// 앞의 여덟 개는 바닥 네 모서리, 뒤의 여덟 개는 좌석 4개 방의 좌석이다.
const projected: Record<1 | -1, number[]> = {
  1: [71.9641069146, 55.8414587738, 302.2118272917, 90.1191230378, 248.0358930854, 183.3543698361, 17.7881727083, 149.076705572,
    114.9098214262, 85.9772386059, 233.871143621, 103.6873651423, 86.128856379, 135.5084634675, 205.0901785738, 153.2185900039],
  [-1]: [17.7881727083, 90.1191230378, 248.0358930854, 55.8414587738, 302.2118272917, 149.076705572, 71.9641069146, 183.3543698361,
    86.128856379, 103.6873651423, 205.0901785738, 85.9772386059, 114.9098214262, 153.2185900039, 233.871143621, 135.5084634675],
};

it("방 바닥과 좌석을 Three.js가 그리던 자리에 투영한다", () => {
  for (const side of [1, -1] as const) {
    const points = [roomLayout(0, side).floor, ...roomLayout(4, side).seats.map(seat => `${seat.x},${seat.y}`)]
      .join(" ").split(/[ ,]/).map(Number);
    expect(points).toHaveLength(16);
    points.forEach((point, index) => expect(point).toBeCloseTo(projected[side][index], 8));
  }
});

it("같은 좌석 수·방향은 같은 배치를 재사용하고 화면 위쪽 좌석부터 그린다", () => {
  expect(roomLayout(3, -1)).toBe(roomLayout(3, -1));
  expect(roomLayout(3, 1)).not.toBe(roomLayout(3, -1));
  expect([1, -1].map(side => [1, 2, 3, 4].map(count => roomLayout(count, side).drawOrder.map(seat => seat.i).join(""))))
    .toEqual([["0", "01", "012", "0123"], ["0", "10", "021", "1032"]]);
  expect(roomLayout(0, 1).seats).toEqual([]);
});
