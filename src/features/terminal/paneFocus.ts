/**
 * 분할 창 사이 이동(단축키 `focus-pane-*`): 초점 창에서 그 방향에 있는 이웃 창을 고른다.
 *
 * 분할 트리 대신 화면에 그려진 창들의 사각형을 본다 — 분할선을 끌어 만든 어떤 배치에서도
 * 같은 답이 나온다. 후보는 그 방향에 있는 창(반대쪽·같은 열·같은 행의 창은 아니다)이고,
 * 진행 방향으로 가까운 것, 그 다음은 가로지르는 축의 가운데가 가까운 것을 택한다. 둘 다
 * 같으면 먼저 그려진 창이다(2×2에서 오른쪽 위 창에서 ←를 누르면 왼쪽 위 창).
 */

export type FocusDirection = "left" | "right" | "up" | "down";

export interface PaneBox {
  leafId: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 분할선 두께의 반올림 오차 — 이 안의 차이는 같은 자리로 본다. */
const EDGE_TOLERANCE_PX = 1;

export function neighborPane(panes: readonly PaneBox[], from: string, direction: FocusDirection): string | null {
  const current = panes.find((pane) => pane.leafId === from);
  if (!current) return null;
  // 가로 방향이면 진행축이 x·가로지르는 축이 y, 세로 방향은 반대.
  const horizontal = direction === "left" || direction === "right";
  const forward = direction === "right" || direction === "down";
  const start = (pane: PaneBox): number => (horizontal ? pane.left : pane.top);
  const length = (pane: PaneBox): number => (horizontal ? pane.width : pane.height);
  const crossCenter = (pane: PaneBox): number =>
    (horizontal ? pane.top : pane.left) + (horizontal ? pane.height : pane.width) / 2;

  const currentStart = start(current);
  const currentEnd = currentStart + length(current);
  const center = crossCenter(current);

  let best: { leafId: string; gap: number; off: number } | null = null;
  for (const pane of panes) {
    if (pane.leafId === from) continue;
    const gap = forward ? start(pane) - currentEnd : currentStart - (start(pane) + length(pane));
    if (gap < -EDGE_TOLERANCE_PX) continue; // 그 방향에 있지 않다
    const off = Math.abs(crossCenter(pane) - center);
    const nearer =
      best === null ||
      gap < best.gap - EDGE_TOLERANCE_PX ||
      (Math.abs(gap - best.gap) <= EDGE_TOLERANCE_PX && off < best.off - EDGE_TOLERANCE_PX);
    if (nearer) best = { leafId: pane.leafId, gap, off };
  }
  return best?.leafId ?? null;
}
